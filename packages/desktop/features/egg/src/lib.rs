//! The new-session page's Easter egg, as Desktop's (`new-session/wordmark*`, `pin-board*`,
//! `brick-breaker*`, `pin-sound.ts`): something lives in the opening of the final C.
//! Its eyes peek out when the pointer comes near. Pulling it out pops every letter into a 3D
//! board of pins that lean toward the pointer and fly when knocked. Dropping the lodger on the
//! composer plays Brick Breaker with the pins as bricks. Carrying it back into the C packs it away.
//!
//! Nothing of it runs, allocates or draws until the pointer comes near the C. The page's
//! wordmark is the plain one (`opencode_ui::wordmark::draft`), and `Egg::live` is `None`. While it moves, the
//! frames step here (`poll`) and draw in the compositor (`gpu.rs`) without rebuilding the view; at
//! rest it asks for no frame, and once the lodger is back in the C with its eyes closed,
//! everything is let go.

pub mod brick;
mod draw;
mod ease;
pub mod gpu;
mod input;
pub mod lodger;
pub mod pins;
pub mod rng;
pub mod sound;
pub mod view;
pub mod wordmark;

use std::cell::Cell;
use std::time::Duration;

use rune::{Tx, WakeKey};

use input::Auto;
pub use input::{
    blur, can_play_command, game_key, grab_at, grip_key, panel_press, panel_release, pointer_entered,
    pointer_leave, pointer_move, pointer_move_at, release, run_play_command, visibility,
};
use lodger::{Ask, BlinkTimer, Lodger, Sender, Stage};
use pins::Pins;
use pins::draw::{Colors, Quads, Scratch};
use wordmark::{Event, State};

/// Host state and callbacks required by the new-session Easter egg.
pub trait EggHost: opencode_kernel::AppEnv {
    fn egg(&self) -> &Egg;
    fn egg_mut(&mut self) -> &mut Egg;
    fn is_draft_route(&self) -> bool;
    fn interface_sounds(&self) -> bool;
    fn focus_composer(&mut self);
    /// Whether this window is currently presenting on the GPU renderer.
    fn is_gpu_renderer(&self) -> bool {
        gpu::on_gpu()
    }
}

pub(crate) fn arg(name: &str) -> Option<String> {
    let a = rune::extra_args();
    a.iter().position(|x| x == name).and_then(|i| a.get(i + 1).cloned())
}

/// The egg, or nothing at all.
#[derive(Default)]
pub struct Egg {
    pub live: Option<Box<Live>>,
    /// The page's geometry from its last build, for the palette's way in before the egg is out.
    pub rest: Cell<Geo>,
    /// The egg has come out once in this run: from then the palette offers its game.
    pub found: bool,
    /// The window is off screen (minimised, hidden or covered whole): Desktop's frame loops stop
    /// with `requestAnimationFrame`, and so do the egg's.
    pub off_screen: bool,
    /// Logical-clock deadline bits currently armed under [`EGG_BLINK_WAKE_KEY`].
    wake_due: Cell<Option<u64>>,
}

/// Even ASCII `WakeKey` (`b"egg_blk0"`, LSB `0`) for the idle lodger's next blink.
const EGG_BLINK_WAKE_KEY: WakeKey = WakeKey::new(0x6567_675f_626c_6b30);

fn sync_blink_wake(wake_due: &Cell<Option<u64>>, want: Option<f64>, now: f64, tx: &mut Tx) {
    let want = want.filter(|due| due.is_finite()).map(|due| if due <= 0.0 { 0.0 } else { due });
    let c = tx.clock();
    let clock = if c.is_finite() && (!now.is_finite() || c > now) { c } else { now };
    match (wake_due.get(), want) {
        (None, None) => {}
        (Some(_), None) => { wake_due.set(None); tx.cancel_wake(EGG_BLINK_WAKE_KEY); }
        (Some(prev), Some(due)) if prev == due.to_bits() && clock.is_finite() && clock < due => {}
        (_, Some(due)) => { wake_due.set(Some(due.to_bits())); tx.wake_at_key(EGG_BLINK_WAKE_KEY, due); }
    }
}

/// Where things are on the page, in the new-session panel's points, as the last layout put them.
/// The view writes it; the egg reads it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Geo {
    /// The panel's origin in the window, and its size.
    pub panel: [f64; 4],
    /// The wordmark's box.
    pub logo: [f64; 4],
    /// The composer's box and its corner radius.
    pub composer: Option<[f64; 4]>,
    /// The composer and its tray together (the drop hint's box).
    pub wrap: Option<[f64; 4]>,
    pub radius: f64,
    /// The page is dark: the pins and the lodger take its colours.
    pub dark: bool,
}

impl Geo {
    /// Map the 234-unit interaction surface to the lettering, excluding the reflection.
    pub fn stage(&self) -> Stage {
        let [x, y, w, _] = self.logo;
        Stage { x, y, k: w.max(1.0) / lodger::W }
    }

    /// The pin board still needs room for the draggable lodger beside its last column.
    /// Keep its original whole-point grid independent of the full-width MYOC lettering.
    fn board_rect(&self) -> [f64; 4] {
        let [x, y, w, _] = self.logo;
        let h = w * f64::from(opencode_ui::wordmark::HEIGHT / opencode_ui::wordmark::WIDTH);
        let pitch = (0.8 * w.min(720.0) / pins::COLS).round().max(3.0);
        let (bw, bh) = (pitch * pins::COLS, pitch * pins::ROWS);
        [(x + (w - bw) / 2.0).round(), (y + (h - bh) / 2.0).round(), bw, bh]
    }

    fn board_stage(&self) -> Stage {
        let [x, y, w, _] = self.board_rect();
        Stage { x, y, k: w / lodger::W }
    }

    /// The opening hop and the return of the letters bridge two different scales.
    fn lodger_stage(&self, state: State, elapsed: f64) -> Stage {
        let board = self.board_stage();
        let t = match state {
            State::Show { .. } => lodger::ease_out(lodger::seg(elapsed, 0.0, 0.45)),
            State::Pack { .. } => 1.0 - lodger::ease_in_out(lodger::seg(elapsed, 0.32, 1.14)),
            _ => return board,
        };
        let mark = self.stage();
        Stage {
            x: lodger::lerp(mark.x, board.x, t),
            y: lodger::lerp(mark.y, board.y, t),
            k: lodger::lerp(mark.k, board.k, t),
        }
    }

    fn composer_span(&self) -> Option<[f64; 3]> {
        self.composer.map(|[x, y, w, _]| [x, x + w, y])
    }
}

/// Idle-or-running animation frame loop shared by the pin board and lodger (`wanted` + `last`).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum FrameLoop {
    #[default]
    Idle,
    /// Running; `last` is the previous frame timestamp (`now - 1/60` on wake so the first frame
    /// steps by one 60 Hz tick when run at `now`).
    Running { last: f64 },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FrameLoopEvent {
    Wake { now: f64 },
    BeginFrame { now: f64 },
    EndFrame { now: f64, keep_running: bool },
}

impl FrameLoop {
    pub fn running(now: f64) -> Self {
        Self::Running { last: now - 1.0 / 60.0 }
    }

    pub fn is_running(self) -> bool {
        matches!(self, Self::Running { .. })
    }

    pub fn step(&mut self, event: FrameLoopEvent) -> Option<f64> {
        match (*self, event) {
            (Self::Idle, FrameLoopEvent::Wake { now }) => { *self = Self::running(now); None }
            (Self::Running { last }, FrameLoopEvent::BeginFrame { now }) => {
                *self = Self::Idle;
                Some((now - last).clamp(1.0 / 240.0, 1.0 / 30.0))
            }
            (Self::Idle, FrameLoopEvent::EndFrame { now, keep_running: true }) => {
                *self = Self::Running { last: now };
                None
            }
            _ => None,
        }
    }
}

/// The pin board while it's mounted, with what it draws.
pub struct Board {
    pub pins: Pins,
    pub colors: Colors,
    pub back: Quads,
    pub front: Quads,
    pub front_on: bool,
    scratch: Scratch,
    frames: FrameLoop,
}

/// The shimmer across the flat wordmark when it shows again (`wordmark-shimmer`, 800 ms).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Shimmer {
    Off,
    Running { since: f64 },
}

pub const SHIMMER: f64 = 0.8;

pub struct Live {
    pub state: State,
    pub lodger: Lodger,
    pub board: Option<Box<Board>>,
    pub game: Option<Box<brick::Game>>,
    rng: rng::Rng,
    pub geo: Cell<Geo>,
    applied: Geo,
    asks: Vec<Ask>,
    game_asks: Vec<brick::Ask>,
    cues: Vec<sound::Sound>,
    pub shimmer: Shimmer,
    /// The composer's drop hint, 0 to 1 on its curve (wordmark.css:31-37), as the view's
    /// transition runs it: where the composer is when the game takes its box.
    sink: ease::Tween,
    /// The flat wordmark showed last frame (its shimmer runs each time it comes back).
    flat_shown: bool,
    /// What the page around the egg shows, which the view reads.
    pub page: Page,
    /// The last frame's clock, which the compositor draws at.
    pub clock: f64,
    /// The keyboard's way in, playing the pointer's part.
    auto: Auto,
}

/// What the egg changes on the page around it: Desktop sets these on the DOM.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Page {
    /// The composer and its tray fade out for the game (160 ms ease-out), and the tip (200 ms).
    pub composer_hidden: bool,
    /// The pointer hides over the panel while the paddle plays.
    pub cursor_hidden: bool,
    /// Who draws the flat wordmark.
    pub flat: Flat,
}

/// The flat wordmark: the page's own still one, the egg's while its letters move, fade or
/// shimmer, or none while the pin board stands in for it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Flat {
    #[default]
    Page,
    Egg,
    None,
}

impl Live {
    fn new(now: f64, geo: Geo, still: bool) -> Live {
        mark("wake", now);
        let mut lodger = Lodger::new(still, geo.stage());
        lodger.now = now;
        lodger.render();
        Live {
            state: State::new(false), lodger, board: None, game: None,
            rng: rng::Rng::new(now.to_bits()), geo: Cell::new(geo), applied: geo,
            asks: Vec::with_capacity(8), game_asks: Vec::with_capacity(8), cues: Vec::with_capacity(16),
            shimmer: Shimmer::Off, sink: ease::Tween::At(0.0), flat_shown: true,
            page: Page::default(), clock: now, auto: Auto::Off,
        }
    }

    /// Runs the lodger's `f` with a sender, then mounts or drops the pin board as the state asks.
    fn with_lodger<T>(&mut self, now: f64, f: impl FnOnce(&mut Lodger, &mut Sender) -> T) -> T {
        let mut sender = Sender { state: &mut self.state, asks: &mut self.asks };
        let out = f(&mut self.lodger, &mut sender);
        self.sync(now);
        out
    }

    /// The pin board is mounted from the moment the lodger pops it out until the last pin slots
    /// back into the C (`selectPinBoard`), and closes while the lodger packs it.
    fn sync(&mut self, now: f64) {
        match wordmark::pin_board(self.state) {
            Some(sel) => {
                let geo = self.geo.get();
                self.lodger.stage = geo.lodger_stage(self.state, now - self.lodger.c.t0);
                if self.board.is_none() {
                    let mut pins = Pins::new(if sel.sweep { pins::Entrance::Sweep } else { pins::Entrance::Chain }, now, self.lodger.still);
                    pins.layout(geo.panel[2], geo.panel[3], geo.board_rect(), geo.composer_span());
                    if let Some(cue) = pins.mount_cue() {
                        self.cues.extend(sound::ask(cue, now));
                    }
                    self.board = Some(Box::new(Board {
                        pins, colors: colors(geo.dark), back: Quads::default(), front: Quads::default(),
                        front_on: false, scratch: Scratch::default(), frames: FrameLoop::running(now),
                    }));
                    wordmark::step(&mut self.state, Event::BoardMounted);
                }
                if sel.closing && let Some(b) = self.board.as_deref_mut() && !matches!(b.pins.board, pins::machine::Board::Closing { .. }) {
                    b.pins.close(now, &mut self.rng, &mut self.cues);
                    b.wake(now);
                }
            }
            None => {
                if let Some(mut b) = self.board.take() {
                    self.lodger.stage = self.geo.get().stage();
                    b.pins.board = pins::machine::step(b.pins.board, pins::machine::Event::Dispose);
                }
            }
        }
        if !wordmark::brick_breaker(self.state) && let Some(mut g) = self.game.take() {
            g.dispose();
        }
    }

    /// Nothing moves, nothing is out and the eyes are shut: the egg can go.
    fn spent(&self) -> bool {
        self.state == State::Hidden && self.lodger.c.eyes == 0.0 && !self.lodger.frames.is_running() && self.board.is_none() && self.game.is_none() && self.shimmer == Shimmer::Off && self.lodger.blink == lodger::Blink::Open
    }

    fn moving(&self) -> bool {
        self.lodger.frames.is_running() || self.board.as_ref().is_some_and(|b| b.frames.is_running()) || self.game.is_some() || self.lodger.blink != lodger::Blink::Open || self.shimmer != Shimmer::Off || self.auto != Auto::Off
    }

    fn expected_flat(&self, flat: bool) -> Flat {
        match (flat, self.state == State::Hidden && self.shimmer == Shimmer::Off) {
            (false, _) => Flat::None,
            (true, true) => Flat::Page,
            (true, false) => Flat::Egg,
        }
    }
}

impl Board {
    fn wake(&mut self, now: f64) {
        self.frames.step(FrameLoopEvent::Wake { now });
    }
}

/// The raised faces use solid colours. The pin sides define the white edges.
fn colors(dark: bool) -> Colors {
    let rgb = |c: rune::Color| [c.r, c.g, c.b].map(|v| (f64::from(rune::color::srgb_encode(v)) * 255.0).round());
    Colors::new(
        opencode_ui::palette::token(dark, "background-bg-base").map_or([22.0; 3], rgb),
        opencode_ui::palette::token(dark, "icon-icon-faint").map_or([92.0; 3], rgb),
        [255.0; 3],
        rgb(opencode_ui::wordmark::blue(dark)),
        opencode_ui::palette::token(dark, "orange-500").map_or([255.0, 164.0, 120.0], rgb),
    )
}

/// The egg's frames: the lodger, the pin board and the game, each stepping on the frame's time,
/// and the sounds they ask for. True when the view must run again.
pub fn poll(s: &mut dyn EggHost, now: f64, tx: &mut Tx) -> bool {
    let started = tracing().then(rune::time::Instant::now);
    // Only a window with a person at it plays (as the app's other sounds), unless a capture asks.
    // Desktop's sounds also wait while the page is hidden (`audio()`: `document.hidden`).
    let sounds = s.interface_sounds() && (s.persists() || sound::capturing()) && !s.egg().off_screen;
    sound::enable(sounds);
    if sound::tick(now) {
        tx.wake_after(Duration::ZERO);
    }
    let egg = s.egg();
    if egg.off_screen { sync_blink_wake(&egg.wake_due, None, now, tx); return false; }
    input::drive(s, tx);
    let egg = s.egg();
    let Some(live) = egg.live.as_deref() else { sync_blink_wake(&egg.wake_due, None, now, tx); return false; };
    let flat = wordmark::flat_visible(live.state);
    if started.is_none()
        && !live.moving()
        && !live.spent()
        && live.geo.get() == live.applied
        && !matches!(live.lodger.blink_timer, BlinkTimer::Due(due) if now >= due)
        && !(matches!(live.state, State::Idle { .. }) && live.lodger.blink_timer == BlinkTimer::Off && !live.lodger.still)
        && (egg.found || matches!(live.state, State::Hidden | State::Drag | State::Snap))
        && live.sink.target() == if wordmark::drop_over(live.state) { 1.0 } else { 0.0 }
        && live.flat_shown == flat
        && live.page.flat == live.expected_flat(flat)
        && live.asks.is_empty()
        && live.cues.is_empty()
    {
        let want = match live.lodger.blink_timer { BlinkTimer::Due(due) => Some(due), BlinkTimer::Off => None };
        sync_blink_wake(&egg.wake_due, want, now, tx);
        gpu::set_animating(false);
        return false;
    }
    let egg = s.egg_mut();
    let Some(live) = egg.live.as_deref_mut() else { sync_blink_wake(&egg.wake_due, None, now, tx); return false; };
    let page = live.page;
    let state = live.state;
    let geo = live.geo.get();
    live.clock = now;
    if geo != live.applied {
        if geo.dark != live.applied.dark && let Some(b) = live.board.as_deref_mut() {
            b.colors = colors(geo.dark);
            b.wake(now);
        }
        live.applied = geo;
        live.lodger.stage = if live.board.is_some() { geo.lodger_stage(live.state, now - live.lodger.c.t0) } else { geo.stage() };
        if let Some(b) = live.board.as_deref_mut() && b.pins.layout(geo.panel[2], geo.panel[3], geo.board_rect(), geo.composer_span()) {
            b.wake(now);
        }
        if let (Some(g), Some(c)) = (live.game.as_deref_mut(), geo.composer) {
            g.layout(geo.panel[2], geo.panel[3], Some(geo.board_rect()), brick::Box { x: c[0], y: c[1], w: c[2], h: c[3], r: geo.radius });
        }
    }
    if let BlinkTimer::Due(due) = live.lodger.blink_timer && now >= due { live.lodger.blink_due(now, live.state, &mut live.rng); }
    if live.lodger.frames.is_running() { live.with_lodger(now, |l, s| l.frame(now, s)); }
    // Desktop's lodger `render` ends by starting the blink timer when it's idle (`wordmark.tsx:396`):
    // in its own frame, before the board's.
    if matches!(live.state, State::Idle { .. }) { live.lodger.schedule_blink(live.state, now, &mut live.rng); }
    if !matches!(live.state, State::Hidden | State::Drag | State::Snap) { egg.found = true; }
    if live.game.is_some() {
        with_game(live, now, tx, true, |g, pins, lodger, s, rng, asks| g.frame(now, pins, lodger, s, rng, asks));
    }
    if let Some(b) = live.board.as_deref_mut()
        && let Some(dt) = b.frames.step(FrameLoopEvent::BeginFrame { now })
    {
        b.pins.step(now, dt, &mut live.rng, &mut live.cues);
        b.front_on = b.pins.draw(now, &b.colors, &mut b.back, &mut b.front, &mut b.scratch);
        let keep_running = !b.pins.settled(now);
        b.frames.step(FrameLoopEvent::EndFrame { now, keep_running });
    }
    // The flat wordmark's shimmer runs each time it shows again (a CSS animation restarts when
    // `display` comes back); never on the page's first show.
    live.sink.set(if wordmark::drop_over(live.state) { 1.0 } else { 0.0 }, now, 0.26, view::SINK);
    let flat = wordmark::flat_visible(live.state);
    if flat && !live.flat_shown && !live.lodger.still { live.shimmer = Shimmer::Running { since: now }; }
    live.flat_shown = flat;
    if let Shimmer::Running { since } = live.shimmer && now - since >= SHIMMER { live.shimmer = Shimmer::Off; }
    live.lodger.end_blink(now);
    live.page.flat = live.expected_flat(flat);
    let mut focus = false;
    for a in live.asks.drain(..) {
        match a {
            Ask::Sound(cue) => live.cues.push(cue),
            Ask::FocusComposer => focus = true,
        }
    }
    // Asked for (and their numbers drawn) where they happened; played together at the frame's end.
    for s in live.cues.drain(..) { sound::play(s, now); }
    let (moving, spent) = (live.moving(), live.spent());
    let want = match live.lodger.blink_timer { BlinkTimer::Due(due) if !moving && !spent => Some(due), _ => None };
    sync_blink_wake(&egg.wake_due, want, now, tx);
    if moving { tx.wake_after(Duration::ZERO); }
    gpu::set_animating(moving);
    if let Some(t) = started { COST.with(|c| c.set([t.elapsed().as_secs_f64() * 1e6, c.get()[1]])); }
    trace(live, now);
    let changed = live.state != state || live.page != page;
    if spent {
        egg.live = None;
        mark("gone", now);
        gpu::set_animating(false);
        return true;
    }
    // Brick Breaker gave the keyboard back (`focus.composer`).
    if focus { s.focus_composer(); }
    changed || focus
}

thread_local! {
    /// `--egg-trace`'s cost columns: this frame's poll and the last GPU prepare, in µs.
    pub static COST: Cell<[f64; 2]> = const { Cell::new([0.0; 2]) };
}

/// A proof run is tracing the egg (`--egg-trace`).
pub fn tracing() -> bool {
    thread_local! {
        static ON: bool = arg("--egg-trace").is_some();
    }
    ON.with(|o| *o)
}

#[cfg(not(target_arch = "wasm32"))]
fn memory_stats() -> (i64, u64) {
    (procwatch::alloc::heap().map_or(0, |h| h.live), procwatch::usage().footprint.unwrap_or(0))
}
#[cfg(target_arch = "wasm32")]
fn memory_stats() -> (i64, u64) { (0, 0) }

/// `--egg-trace`: the process's memory as the egg wakes and once it has gone.
pub(crate) fn mark(what: &str, now: f64) {
    if !tracing() {
        return;
    }
    let (heap, footprint) = memory_stats();
    opencode_kernel::diag_eprintln!("egg memory {what} t={now:.3} heap={heap} footprint={footprint}");
}

/// `--egg-trace <file>`: one JSON line per frame of what the egg drew, as the harness reads
/// Desktop's DOM for the same frame, so the two can be compared number by number.
fn trace(live: &Live, now: f64) {
    use std::io::Write;
    thread_local! {
        static OUT: std::cell::RefCell<Option<std::io::BufWriter<std::fs::File>>> =
            std::cell::RefCell::new(arg("--egg-trace").and_then(|p| std::fs::File::create(p).ok()).map(std::io::BufWriter::new));
    }
    OUT.with_borrow_mut(|out| {
        let Some(out) = out else { return };
        let (c, d) = (&live.lodger.c, &live.lodger.drawn);
        let [cx, cy] = d.critter.apply(0.0, 0.0);
        let [panel_x, panel_y] = live.lodger.to_panel(cx, cy);
        let mut line = format!(
            "{{\"t\":{now:.6},\"state\":\"{:?}\",\"x\":{cx},\"y\":{cy},\"panelX\":{panel_x},\"panelY\":{panel_y},\"cx\":{},\"cy\":{},\"body\":{},\"eyes\":{},\"pin\":{},\"neck\":{},\"notch\":{},\"letter0\":{},\"letter7\":{},\"flat\":\"{:?}\"",
            live.state, c.x, c.y, d.body, d.eyes, d.pin, d.neck, d.notch, d.letters[0].0, d.letters[3].0, live.page.flat
        );
        let [poll_us, prepare_us] = COST.with(Cell::get);
        let (heap, footprint) = memory_stats();
        line += &format!(",\"look\":[{},{}],\"heap\":{heap},\"footprint\":{footprint}", c.look_x, c.look_y);
        line += &format!(",\"sink\":{},\"draws\":{},\"poll_us\":{poll_us:.1},\"prepare_us\":{prepare_us:.1}", live.sink.value(now), rng::drawn());
        if let Some(b) = live.board.as_deref() {
            line += &format!(",\"home\":{},\"tilt\":[{},{}]", b.pins.left(), b.pins.tilt[0], b.pins.tilt[1]);
        }
        if let Some(g) = live.game.as_deref() {
            let [x, y] = g.ball();
            line += &format!(",\"ball\":[{x},{y}],\"paddle\":[{},{},{},{},{}],\"score\":{},\"serve\":{},\"game\":\"{:?}\"", g.drawn.x, g.drawn.y, g.drawn.w, g.drawn.h, g.drawn_tilt, g.score, g.serve, g.state);
        }
        line.push('}');
        writeln!(out, "{line}").ok();
        out.flush().ok();
    });
}

fn with_game<R>(
    live: &mut Live, now: f64, tx: &mut Tx, wake_board: bool,
    f: impl FnOnce(&mut brick::Game, &mut Pins, &mut Lodger, &mut Sender, &mut rng::Rng, &mut Vec<brick::Ask>) -> R,
) -> Option<R> {
    let (Some(g), Some(b)) = (live.game.as_deref_mut(), live.board.as_deref_mut()) else { return None };
    let mut sender = Sender { state: &mut live.state, asks: &mut live.asks };
    let out = f(g, &mut b.pins, &mut live.lodger, &mut sender, &mut live.rng, &mut live.game_asks);
    if wake_board { b.wake(now); }
    let mut done = false;
    for a in std::mem::take(&mut live.game_asks) {
        match a {
            brick::Ask::Sound(cue) => live.cues.push(cue),
            brick::Ask::Composer(hidden) => live.page.composer_hidden = hidden,
            brick::Ask::Cursor(hidden) => live.page.cursor_hidden = hidden,
            brick::Ask::Done => done = true,
        }
    }
    if done {
        // The HUD is drawn, not read: the reader hears the score as the game ends.
        if let Some(g) = live.game.as_deref() {
            tx.announce(opencode_i18n::t!("rune.egg.over", score = g.score), rune::LiveRegion::Polite);
        }
        live.with_lodger(now, |_, s| s.send(Event::GameDone));
        live.page.composer_hidden = false;
        live.page.cursor_hidden = false;
    }
    Some(out)
}
