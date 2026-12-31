//! Desktop host adapter for `opencode-feature-review` (`features/review`).

pub use opencode_feature_review::*;

#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
mod stories;

use opencode_code_view::ExpandMode;
use opencode_kernel::{Feature, KernelBuilder, Slot};
use rune::time::Instant;
use rune::Tx;
use rune_kit::diff::DiffMode;
use serde_json::Value;

use crate::{App, Route};

pub(crate) static REVIEW: Slot<ReviewPane> = Slot::new();

fn queue_edit<'a>(s: &'a App, sid: &str) -> Option<&'a crate::queue::machine::Edit> {
    s.kernel.slots.try_untracked(&crate::queue::QUEUE_OPS)?
        .for_server(s.checkout.active_untracked()).get(sid)?.edit()
}

pub(crate) fn preview_source(s: &App, sid: &str, path: &str, range: crate::line_comments::Range) -> Option<u64> {
    let sr = s.review_untracked().session_for(sid, s.live_review_base())?;
    let version = sr.diffs.preview_fingerprint(sr.diffs.file_index(path)?, range)?;
    scoped_preview_source(s, sid, sr.mode, version)
}

fn scoped_preview_source(s: &App, sid: &str, mode: ChangeMode, version: u64) -> Option<u64> {
    use std::hash::{DefaultHasher, Hash, Hasher};

    let base = s.live_review_base()?;
    let mut hash = DefaultHasher::new();
    (base, sid, dir_key(ReviewHost::session_directory(s, sid)?), mode, version).hash(&mut hash);
    Some(hash.finish())
}

impl ReviewHost for App {
    crate::kernel::impl_app_slot_methods!(REVIEW => get: review, untracked: review_untracked, mut: review_mut -> ReviewPane);
    crate::kernel::delegate_app_host_methods!(
        session_directory, live_server_ref, server_label_active, format_wire_error_user,
    );
    crate::kernel::forward_app_methods! {
        fn review_shown(&self) -> bool;
        fn review_surface_visible(&self) -> bool;
    }
    crate::kernel::impl_app_spawn_reply_job!(ReviewJob, execute_job, apply_reply);

    fn narrow_review_visible(&self, sid: &str) -> bool {
        self.panels_folded() && self.active_session_id() == Some(sid) && self.narrow_view() == REVIEW_KEY
    }

    fn preferred_narrow_editor(&self, sid: &str) -> Option<String> {
        let sr = self.review_untracked().session_for(sid, self.live_review_base())?;
        if sr.narrow.open_diffs().next().is_some() { return None; }
        let lc = self.kernel.slots.untracked(&crate::line_comments::LINE_COMMENTS);
        let session = lc.session_matching(crate::servers::runtime::active(self), sid, crate::servers::runtime::same_peer_key)?;
        session.editors(crate::line_comments::Surface::Narrow)
            .filter(|(_, _, path)| sr.diffs.file_index(path).is_some())
            .max().map(|(_, _, path)| path.to_owned())
    }

    fn wide_editor(&self, sid: &str, path: &str) -> Option<opencode_code_view::diff::state::WideEditor> {
        use crate::line_comments::Surface;
        let lc = self.kernel.slots.try_untracked(&crate::line_comments::LINE_COMMENTS)?;
        let session = lc.session_matching(crate::servers::runtime::active(self), sid, crate::servers::runtime::same_peer_key)?;
        let mode = session.mode(Surface::Review, path);
        mode.draft()?;
        let range = mode.selected()?;
        let sr = self.review_untracked().session_for(sid, self.live_review_base())?;
        let other_files = session.editors(Surface::Review)
            .filter(|&(_, _, p)| p != path)
            .filter_map(|(_, _, p)| sr.diffs.file_index(p)).collect();
        Some(opencode_code_view::diff::state::WideEditor { range, other_files })
    }

    fn needs_narrow_sources(&self, sid: &str, opened: Option<&str>) -> bool {
        let Some(sr) = self.review_untracked().session_for(sid, self.live_review_base()) else { return false };
        let lc = self.kernel.slots.untracked(&crate::line_comments::LINE_COMMENTS);
        let Some(session) = lc.session_matching(crate::servers::runtime::active(self), sid, crate::servers::runtime::same_peer_key) else { return false };
        if sr.narrow.open_diffs().any(|(path, doc)| {
            let mode = session.mode(crate::line_comments::Surface::Narrow, path);
            opened.is_none_or(|p| p == path) && mode.draft().is_some()
                && mode.selected().is_some_and(|range| doc.needs_comment_context(0, range))
        }) { return true; }
        // A later read for another file can supersede a saved comment's request
        // while the file is closed. Its editor no longer exists on reopen.
        self.kernel.slots.untracked(&crate::quote::QUOTE).items.iter().any(|item| {
            let Some(file) = item.comment.file() else { return false };
            opened.is_none_or(|p| p == file.path) && sr.narrow.is_open(&file.path)
                && session.missing_review_preview(file).is_some_and(|(range, saved)| {
                    preview_source(self, sid, &file.path, range) == Some(saved)
                })
        })
    }

    fn selected_narrow_card(&self, sid: &str) -> Option<(String, crate::line_comments::Range)> {
        if !self.narrow_review_visible(sid) { return None; }
        let lc = self.kernel.slots.untracked(&crate::line_comments::LINE_COMMENTS);
        let session = lc.session_matching(crate::servers::runtime::active(self), sid, crate::servers::runtime::same_peer_key)?;
        let target = session.focus.active()?;
        let selected = self.review_untracked().sessions.get(sid)?.narrow.diff(&target.file)?.selection()?;
        let range = session.on_file(&target.file).find(|item| item.id == target.id)?.selection;
        (selected == range.diff_selection(0)).then(|| (target.file.clone(), range))
    }

    fn pending_review_previews(&self, sid: &str) -> Vec<(String, crate::line_comments::Range)> {
        if self.active_session_id() != Some(sid) || !self.route_matches_server() { return Vec::new(); }
        let Some(lc) = self.kernel.slots.try_untracked(&crate::line_comments::LINE_COMMENTS) else { return Vec::new() };
        let Some(session) = lc.session_matching(crate::servers::runtime::active(self), sid, crate::servers::runtime::same_peer_key) else { return Vec::new() };
        let quotes = self.kernel.slots.untracked(&crate::quote::QUOTE);
        let stash = queue_edit(self, sid).into_iter().flat_map(|edit| &edit.stash.quotes);
        let cards = quotes.items.iter().map(|item| &item.comment).chain(stash).filter_map(|comment| {
            let file = comment.file()?;
            let (range, _) = session.missing_review_preview(file)?;
            Some((file.path.clone(), range))
        });
        // The newest read supersedes earlier ones, including reads for unsaved drafts.
        cards.chain(session.review_drafts().map(|(path, range, _)| (path.to_owned(), range))).collect()
    }

    fn on_review_sources(&mut self, sid: &str, source: ReviewSources<'_>) {
        use opencode_feature_annotations::line_comments::host::diff_doc_preview;
        use opencode_feature_annotations::line_comments::machine::ReviewExcerpt;
        use opencode_kit::model::PromptComment;

        let slots = &self.kernel.slots;
        let Some(lc) = slots.try_untracked(&crate::line_comments::LINE_COMMENTS) else { return };
        let server = crate::servers::runtime::active(self);
        let Some(session) = lc.session_matching(server, sid, crate::servers::runtime::same_peer_key) else { return };
        let Some(sr) = self.review_untracked().session_for(sid, self.live_review_base()) else { return };
        if !crate::queue::owns_session_draft(self, sid) { return; }
        let shown = self.composer_holds(sid);
        if shown && (self.active_session_id() != Some(sid) || !self.route_matches_server()) { return; }
        let read = |path: &str, range| {
            let (version, text) = match source {
                ReviewSources::Diff(full) => full.comment_preview(path, range)?,
                ReviewSources::File(file) if file == path => {
                    let version = sr.diffs.preview_fingerprint(sr.diffs.file_index(path)?, range)?;
                    (version, diff_doc_preview(&sr.diffs, path, range)?)
                }
                ReviewSources::File(_) => return None,
            };
            Some((scoped_preview_source(self, sid, sr.mode, version)?, text))
        };
        let drafts: Vec<_> = session.review_drafts().filter_map(|(path, range, saved)| {
            let (version, text) = read(path, range)?;
            if saved == Some(version) { return None; }
            let excerpt = ReviewExcerpt::capture(range, version, text)?;
            Some((path.to_owned(), excerpt))
        }).collect();
        // A tab switch parks the original cards while the read is in flight. Resolve
        // the owner at delivery and leave the other tab's composer untouched.
        let update = |(i, comment): (usize, &PromptComment)| {
            let file = comment.file()?;
            let (range, saved) = session.missing_review_preview(file)?;
            let (version, preview) = read(&file.path, range)?;
            if saved != version { return None; }
            if file.preview.as_deref().is_some_and(|p| preview.split_once('\n').map(|(first, _)| first) != Some(p)) {
                return None;
            }
            Some((i, preview))
        };
        let updates: Vec<_> = if shown {
            slots.untracked(&crate::quote::QUOTE).items.iter().map(|item| &item.comment).enumerate().filter_map(update).collect()
        } else {
            slots.untracked(&crate::restore::RESTORE).parked.get(sid).into_iter()
                .flat_map(|draft| &draft.quotes).enumerate().filter_map(update).collect()
        };
        // The queue restores the displaced composer on cancel or confirm. Off-tab it
        // also holds the edited row until resume. Only the visible copy is live on-tab.
        let edit = queue_edit(self, sid);
        let stash: Vec<_> = edit.into_iter().flat_map(|e| &e.stash.quotes).enumerate().filter_map(update).collect();
        let parked: Vec<_> = edit.filter(|_| !shown).into_iter().flat_map(|e| &e.draft.quotes).enumerate().filter_map(update).collect();
        if !drafts.is_empty() {
            let server = server.clone();
            let lc = self.kernel.slots.get_mut(&crate::line_comments::LINE_COMMENTS);
            if let Some(session) = lc.session_mut_matching(&server, sid, crate::servers::runtime::same_peer_key) {
                for (path, excerpt) in drafts { session.supply_review_excerpt(&path, excerpt); }
            }
        }
        if (!stash.is_empty() || !parked.is_empty())
            && let Some(queue) = crate::queue::QueueHost::queue_ops_mut(self).get_mut(sid)
        {
            let _ = queue.step(crate::queue::machine::Event::EditPreviews { stash, parked }, &[], &[]);
        }
        if updates.is_empty() { return; }
        if !shown {
            let restore = self.kernel.slots.get_or_default_mut_untracked(&crate::restore::RESTORE);
            let Some(draft) = restore.parked.get_mut(sid) else { return };
            for (i, preview) in updates {
                if let PromptComment::File(file) = &mut draft.quotes[i] {
                    file.preview = Some(preview);
                }
            }
            restore.note_parked_drafts_changed();
            return;
        }
        let quotes = self.kernel.slots.get_mut(&crate::quote::QUOTE);
        for (i, preview) in updates {
            if let PromptComment::File(file) = &mut quotes.items[i].comment {
                file.preview = Some(preview);
            }
        }
    }

    fn server_jobs_token(&self) -> Option<std::sync::Weak<()>> {
        Some(App::server_jobs_token(self))
    }

    fn session_project_root(&self, sid: &str) -> Option<String> {
        let info = self.session(sid)?;
        let dir = info.directory.as_str();
        if let Some(project) = self.project_for_session(info) {
            if dir.is_empty() {
                return Some(project.directory.clone());
            }
            // Resolve to the session's active worktree root (longest matching worktree containing
            // `info.directory`), else `project.directory` if it contains `info.directory`, else
            // `info.directory` (`packages/gui-plugins/src/review/folder-machine.ts`).
            if let Some(worktree) = self
                .project_worktrees(&project.id, &project.directory)
                .into_iter()
                .filter(|w| opencode_kit::path::contains(w, dir))
                .max_by_key(|w| opencode_kit::path::trim(w).len())
            {
                return Some(worktree);
            }
            if opencode_kit::path::contains(&project.directory, dir) {
                return Some(project.directory.clone());
            }
        }
        Some(info.directory.clone())
    }

    fn fixture_root(&self) -> Option<&Value> {
        Some(&self.fixture_run.fixture)
    }

    fn saved_mode(&self, sid: &str) -> Option<ChangeMode> {
        crate::plugin_host::native::diff::stored_review_mode(self, sid)
    }

    fn route_matches_server(&self) -> bool {
        match rune::Tracked::untracked(&self.route) {
            Route::Session { server, .. } => {
                crate::servers::runtime::same_peer_key(server, self.checkout.active_untracked())
            }
            _ => !matches!(rune::Tracked::untracked(&self.source), crate::Source::Live { .. }),
        }
    }

    fn should_refresh_on_poll(&self) -> bool {
        App::review_shown(self) || self.fixture_run.stage.is_some()
    }

    fn wrap_lines(&self) -> bool {
        self.settings.mobile_diff_wrap
    }

    fn show_review_tab(&mut self, sid: &str, focus_panel: bool, tx: &mut Tx) {
        let saved_focus = (self.composer.focused, self.kernel.slots.get(&crate::panels::SIDE).focus.mode());
        self.show_pane_tab(tx, |s| s.show_side_tab(sid, REVIEW_KEY, None));
        if focus_panel {
            let pane = crate::panels::tabs::session_tab_pane(
                &self.session_side_mut(sid).tab_state.tabs,
                REVIEW_KEY,
            );
            let side = self.kernel.slots.get_mut(&crate::panels::SIDE);
            side.focus.focus();
            side.active_pane_focus = pane;
            self.composer.focused = false;
        } else {
            self.composer.focused = saved_focus.0;
            self.kernel.slots.get_mut(&crate::panels::SIDE).focus.restore(saved_focus.1);
        }
    }

    fn open_file_in_files_panel(&mut self, sid: &str, path: &str, tx: &mut Tx) {
        self.open_link(sid, None, path, tx);
    }

    fn trace_review_asked(&self, sid: &str, revision: u64) {
        crate::files::trace::review_asked(sid, revision);
    }

    fn trace_review_landed(&self, sid: &str, revision: u64, swap: Instant, files: usize) {
        crate::files::trace::review_landed(sid, revision, swap, files);
    }
}

impl App {
    /// Opens the review tab, and the side region with it (Desktop's `show`): added to the
    /// strip when it isn't there, selected, its changes read.
    pub fn show_review(&mut self, sid: &str, tx: &mut Tx) {
        crate::files::split::show_review(self, sid, tx);
    }

    /// A review summary or diff surface is active: the side region is open (so the Review tab
    /// badge, `+` menu, or `Files` git indicators may read summary counts) or a Review diff surface
    /// (`review:changes`, narrow Changes, or a visible plugin `ui.diffView`) is visible on screen.
    pub fn review_shown(&self) -> bool {
        self.side_open() || self.review_surface_visible()
    }

    pub(crate) fn builtin_review_visible(&self) -> bool {
        if !self.panels_folded() {
            if self.side_tab_visible(REVIEW_KEY) {
                return true;
            }
            // In normal wide mode with an initialized `SessionSideState`, `side_tab_visible` is
            // already authoritative; only fall back to `is_review_active()` -> `resolve_side_region()`
            // for fixture runs or sessions whose side state has not been materialized yet.
            let needs_fallback = self.fixture_run.stage.is_some()
                || self.panel_session_id().is_some_and(|sid| {
                    !self
                        .kernel
                        .slots
                        .untracked(&crate::panels::SIDE)
                        .sessions
                        .contains_key(sid)
                });
            return needs_fallback && self.side_open() && self.is_review_active();
        }
        self.narrow_view().starts_with("review")
            || rune::Tracked::untracked(&self.layout)
                .narrow
                .more
                .drawn_view()
                .is_some_and(|v| v.starts_with("review"))
    }

    /// Review-specific visibility: true when the built-in Review tab is open in a wide pane,
    /// narrow Changes (or its More drawer view) is shown, or any currently visible plugin surface
    /// renders `ui.diffView` over a session `DiffDocument`.
    pub fn review_surface_visible(&self) -> bool {
        self.builtin_review_visible()
            || crate::plugin_host::native::diff::has_visible_diff_view(self)
    }

    pub fn is_review_active(&self) -> bool {
        let stage = self.fixture_run.stage.is_some();
        if !(self.side_open() || self.bottom_open() || stage) {
            return false;
        }
        let Some(reg) = self.resolve_side_region() else {
            return false;
        };
        let pane_open = if reg.active_pane == crate::panels::SessionPane::Bottom {
            self.bottom_open()
        } else {
            self.side_open()
        };
        (pane_open || stage) && reg.active.as_deref() == Some(REVIEW_KEY)
    }

    pub fn note_review_event(&mut self, ty: &str, data: &Value) -> bool {
        crate::files::split::ready_module(self).is_some_and(|m| (m.note_review_event)(self, ty, data))
    }

    pub fn ensure_session_review(&mut self, session_id: &str) {
        crate::files::split::ensure_session_review(self, session_id);
    }

    pub fn prefetch_review_vcs(&mut self, directory: &str) {
        if let Some(m) = crate::files::split::ready_module(self) { (m.prefetch_review_vcs)(self, directory); }
    }

    pub fn refresh_review_on_open(&mut self, session_id: &str) {
        crate::files::split::refresh_review_on_open(self, session_id);
    }

    pub fn note_review_branch_updated(&mut self, directory: &str, branch: Option<String>) {
        if let Some(m) = crate::files::split::ready_module(self) { (m.note_review_branch_updated)(self, directory, branch); }
    }

    /// Compares `mode` in the routed session's review.
    pub fn set_review_change_mode(&mut self, mode: ChangeMode) {
        if let Some(m) = crate::files::split::ready_module(self) { (m.set_review_change_mode)(self, mode); }
    }

    pub fn set_session_change_mode(&mut self, sid: &str, mode: ChangeMode) {
        crate::files::split::set_session_change_mode(self, sid, mode, false);
    }

    pub fn set_review_diff_mode(&mut self, mode: DiffMode) {
        crate::files::split::set_review_diff_mode(self, mode);
    }

    /// Whether a horizontal layout flight or divider drag is moving the Review pane edge.
    pub(crate) fn review_width_flight_active(&self) -> bool {
        let side = self.kernel.slots.untracked(&crate::panels::SIDE);
        crate::view::sidebar::docked_flight(self)
            || side.is_side_flying()
            || side.chat_resize.dragging()
            || matches!(
                rune::Tracked::untracked(&self.gestures.sidebar_drag),
                crate::view::sidebar::Resize::Dragging(_)
            )
            || rune::Tracked::untracked(&self.workspace_panes.panel_sidebar).is_dragging()
    }

    fn live_review_base(&self) -> Option<&str> {
        match rune::Tracked::untracked(&self.source) {
            crate::Source::Live { server, .. } => Some(server.base.as_str()),
            crate::Source::Fixture => None,
        }
    }

    fn has_review_session(&self, sid: &str) -> bool {
        self.kernel
            .slots
            .try_untracked(&REVIEW)
            .and_then(|r| r.session_for(sid, self.live_review_base()))
            .is_some()
    }

    pub fn set_review_pane_width(&mut self, sid: &str, width: f32) -> bool {
        crate::files::split::ready_module(self).is_some_and(|m| (m.set_review_pane_width)(self, sid, width))
    }

    pub(crate) fn seed_review_pane_width(&mut self, sid: &str, width: f32) -> bool {
        crate::files::split::ready_module(self).is_some_and(|m| (m.seed_review_pane_width)(self, sid, width))
    }

    pub(crate) fn clear_deferred_review_pane_widths(&self) {
        if let Some(m) = crate::files::split::ready_module(self) { (m.clear_deferred_review_pane_widths)(self); }
    }

    pub(crate) fn sync_settled_review_pane_widths(&mut self) -> bool {
        crate::files::split::ready_module(self).is_some_and(|m| (m.sync_settled_review_pane_widths)(self))
    }

    /// Known settled diff-pane width for the built-in wide Review panel, derived from the
    /// current panel width minus any open `ui.panelSidebar` tree width. Returns `0.0` outside a
    /// measured wide window or during storybook stage captures.
    fn known_builtin_review_diff_width(&self) -> f32 {
        if self.panels_folded() || self.fixture_run.stage.is_some() {
            return 0.0;
        }
        let side = self.kernel.slots.untracked(&crate::panels::SIDE);
        let laid_w = side.laid_w.get();
        if !laid_w.is_finite() || laid_w <= 0.0 {
            return 0.0;
        }
        let in_bottom = self
            .panel_session_id()
            .and_then(|sid| side.sessions.get(sid))
            .is_some_and(|st| {
                crate::panels::tabs::session_tab_pane(&st.tab_state.tabs, REVIEW_KEY)
                    == crate::panels::SessionPane::Bottom
            });
        let panel_w = if in_bottom {
            crate::panels::width::bottom_width(self, laid_w, self.sidebar_shown_w())
        } else {
            self.side_width(laid_w)
        };
        crate::plugin_host::native::sidebar::review_diff_pane_width(self, panel_w)
    }

    pub fn set_review_expand_mode(&mut self, mode: ExpandMode) {
        crate::files::split::set_review_expand_mode(self, mode);
    }

    pub fn request_review_file_text(&mut self, f: usize) {
        if let Some(m) = crate::files::split::ready_module(self) { (m.request_review_file_text)(self, f); }
    }

    pub fn route_supports_review(&self) -> bool {
        matches!(*self.route, Route::Session { .. })
    }

    pub fn open_review_for_session(
        &mut self,
        sid: &str,
        mode: Option<ChangeMode>,
        view: Option<DiffMode>,
        path: Option<&str>,
        line: Option<u32>,
        tx: &mut Tx,
    ) {
        crate::files::split::open_review_for_session(self, sid, mode, view, path, line, tx);
    }

    pub(crate) fn expand_review_dir(&mut self, sid: &str, path: &str, open: bool) {
        crate::files::split::expand_review_dir(self, sid, path, open);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct RehydrateCheckStamp {
    side: (u64, u64),
    review: (u64, u64),
    route: (u64, u64),
    layout: (u64, u64),
    plugins: (u64, u64),
    popup: (u64, u64),
    sessions: (u64, u64),
    source: (u64, u64),
    settings_pages: (u64, u64),
    plugin_renders: u64,
    plugin_epoch: u64,
    contrib_epoch: u64,
    flags: u8,
}

#[derive(Default)]
struct RehydrateCheckCache(std::cell::Cell<Option<RehydrateCheckStamp>>);

static REVIEW_REHYDRATE_STAMP: Slot<RehydrateCheckCache> = Slot::new();

#[inline]
fn rehydrate_check_stamp(s: &App) -> RehydrateCheckStamp {
    use rune::Tracked;
    let slots = &s.kernel.slots;
    let active_has_dir = s
        .active_session_id()
        .is_some_and(|sid| s.session_untracked(sid).is_some_and(|i| !i.directory.is_empty()));
    let flags = u8::from(s.panels_folded())
        | (u8::from(s.settings_open()) << 1)
        | (u8::from(s.fixture_run.stage.is_some()) << 2)
        | (u8::from(active_has_dir) << 3);
    RehydrateCheckStamp {
        side: crate::panels::structural_version(s),
        review: (slots.cell_id(&REVIEW), slots.version(&REVIEW)),
        route: (Tracked::id(&s.route), Tracked::version(&s.route)),
        layout: (Tracked::id(&s.layout), Tracked::version(&s.layout)),
        plugins: (Tracked::id(&s.plugins), Tracked::version(&s.plugins)),
        popup: (Tracked::id(&s.popup), Tracked::version(&s.popup)),
        sessions: crate::session_cost::sessions_structural_version(s),
        source: (Tracked::id(&s.source), Tracked::version(&s.source)),
        settings_pages: slots
            .try_tracked(&crate::settings::SETTINGS_PAGES)
            .map_or((0, 0), |t| (Tracked::id(t), Tracked::version(t))),
        // `plugin_host::ui::surfaces` bumps `plugins.renders` whenever a render updates `half.reads`.
        plugin_renders: Tracked::untracked(&s.plugins).renders.get(),
        plugin_epoch: crate::plugin_host::epoch(),
        contrib_epoch: crate::plugin_host::contrib::epoch(),
        flags,
    }
}

/// Synchronously resolves settled Review diff pane widths before `view()` / `DiffViewer::build`.
fn sync_settled_pane_widths(s: &mut App, tx: &mut Tx) -> bool {
    if s.sync_settled_review_pane_widths() {
        tx.instant();
        true
    } else {
        false
    }
}

/// Kernel feature registration for the Review changes engine.
pub struct ReviewFeature;

impl Feature<App> for ReviewFeature {
    fn id(&self) -> &'static str {
        "feature.review"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        #[cfg(not(all(target_arch = "wasm32", rune_wasm_split)))]
        builder.register_slot(&REVIEW);
        builder.register_slot(&REVIEW_REHYDRATE_STAMP);
        // Precaution: `panels.poll` reconciles side tabs and `files.split` drains the chunk first.
        builder
            .schedule(crate::tick::stage::REACT_PANELS, "review.poll", |s, _, tx| {
                crate::files::split::ready_module(s).is_some_and(|m| (m.poll_review)(s, tx))
            })
            .after("files.split");
    }
}

pub(crate) fn set_review_pane_width_impl(s: &mut App, sid: &str, width: f32) -> bool {
    if !s.has_review_session(sid) { return false; }
    let flight_active = s.review_width_flight_active();
    set_pane_width(s, sid, width, flight_active)
}

pub(crate) fn seed_review_pane_width_impl(s: &mut App, sid: &str, width: f32) -> bool {
    if s.review_width_flight_active() || !s.has_review_session(sid) { return false; }
    seed_pane_width(s, sid, width)
}

pub(crate) fn clear_deferred_review_pane_widths_impl(s: &App) {
    if let Some(review) = s.kernel.slots.try_untracked(&REVIEW) {
        review.clear_deferred_pane_widths(s.live_review_base());
    }
}

pub(crate) fn sync_settled_review_pane_widths_impl(s: &mut App) -> bool {
    if s.review_width_flight_active() { return false; }
    let live_base = s.live_review_base();
    let active_sid = match rune::Tracked::untracked(&s.route) {
        Route::Session { server, id }
            if live_base.is_none()
                || crate::servers::runtime::same_peer_key(server, s.checkout.active_untracked()) =>
        {
            id.clone()
        }
        _ => return false,
    };
    let mut changed = false;
    let active_had_deferred = s
        .kernel
        .slots
        .try_untracked(&REVIEW)
        .and_then(|r| r.session_for(&active_sid, live_base))
        .is_some_and(|sr| sr.deferred_pane_width.get().is_some());
    if s.kernel.slots.try_untracked(&REVIEW).is_some_and(|r| r.has_deferred_pane_width(live_base)) {
        changed |= flush_deferred_pane_widths(s);
    }
    if s.builtin_review_visible() {
        let known_w = s.known_builtin_review_diff_width();
        if known_w > 0.0 {
            if active_had_deferred {
                if let Some(sr) = s
                    .kernel
                    .slots
                    .try_untracked(&REVIEW)
                    .and_then(|r| r.session_for(&active_sid, s.live_review_base()))
                {
                    sr.seeded_pane_width.set(Some(known_w.to_bits()));
                }
            } else {
                changed |= seed_review_pane_width_impl(s, &active_sid, known_w);
            }
        }
    }
    changed
}

pub(crate) fn poll_system_impl(s: &mut App, tx: &mut Tx) -> bool {
    let mut changed = sync_settled_pane_widths(s, tx);
    let polled = poll(s, tx);
    changed |= polled;
    if polled {
        changed |= sync_settled_pane_widths(s, tx);
    }
    let needs_rehydrate = s.kernel.slots.try_untracked(&REVIEW).is_some_and(ReviewPane::needs_rehydrate_check);
    if needs_rehydrate {
        let stamp = rehydrate_check_stamp(s);
        let skip = s.kernel.slots.try_untracked(&REVIEW_REHYDRATE_STAMP).is_some_and(|c| c.0.get() == Some(stamp));
        if !skip {
            for sid in crate::plugin_host::native::diff::visible_diff_session_ids(s) {
                changed |= rehydrate_if_reclaimed(s, &sid, tx);
            }
            if s.builtin_review_visible()
                && let Some(sid) = s.active_session_id().map(str::to_owned)
            {
                changed |= rehydrate_if_reclaimed(s, &sid, tx);
            }
            let post = rehydrate_check_stamp(s);
            if let Some(c) = s.kernel.slots.try_untracked(&REVIEW_REHYDRATE_STAMP) {
                c.0.set(Some(post));
            }
        }
    } else if let Some(c) = s.kernel.slots.try_untracked(&REVIEW_REHYDRATE_STAMP) && c.0.get().is_some() {
        c.0.set(None);
    }
    changed
}
