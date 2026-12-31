//! The narrow window's Changes view (`gui-plugins/src/review/mobile.tsx`, `SessionReview` with
//! `changeSummary`, `session-review.css`, `accordion.css`): a 40 pt header with the change
//! scope, the totals in its middle and Expand all / Collapse all at its end, over every changed
//! file as one accordion. A file's row opens to its `+N -M` and Open file over its unified diff.

mod flat;

use std::collections::VecDeque;
use std::ops::Range;
use std::rc::Rc;
use std::sync::Arc;

use opencode_code_view::diff::state::DiffSnapshot;
use opencode_code_view::diff::view::MAX_WHOLE_ROWS;
use opencode_code_view::notes::LineNotes;
use opencode_code_view::prepared::drop_off_ui;
use opencode_code_view::{DiffDocState, ExpandMode, PreparedDiffDoc, scroll_bar, scroll_gutter};
use opencode_i18n::t;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::{Elevate as _, Pal};
use opencode_ui::style::{HOVER_FADE, UI, UI_MED, UI_SMALL};
use rune::{ColorSpan, Direction, El, Icon, ScrollSpec, TextStyle, Tx, col, el, icon, row, text};
use rune_kit::ScrollBar;
use rune_kit::diff::{FileDiff, FileStatus};
use rune_theme_opencode::icons as ic;

use crate::data::ReviewFileMeta;
use crate::{ReviewHost, SessionReview};

/// Total retained diff bytes across a session's open narrow accordions (`8 MiB` native / `2 MiB` wasm32).
/// At least one (the most recently opened) file always stays open even when it exceeds this budget alone.
#[cfg(not(target_arch = "wasm32"))]
const NARROW_OPEN_MAX_BYTES: usize = 8 * 1024 * 1024;
#[cfg(target_arch = "wasm32")]
const NARROW_OPEN_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Baseline structural allocation estimate per open inline `DiffDocState` (rows, keys, maps).
const NARROW_DOC_BASE_BYTES: usize = 2048 + std::mem::size_of::<Range<usize>>();

fn doc_bytes(d: &DiffDocState) -> usize {
    crate::diff_bytes(d.files())
        .saturating_add(d.full_text_bytes())
        .saturating_add(NARROW_DOC_BASE_BYTES)
}

fn build_inline(file: &FileDiff, source: Option<Arc<str>>, expand_mode: ExpandMode) -> DiffDocState {
    let mut doc = DiffDocState::inline_with_source(file.clone(), source);
    doc.set_expand_mode(expand_mode);
    doc
}

type CachedPlan = ((u64, u64, bool, u64), Rc<flat::NarrowPlan>);

struct OpenFile {
    path: String,
    doc: DiffDocState,
    // The visible page is reader state. Idle cache eviction must not unmount its editor.
    window: Range<usize>,
}

impl OpenFile {
    fn new(path: String, doc: DiffDocState) -> Self {
        Self { path, doc, window: 0..MAX_WHOLE_ROWS }
    }

    fn rows(&self, total: usize) -> Range<usize> {
        self.window.start.min(total.saturating_sub(MAX_WHOLE_ROWS))..self.window.end.min(total)
    }
}

/// The open files of a session's narrow review, in eviction order, each with its own
/// unified diff (`Accordion multiple`).
#[derive(Default)]
pub struct NarrowReview {
    open: VecDeque<OpenFile>,
    /// Cached flattened virtual-list plan keyed by `(sr.stamp, sr.meta_rev, touch, open_diffs_rev_stamp)`
    /// so every frame reuses the sorted `FileSlot` table and encoded file keys without sorting
    /// `sr.meta` or allocating `2N` heap strings.
    plan_cache: std::cell::RefCell<Option<CachedPlan>>,
}

impl NarrowReview {
    /// The open files' paths, oldest open or explicit navigation first.
    pub fn open_paths(&self) -> Vec<String> {
        self.open.iter().map(|file| file.path.clone()).collect()
    }

    pub fn open_diffs(&self) -> impl ExactSizeIterator<Item = (&String, &DiffDocState)> {
        self.open.iter().map(|file| (&file.path, &file.doc))
    }

    pub fn is_open(&self, path: &str) -> bool {
        self.file(path).is_some()
    }

    /// Keep an explicitly visited file through late source reads. Display order comes from `listed`.
    pub(crate) fn prioritize(&mut self, path: &str) {
        if self.open.back().is_some_and(|f| f.path != path)
            && let Some(pos) = self.open.iter().position(|f| f.path == path)
            && let Some(file) = self.open.remove(pos)
        {
            self.open.push_back(file);
            *self.plan_cache.get_mut() = None;
        }
    }

    fn plan(&self, sr: &SessionReview, touch: bool) -> Rc<flat::NarrowPlan> {
        let key = (sr.stamp, sr.meta_rev, touch, self.open_diffs_rev_stamp());
        if let Some((cached_key, plan)) = self.plan_cache.borrow().as_ref()
            && *cached_key == key
        {
            return Rc::clone(plan);
        }
        let built = Rc::new(flat::NarrowPlan::build(sr, touch));
        *self.plan_cache.borrow_mut() = Some((key, Rc::clone(&built)));
        built
    }

    fn plan_cache_bytes(&self) -> usize {
        self.plan_cache
            .borrow()
            .as_ref()
            .map_or(0, |(_, plan)| plan.estimated_bytes())
    }

    fn open_diffs_rev_stamp(&self) -> u64 {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut h = DefaultHasher::new();
        self.open.len().hash(&mut h);
        for (path, doc) in self.open_diffs() {
            (
                path.as_str(),
                opencode_code_view::diff::view::row_count(doc),
                doc.keys_rev(),
            )
                .hash(&mut h);
        }
        h.finish()
    }

    pub(crate) fn retained_bytes(&self) -> usize {
        self.open_diffs()
            .fold(0usize, |acc, (p, d)| acc.saturating_add(p.len()).saturating_add(doc_bytes(d)))
            .saturating_add(self.plan_cache_bytes())
    }

    pub(crate) fn estimated_bytes_dedup(&self, seen: &mut std::collections::HashSet<usize>) -> usize {
        let plan_bytes = self.plan_cache.borrow().as_ref().map_or(0, |(_, plan)| {
            if seen.insert(Rc::as_ptr(plan).addr()) {
                plan.estimated_bytes()
            } else {
                0
            }
        });
        self.open_diffs()
            .fold(
                self.open.capacity().saturating_mul(std::mem::size_of::<OpenFile>()),
                |acc, (p, d)| acc.saturating_add(p.capacity()).saturating_add(d.estimated_bytes_dedup(seen)),
            )
            .saturating_add(plan_bytes)
    }

    pub(crate) fn has_full_texts(&self) -> bool {
        self.open.iter().any(|f| f.doc.full_text_bytes() > 0)
    }

    pub(crate) fn clear_full_texts(&mut self) -> bool {
        let cleared = self.open.iter_mut().fold(false, |cleared, f| cleared | f.doc.clear_full_texts());
        if cleared {
            *self.plan_cache.get_mut() = None;
        }
        cleared
    }

    pub(crate) fn has_heavy_diffs(&self) -> bool {
        self.plan_cache.borrow().is_some()
            || self.open.iter().any(|f| !f.doc.files().is_empty() || f.doc.full_text_bytes() > 0)
    }

    /// Drops heavy diff state inside each open narrow accordion off-UI and clears any cached flat
    /// plan while preserving open paths so returning to a still-open tab re-hydrates the same open
    /// files.
    pub(crate) fn release_heavy_diffs(&mut self) -> bool {
        let cleared_plan = self.plan_cache.get_mut().take().is_some();
        let mut dropped = Vec::new();
        for OpenFile { doc, .. } in &mut self.open {
            if !doc.files().is_empty() || doc.full_text_bytes() > 0 {
                dropped.push(std::mem::take(doc).into_send_drop());
            }
        }
        if !dropped.is_empty() {
            drop_off_ui(dropped);
            return true;
        }
        cleared_plan
    }

    pub(crate) fn has_pending_highlights(&self) -> bool {
        self.open.iter().any(|f| f.doc.has_pending_highlights())
    }

    pub(crate) fn poll_highlights(&mut self) -> bool {
        self.open.iter_mut().fold(false, |any, f| any | f.doc.poll_highlights())
    }

    fn shrink_slack(&mut self) {
        if self.open.is_empty() {
            self.open.shrink_to_fit();
        } else if self.open.capacity() > self.open.len().saturating_mul(2).max(8) {
            self.open.shrink_to(self.open.len());
        }
    }

    fn evict_over_budget(&mut self) {
        *self.plan_cache.get_mut() = None;
        let mut total = self.retained_bytes();
        let mut evicted = Vec::new();
        while self.open.len() > 1
            && total > NARROW_OPEN_MAX_BYTES
            && let Some(file) = self.open.pop_front()
        {
            total = total.saturating_sub(file.path.len().saturating_add(doc_bytes(&file.doc)));
            evicted.push(file.doc.into_send_drop());
        }
        if !evicted.is_empty() {
            drop_off_ui(evicted);
            self.shrink_slack();
        }
    }

    /// Opens `path` shut, or shuts it open.
    pub fn toggle(&mut self, diffs: &DiffDocState, path: &str, expand_mode: ExpandMode) {
        *self.plan_cache.get_mut() = None;
        if let Some(pos) = self.open.iter().position(|f| f.path == path)
            && let Some(file) = self.open.remove(pos)
        {
            drop_off_ui(file.doc.into_send_drop());
            self.shrink_slack();
            return;
        }
        if let Some((idx, f)) = diffs.files().iter().enumerate().find(|(_, f)| f.path() == path) {
            self.open.push_back(OpenFile::new(path.to_owned(), build_inline(f, diffs.source_text(idx), expand_mode)));
            self.evict_over_budget();
        }
    }

    /// Reserve space for the last editor before other files consume the budget.
    /// The list renders in `listed` order regardless of the eviction queue.
    /// Collapse all, shown while any is open, shuts them all (`handleExpandOrCollapseAll`).
    pub fn toggle_all(&mut self, diffs: &DiffDocState, meta: &[Arc<ReviewFileMeta>], expand_mode: ExpandMode, editor: Option<&str>) {
        *self.plan_cache.get_mut() = None;
        if !self.open.is_empty() {
            let prev = std::mem::take(&mut self.open);
            drop_off_ui(prev.into_iter().map(|f| f.doc.into_send_drop()).collect::<Vec<_>>());
            return;
        }
        let files = diffs.files();
        let mut listed: Vec<_> = meta.iter().filter(|m| m.additions + m.deletions > 0).collect();
        listed.sort_by_key(|m| (Some(m.path.as_str()) != editor, m.listed));
        let mut used = 0usize;
        for m in listed {
            let Some((idx, f)) = files.iter().enumerate().find(|(_, f)| f.path() == m.path) else { continue };
            let source = diffs.source_text(idx);
            let est = m.path.len()
                .saturating_add(crate::diff_bytes(std::slice::from_ref(f)))
                .saturating_add(source.as_ref().map_or(0, |t| t.len()))
                .saturating_add(NARROW_DOC_BASE_BYTES);
            if !self.open.is_empty() && used.saturating_add(est) > NARROW_OPEN_MAX_BYTES {
                continue;
            }
            let doc = build_inline(f, source, expand_mode);
            let actual = m.path.len().saturating_add(doc_bytes(&doc));
            if !self.open.is_empty() && used.saturating_add(actual) > NARROW_OPEN_MAX_BYTES {
                drop_off_ui(doc.into_send_drop());
                continue;
            }
            used = used.saturating_add(actual);
            self.open.push_back(OpenFile::new(m.path.clone(), doc));
        }
        // A draft in a folded gap cannot claim its place until the text arrives.
        if let Some(path) = editor { self.prioritize(path); }
    }

    /// Takes the session's newly loaded diffs: open files keep open with their new lines, gone
    /// ones shut.
    pub fn refresh(&mut self, files: &[FileDiff]) {
        let paths = self.open_paths();
        self.replace_docs(Self::from_paths(&paths, files));
    }

    /// Rebuilds keep open order, skipping removed or evicted files. A rendered row
    /// index depends on the reader's local gap expansions as well as the patch.
    pub(crate) fn replace_docs(&mut self, mut next: Self) -> Self {
        let mut previous = self.open.iter_mut();
        for file in &mut next.open {
            let Some(old) = previous.find(|old| old.path == file.path) else { break };
            file.window.clone_from(&old.window);
            if old.doc.expand_mode() != file.doc.expand_mode() || old.doc.wrap() != file.doc.wrap()
                || old.doc.files() != file.doc.files() { continue; }
            let (before, incoming) = (old.doc.source_text(0), file.doc.source_text(0));
            if before != incoming { continue; }
            // Preserve local folds while sharing the incoming preview's allocation.
            if let (Some(before), Some(incoming)) = (before, incoming)
                && !Arc::ptr_eq(&before, &incoming)
                && !old.doc.attach_file_source(&file.path, incoming)
            {
                continue;
            }
            std::mem::swap(&mut old.doc, &mut file.doc);
        }
        std::mem::replace(self, next)
    }

    /// Rebuilds open narrow diffs from `diffs`, preserving attached full-file text and `expand_mode`.
    pub fn from_doc(paths: &[String], diffs: &DiffDocState, expand_mode: ExpandMode) -> Self {
        let files = diffs.files();
        let open = paths
            .iter()
            .filter_map(|path| {
                files
                    .iter()
                    .enumerate()
                    .find(|(_, f)| f.path() == path)
                    .map(|(idx, f)| OpenFile::new(path.clone(), build_inline(f, diffs.source_text(idx), expand_mode)))
            })
            .collect();
        let mut out = Self { open, plan_cache: std::cell::RefCell::new(None) };
        out.evict_over_budget();
        out
    }

    pub fn from_paths(paths: &[String], files: &[FileDiff]) -> Self {
        let open = paths
            .iter()
            .filter_map(|path| {
                files
                    .iter()
                    .find(|f| f.path() == path)
                    .map(|f| OpenFile::new(path.clone(), DiffDocState::inline(f.clone())))
            })
            .collect();
        let mut out = Self { open, plan_cache: std::cell::RefCell::new(None) };
        out.evict_over_budget();
        out
    }

    pub fn from_prepared(open: Vec<(String, PreparedDiffDoc)>) -> Self {
        let mut out = Self {
            open: open.into_iter().map(|(p, d)| OpenFile::new(p, d.into_state())).collect(),
            plan_cache: std::cell::RefCell::new(None),
        };
        out.evict_over_budget();
        out
    }

    pub fn into_send_drop(self) -> impl Send + 'static {
        self.open.into_iter().map(|f| (f.path, f.doc.into_send_drop())).collect::<Vec<_>>()
    }

    /// Settings › Wrap lines: whether `set_wrap(wrap)` would change an open diff.
    pub fn wraps_otherwise(&self, wrap: bool) -> bool {
        self.open.iter().any(|f| f.doc.wrap() != wrap)
    }

    pub fn set_wrap(&mut self, wrap: bool) {
        for file in &mut self.open {
            if file.doc.wrap() != wrap {
                file.doc.set_wrap(wrap);
                // The new list has a different scrollport. Reproject the comment
                // mode's source selection when the new viewer is visible.
                file.doc.state.set_selection(None);
            }
        }
    }

    pub fn set_expand_mode(&mut self, mode: ExpandMode) {
        let mut changed = false;
        for file in &mut self.open {
            if file.doc.expand_mode() != mode {
                file.doc.set_expand_mode(mode);
                changed = true;
            }
        }
        if changed {
            *self.plan_cache.get_mut() = None;
        }
    }

    /// Open accordions follow the same source checks as the main diff.
    pub(crate) fn attached_texts_for(&self, next: Option<&DiffSnapshot>) -> Vec<(String, Arc<str>)> {
        self.open_diffs()
            .filter_map(|(path, doc)| doc.retained_source(0, next).map(|text| (path.clone(), text)))
            .collect()
    }

    /// A late read can push the open files over their combined budget even
    /// though each individual diff fits its own text limit.
    pub(crate) fn attach_fetched(&mut self, path: &str, text: Arc<str>) {
        if self.diff_mut(path).is_some_and(|doc| doc.attach_file_source(path, text)) {
            self.evict_over_budget();
        }
    }

    pub(crate) fn attach_preserved(&mut self, texts: &[(String, Arc<str>)]) -> bool {
        let mut added = false;
        for (path, text) in texts {
            if let Some(doc) = self.diff_mut(path)
                && doc.state.attached_text(0).is_none()
            {
                added |= doc.attach_file_source(path, Arc::clone(text));
            }
        }
        if added {
            self.evict_over_budget();
        }
        added
    }

    fn file(&self, path: &str) -> Option<&OpenFile> { self.open.iter().find(|f| f.path == path) }

    fn file_mut(&mut self, path: &str) -> Option<&mut OpenFile> { self.open.iter_mut().find(|f| f.path == path) }

    pub fn diff(&self, path: &str) -> Option<&DiffDocState> { self.file(path).map(|f| &f.doc) }

    pub fn diff_mut(&mut self, path: &str) -> Option<&mut DiffDocState> { self.file_mut(path).map(|f| &mut f.doc) }
}

fn update_narrow(host: &mut dyn ReviewHost, sid: &str, path: Option<&str>) {
    let wrap = host.wrap_lines();
    let live_base = host.live_server().map(|s| s.base.clone());
    let editor = if path.is_none() { host.preferred_narrow_editor(sid) } else { None };
    let review = host.review_mut();
    let expand_mode = review.expand_mode;
    let Some(sr) = review.session_for_mut(sid, live_base.as_deref()) else { return };
    match path {
        Some(p) => sr.narrow.toggle(&sr.diffs, p, expand_mode),
        None => sr.narrow.toggle_all(&sr.diffs, &sr.meta, expand_mode, editor.as_deref()),
    }
    sr.narrow.set_wrap(wrap);
    host.on_review_changed(sid);
    // Request missing context once on open, never from the per-frame selection poll.
    if live_base.is_some() && host.narrow_review_visible(sid) && host.needs_narrow_sources(sid, path) {
        crate::refresh(host, sid);
    }
}

/// Expands all changed files or collapses all open files in session `sid`'s narrow view.
pub fn toggle_all(host: &mut dyn ReviewHost, sid: &str, _tx: &mut Tx) {
    update_narrow(host, sid, None);
}

/// Expands or collapses file `path` in session `sid`'s narrow Changes accordion.
pub fn toggle_file(host: &mut dyn ReviewHost, sid: &str, path: &str, _tx: &mut Tx) {
    update_narrow(host, sid, Some(path));
}

/// Opens `path` in the host's Files panel for the active session.
pub fn open_file(host: &mut dyn ReviewHost, path: &str, tx: &mut Tx) {
    let Some(sid) = host.active_session_id().map(str::to_owned) else { return };
    host.open_file_in_files_panel(&sid, path, tx);
}

/// Accordion file trigger height on desktop pointers (`h(32.0)`).
const TRIGGER_H_DESKTOP: f32 = 32.0;
/// Apple HIG minimum touch target height (`44.0 pt`) under `touch_controls()`.
const TOUCH_TARGET_H: f32 = 44.0;
/// Conservative lower-bound height of an open file's summary banner on desktop
/// (`py(8) + h(24) + 0.5 border`).
const SUMMARY_H_DESKTOP: f32 = 40.5;
/// Conservative lower-bound height of an open file's summary banner under `touch_controls()`
/// (`py(4) + h(44) + 0.5 border` snaps down to `52.3333 pt` at `@3x`, so `52.0` stays a strict
/// lower bound across `@1x..@4x` DPRs).
const SUMMARY_H_TOUCH: f32 = 52.0;

pub(super) fn trigger_height(touch: bool) -> f32 {
    if touch { TOUCH_TARGET_H } else { TRIGGER_H_DESKTOP }
}

pub(super) fn summary_height(touch: bool) -> f32 {
    if touch { SUMMARY_H_TOUCH } else { SUMMARY_H_DESKTOP }
}

/// `DiffChanges` standard: the mono face at 14 / 21, regular.
const COUNT: TextStyle = TextStyle::new(14.0, 440.0).mono().lh(21.0);
/// `button-v2` small: 13 / 20 at 530.
const BUTTON: TextStyle = UI_MED.lh(20.0);
/// An accordion trigger: `font-size-small` at 440 on `line-height-large`.
const ROW: TextStyle = UI.lh(20.0);

/// `chevron-grabber-vertical`.
static GRABBER: Icon = Icon {
    name: "chevron-grabber-vertical",
    view: 20.0,
    body: r#"<path d="M6.66675 12.4998L10.0001 15.8332L13.3334 12.4998M6.66675 7.49984L10.0001 4.1665L13.3334 7.49984" stroke="currentColor" stroke-linecap="square" fill="none"/>"#,
};

/// The narrow Changes view of session `id`, `title` (the plugin's source picker) at its header's
/// start, with optional line comments `notes` attached to each open inline diff.
pub fn view<H: ReviewHost + 'static>(
    s: &H,
    p: &Pal,
    id: &str,
    title: El,
    notes: Option<Rc<dyn LineNotes<H>>>,
) -> El {
    let mut empty = None;
    let live_base = s.live_server().map(|srv| srv.base.as_str());
    let sr = s.review().session_for(id, live_base).unwrap_or_else(|| empty.insert(SessionReview::default()));
    let (adds, dels) = sr.totals();
    let has = !sr.meta.is_empty();
    let touch = opencode_ui::style::touch_controls();
    let toggle = has.then(|| {
        let sid = id.to_owned();
        toggle_all_button_shell(p, sr.narrow.open.is_empty(), touch)
            .on_press(move |s: &mut H, tx: &mut Tx| toggle_all(s, &sid, tx))
    });
    let head = header_shell(p, has, adds, dels, title, toggle, touch);
    let body = if has { flat::list(s, p, id, sr, notes) } else { empty_state(p, sr) };
    view_frame(p, head, body)
}

fn view_frame(p: &Pal, head: El, body: El) -> El {
    col()
        .key("narrow-review")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(p.bg_base)
        .child(head)
        .child(body)
}

fn toggle_all_button_shell(p: &Pal, empty_open: bool, touch: bool) -> El {
    let label = if empty_open { t!("ui.sessionReview.expandAll") } else { t!("ui.sessionReview.collapseAll") };
    row()
        .key("narrow-review-expand")
        .role("button")
        .label(label)
        .h(if touch { TOUCH_TARGET_H } else { 24.0 })
        .px(if touch { 12.0 } else { 9.0 })
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .radius(4.0)
        .fill(p.q.neutral)
        .elevate(opencode_ui::toast::neutral_lift(p))
        .focus_default(p)
        .hover(p.hover)
        .press(p.pressed)
        .child(icon(&GRABBER, 16.0).color(p.icon))
        .child(text(label).font(BUTTON).color(p.text).truncate().shrink().min_w(0.0))
}

/// `session-review-header` (`!px-2 !h-10 !pb-0`, a 1 px `border-base` rule along its foot;
/// 52 tall with 44 pt touch targets under `touch_controls()`): three columns, the middle one the
/// totals.
fn header_shell(p: &Pal, has: bool, adds: u32, dels: u32, scope: El, toggle: Option<El>, touch: bool) -> El {
    let h = if touch { 52.0 } else { 40.0 };
    let scope = if touch { scope.h(TOUCH_TARGET_H) } else { scope };
    let side = |e: El| row().grow(1.0).w(0.0).min_w(0.0).center_y().child(e);
    row()
        .key("narrow-review-header")
        .w_full()
        .h(h)
        .min_h(h)
        .px(8.0)
        .center_y()
        .child(el().key("rule").pin(Some(0.0), None, Some(0.0), Some(0.0)).h(1.0).fill(p.border))
        .child(side(row().key("title").shrink().min_w(0.0).child(scope)))
        .children(has.then(|| counts(p, adds, dels)))
        .child(side(row().w_full().min_w(0.0).justify_end().children(toggle)))
}

/// `DiffChanges` standard: `+N` and `-M`, 8 apart, in the diff's colours.
fn counts(p: &Pal, adds: u32, dels: u32) -> El {
    row()
        .key("counts")
        .gap(8.0)
        .center_y()
        // `--text-diff-add-base` and `-delete-base`, which Desktop's theme points at `state-fg-*`.
        .child({ let s = format!("+{adds}"); let n = s.len(); text(s).dir(Direction::Ltr).font(COUNT).color(p.success).a11y_replace(0..n, format!("{adds} {}", t!("ui.sessionReview.change.added"))) })
        .child({ let s = format!("-{dels}"); let n = s.len(); text(s).dir(Direction::Ltr).font(COUNT).color(p.danger).a11y_replace(0..n, format!("{dels} {}", t!("ui.sessionReview.change.removed"))) })
}

fn empty_state(p: &Pal, sr: &SessionReview) -> El {
    let msg = match () {
        _ if !sr.load.ready() => t!("plugin.review.loadingChanges"),
        _ if sr.load.no_git() => t!("rune.review.noGit"),
        _ => sr.mode.empty_label(),
    };
    col().key("narrow-review-empty").w_full().px(8.0).py(8.0).child(text(msg).font(UI).color(p.faint).wrap())
}

pub(super) fn list_container(p: &Pal, scroll_key: String, items: El) -> El {
    let bar = scroll_bar(p);
    let items = items.pr(scroll_gutter(&bar, &scroll_key, &format!("{scroll_key}/narrow-review-list")));
    col()
        .key(scroll_key)
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(items)
        .scroll_bar_styled(bar)
}

fn trigger_shell(p: &Pal, m: &ReviewFileMeta, open: bool, last: bool, prev_open: bool, touch: bool) -> El {
    let trimmed = opencode_kit::path::trim(&m.path);
    let (dir, name) = opencode_kit::path::split(&m.path);
    let shown = opencode_ui::one_line::one_line(trimmed);
    let path_label = if !dir.is_empty() && !name.is_empty() {
        let dir_len = opencode_ui::one_line::one_line(dir).len();
        let shown_len = shown.len();
        let base = text(shown).font(ROW).color(p.v1_text_base).truncate_head();
        if dir_len < shown_len
            && let (Ok(start), Ok(end)) = (u32::try_from(dir_len), u32::try_from(shown_len))
        {
            base.color_spans_shared(Rc::from([ColorSpan::new(start, end, p.standard.text)]))
        } else {
            base
        }
    } else {
        text(shown)
            .font(ROW)
            .color(if dir.is_empty() { p.standard.text } else { p.v1_text_base })
            .truncate()
    }
    .key("name")
    .dir(Direction::Ltr)
    .grow(1.0)
    .shrink()
    .min_w(0.0);
    let can = m.additions + m.deletions > 0;
    let r = row()
        .key("trigger")
        .role("button")
        .label(m.path.clone())
        .expanded(open)
        .w_full()
        .h(trigger_height(touch))
        .px(12.0)
        .gap(20.0)
        .center_y()
        .fill(p.bg_base)
        .border_sides([if prev_open { 1.0 } else { 0.0 }, 0.0, if last { 0.0 } else { 1.0 }, 0.0], p.border)
        // `simple-overlay-hover` under the pointer, eased in and out over 0.15 s
        // (`accordion.css`'s `transition: background-color 0.15s ease`). Desktop's selected file
        // (`session-review.css:53-57`) never fills: Kobalte's item overwrites the
        // `session-review-accordion-item` slot that rule needs.
        .child(
            row()
                .key("file")
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(12.0)
                .center_y()
                .child(icon(rune_theme_opencode::file_icons::file(&m.path), 16.0))
                .child(path_label),
        );
    if !can {
        return r.disabled(true).focusable(false);
    }
    // `session-review-diff-chevron`: chevron-down at small (14) in icon-weaker, turned
    // -90deg while shut (`session-review.css:163-172`).
    r.focus_inset(p)
        .hover(p.hover)
        .press(p.pressed)
        .hover_motion(HOVER_FADE, HOVER_FADE)
        .child(
            icon(&ic::CHEVRON_DOWN, 14.0)
                .key("chevron")
                .color(p.icon_faint)
                .icon_rotation(if open { 0.0 } else { -std::f32::consts::FRAC_PI_2 }),
        )
}

/// An accordion trigger: 32 tall on desktop pointers (44 tall under `touch_controls()`),
/// `8 12` in, the file's icon, its folder in `text-base` (v1) and its name in `text-strong`,
/// 12 apart; the chevron at its end turns down while open.
pub(super) fn trigger<H: ReviewHost + 'static>(
    p: &Pal,
    id: &str,
    m: &ReviewFileMeta,
    open: bool,
    last: bool,
    prev_open: bool,
    touch: bool,
) -> El {
    let r = trigger_shell(p, m, open, last, prev_open, touch);
    if m.additions + m.deletions == 0 {
        return r;
    }
    let (sid, path) = (id.to_owned(), m.path.clone());
    r.on_press(move |s: &mut H, tx: &mut Tx| toggle_file(s, &sid, &path, tx))
}

fn open_file_button_shell(p: &Pal, path: &str, touch: bool) -> El {
    let button = row()
        .key("open-file")
        .role("button")
        .label(format!("{}: {path}", t!("ui.sessionReview.openFile")))
        .h(if touch { TOUCH_TARGET_H } else { 24.0 })
        .px(if touch { 12.0 } else { 9.0 })
        .gap(6.0)
        .center_y()
        .radius(4.0)
        .focus_default(p)
        .hover(p.hover)
        .press(p.pressed)
        .child(icon(&ic::OPEN_FILE, 16.0).color(p.icon))
        .child(text(t!("ui.sessionReview.openFile")).font(BUTTON).color(p.text));
    if touch { button.min_w(TOUCH_TARGET_H) } else { button }
}

fn summary_shell(p: &Pal, m: &ReviewFileMeta, open: El, touch: bool) -> El {
    const CHANGE: TextStyle = UI_SMALL;
    let lead = match m.status {
        FileStatus::Added => row().gap(12.0).center_y().child(text(t!("ui.sessionReview.change.added")).font(CHANGE).color(p.success)).child(counts(p, m.additions, m.deletions)),
        FileStatus::Deleted => row().gap(12.0).center_y().child(text(t!("ui.sessionReview.change.removed")).font(CHANGE).color(p.danger)).child(counts(p, m.additions, m.deletions)),
        _ => counts(p, m.additions, m.deletions),
    };
    row()
        .key("summary")
        .w_full()
        .min_h(if touch { TOUCH_TARGET_H } else { 32.0 })
        .py(if touch { 4.0 } else { 8.0 })
        .px(12.0)
        .gap(12.0)
        .center_y()
        .fill(p.bg_base)
        .border_sides([0.0, 0.0, 0.5, 0.0], p.border)
        .border_layout()
        .child(lead)
        .child(el().grow(1.0))
        .child(open)
}

/// `session-review-change-summary`: `8 12` in (`4 12` with a 44 pt Open file button under
/// `touch_controls()`), the file's `+N -M` (Added or Removed for a new or deleted file), and Open
/// file at its end; a 0.5 pt `border-base` rule under it.
pub(super) fn summary<H: ReviewHost + 'static>(p: &Pal, m: &ReviewFileMeta, touch: bool) -> El {
    let path = m.path.clone();
    let open = open_file_button_shell(p, &m.path, touch)
        .on_press(move |s: &mut H, tx: &mut Tx| open_file(s, &path, tx));
    summary_shell(p, m, open, touch)
}

/// Refreshes any `Pending` incremental syntax highlight chunks across open review diffs.
pub(crate) fn poll_syntax(host: &mut dyn ReviewHost, tx: &mut Tx) -> bool {
    if !host.review_surface_visible() {
        return false;
    }
    let sessions = &host.review().sessions;
    if !sessions.values().any(|sr| sr.diffs.has_pending_highlights() || sr.narrow.has_pending_highlights()) {
        return false;
    }
    #[cfg(target_arch = "wasm32")]
    if opencode_code_view::step_wasm_slice() {
        tx.wake_after(std::time::Duration::from_millis(4));
    }
    let mut changed_sids = Vec::new();
    for (sid, sr) in &mut host.review_mut().sessions {
        if sr.diffs.poll_highlights() | sr.narrow.poll_highlights() {
            sr.stamp += 1;
            changed_sids.push(sid.clone());
        }
    }
    if changed_sids.is_empty() {
        return false;
    }
    for sid in changed_sids {
        host.on_review_changed(&sid);
    }
    tx.instant();
    true
}
