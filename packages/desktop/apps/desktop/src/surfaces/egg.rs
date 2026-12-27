//! Desktop host adapter for `opencode-feature-egg` (`features/egg`).
//!
//! On `wasm32`, the 3D `wgpu` pin board, Brick Breaker game, and Web Audio synth are omitted to
//! keep `app_bg.wasm` lean; only the static new-session wordmark and a zero-sized `EGG` slot
//! remain so `view::draft` and `view::mod` work identically without `opencode-feature-egg`.

use opencode_kernel::Slot;

pub(crate) static EGG: Slot<Egg> = Slot::new();

const WORDMARK_COUNTER_BIT: u8 = 0x80;

const fn wordmark_entry(x: u8, y: u8, w: u8, h: u8, counter: bool) -> [u8; 4] {
    assert!(h < WORDMARK_COUNTER_BIT);
    [x, y, w, if counter { h | WORDMARK_COUNTER_BIT } else { h }]
}

/// Shared 40-rect `234×42` OpenCode wordmark in `[x, y, w, h | counter_bit]` layout (`160 B`),
/// pinned in `.rodata` for the `wasm32` draft wordmark and `connect_screen` (which lives in the
/// lazy `connect_servers` split chunk).
pub(crate) static WORDMARK_RECTS: [[u8; 4]; 67] = [
    wordmark_entry(14, 6, 9, 1, false), wordmark_entry(14, 7, 10, 1, false), wordmark_entry(14, 8, 11, 1, false),
    wordmark_entry(14, 9, 12, 1, false), wordmark_entry(14, 10, 13, 1, false), wordmark_entry(14, 11, 14, 2, false),
    wordmark_entry(14, 13, 15, 1, false), wordmark_entry(14, 14, 16, 1, false), wordmark_entry(14, 15, 17, 1, false),
    wordmark_entry(14, 16, 18, 1, false), wordmark_entry(14, 17, 7, 19, false), wordmark_entry(21, 17, 22, 1, false),
    wordmark_entry(22, 18, 20, 1, false), wordmark_entry(23, 19, 18, 1, false), wordmark_entry(24, 20, 16, 1, false),
    wordmark_entry(25, 21, 14, 1, false), wordmark_entry(26, 22, 12, 2, false), wordmark_entry(27, 24, 10, 1, false),
    wordmark_entry(28, 25, 8, 1, false), wordmark_entry(29, 26, 6, 1, false), wordmark_entry(30, 27, 4, 1, false),
    wordmark_entry(31, 28, 2, 1, false), wordmark_entry(32, 16, 18, 1, false), wordmark_entry(33, 15, 17, 1, false),
    wordmark_entry(34, 14, 16, 1, false), wordmark_entry(35, 13, 15, 1, false), wordmark_entry(36, 11, 14, 2, false),
    wordmark_entry(37, 10, 13, 1, false), wordmark_entry(38, 9, 12, 1, false), wordmark_entry(39, 8, 11, 1, false),
    wordmark_entry(40, 7, 10, 1, false), wordmark_entry(41, 6, 9, 1, false), wordmark_entry(43, 17, 7, 19, false),
    wordmark_entry(75, 6, 8, 1, false), wordmark_entry(76, 7, 8, 1, false), wordmark_entry(77, 8, 8, 1, false),
    wordmark_entry(77, 9, 9, 1, false), wordmark_entry(78, 10, 8, 1, false), wordmark_entry(79, 11, 8, 1, false),
    wordmark_entry(80, 12, 8, 2, false), wordmark_entry(81, 14, 8, 1, false), wordmark_entry(82, 15, 8, 1, false),
    wordmark_entry(82, 16, 9, 1, false), wordmark_entry(83, 17, 16, 1, false), wordmark_entry(84, 18, 14, 1, false),
    wordmark_entry(85, 19, 12, 2, false), wordmark_entry(86, 21, 10, 1, false), wordmark_entry(87, 22, 8, 14, false),
    wordmark_entry(91, 16, 9, 1, false), wordmark_entry(92, 15, 8, 1, false), wordmark_entry(93, 14, 8, 1, false),
    wordmark_entry(94, 12, 8, 2, false), wordmark_entry(95, 11, 8, 1, false), wordmark_entry(96, 9, 9, 1, false),
    wordmark_entry(96, 10, 8, 1, false), wordmark_entry(97, 8, 8, 1, false), wordmark_entry(98, 7, 8, 1, false),
    wordmark_entry(99, 6, 8, 1, false), wordmark_entry(140, 6, 24, 6, false), wordmark_entry(140, 12, 6, 24, false),
    wordmark_entry(158, 12, 6, 24, false), wordmark_entry(146, 30, 12, 6, false), wordmark_entry(146, 18, 12, 12, true),
    wordmark_entry(196, 6, 24, 6, false), wordmark_entry(196, 12, 6, 24, false), wordmark_entry(196, 30, 24, 6, false),
    wordmark_entry(202, 18, 18, 12, true),
];

/// Unpacks one [`WORDMARK_RECTS`] entry into `(x, y, w, h, counter)` in `234×42` units.
#[inline]
pub(crate) fn wordmark_rect([x, y, w, h]: [u8; 4]) -> (f32, f32, f32, f32, bool) {
    (f32::from(x), f32::from(y), f32::from(w), f32::from(h & !WORDMARK_COUNTER_BIT), (h & WORDMARK_COUNTER_BIT) != 0)
}

#[cfg(not(target_arch = "wasm32"))]
mod native {
    pub use opencode_feature_egg::*;

    use opencode_kernel::{CommandEntry, Feature, KernelBuilder};

    use super::EGG;
    use crate::{App, Route};

    impl opencode_feature_egg::EggHost for App {
        fn egg(&self) -> &Egg {
            // Untracked: egg frames step and draw without the view running; `egg::poll` says when
            // the view must rebuild.
            self.kernel.slots.untracked(&EGG)
        }

        fn egg_mut(&mut self) -> &mut Egg {
            self.kernel.slots.get_mut(&EGG)
        }

        fn is_draft_route(&self) -> bool {
            matches!(&*self.route, Route::Draft(_))
        }

        fn interface_sounds(&self) -> bool {
            self.settings.sounds.interface
        }

        fn focus_composer(&mut self) {
            self.composer.focused = true;
        }

        fn is_gpu_renderer(&self) -> bool {
            self.active_renderer().is_gpu()
        }
    }

    /// Kernel feature registration for the new-session Easter egg.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
            builder.add_command(
                CommandEntry::from_key(
                    "egg.play",
                    opencode_i18n::key!("rune.egg.play"),
                    crate::commands::order::EGG_PLAY,
                    |s, tx| run_play_command(s, tx),
                )
                .when(|s| can_play_command(s)),
            );
            builder.schedule(crate::tick::stage::INGEST_LOCAL, "egg.poll", |s, now, tx| {
                poll(s, now, tx)
            });
            builder.add_visibility("egg.visibility", |s, shown, tx| visibility(s, shown, tx));
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use native::*;

#[cfg(target_arch = "wasm32")]
mod web {
    use opencode_kernel::{Feature, KernelBuilder};

    use super::EGG;
    use crate::App;

    #[derive(Default)]
    pub struct Egg;

    /// Kernel feature registration for the no-op browser wordmark slot.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
        }
    }

    pub mod view {
        use opencode_ui::palette::Pal;
        use rune::{El, el, row};

        use super::super::{WORDMARK_RECTS, wordmark_rect};
        use crate::App;

        /// The flat new-session OpenCode wordmark (`new-session/view.tsx:105-113`,
        /// `features/egg/src/view.rs`), without the interactive Easter egg.
        pub fn wordmark(_s: &App, p: &Pal, width: f32, top: Option<f32>, _dark: bool) -> El {
            let width = f64::from(if width > 0.0 { width } else { 1280.0 });
            let span = 0.8 * (width - 48.0).min(720.0);
            let content = (width - 48.0).min(880.0);
            let bx = 24.0 + (width - 48.0 - content) / 2.0 + (content - span) / 2.0;
            let by = f64::from(top.unwrap_or(0.0));
            let bw = span;
            let bh = span * 42.0 / 234.0;
            let pitch = (bw / 78.0).round().max(3.0);
            let sx = (bx + (bw - pitch * 78.0) / 2.0).round();
            let sy = (by + (bh - pitch * 14.0) / 2.0).round();
            let k = (pitch / 3.0) as f32;
            let at = [(sx - bx) as f32, (sy - by) as f32];
            let (stem, weak) = letter_colors(p);
            let (stem, weak) = (stem.alpha(stem.a * 0.16), weak.alpha(weak.a * 0.16));
            let still = logo_at(k, stem, weak).key("wordmark").absolute(at[0], at[1]);
            let boxed =
                el().key("wordmark-box").w(bw as f32).h(bh as f32).instant_changes().child(still);
            row().key("wordmark-row").w_full().justify_center().child(boxed)
        }

        fn logo_at(k: f32, stem: rune::Color, weak: rune::Color) -> El {
            let mut logo = el().size(78.0 * 3.0 * k, 14.0 * 3.0 * k).dir(rune::Direction::Ltr);
            for &packed in &WORDMARK_RECTS {
                let (x, y, w, h, counter) = wordmark_rect(packed);
                logo = logo.child(
                    el().absolute(x * k, y * k).size(w * k, h * k).fill(if counter { weak } else { stem }),
                );
            }
            logo
        }

        fn letter_colors(p: &Pal) -> (rune::Color, rune::Color) {
            let hex = |h: &str| rune::color::hex(h).unwrap_or(rune::Color::BLACK);
            match p.dark {
                true => (hex("#60A5FA"), hex("#93C5FD")),
                false => (hex("#2563EB"), hex("#172554")),
            }
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use web::*;
