//! Thin adapter [`DiffDocState`] over [`rune_kit::diff::DiffState`] with Review's expand mode,
//! shared `Arc<str>` attached full texts, non-blocking syntax highlighting, Find, and off-UI drop.

use std::collections::HashSet;
use std::ops::Deref;
use std::rc::Rc;
use std::sync::Arc;

use rune::{KeyEvent, Tx};
pub use rune_kit::diff::SharedFileDiffs;
#[cfg(target_arch = "wasm32")]
use rune_kit::diff::DiffRowMeta;
use rune_kit::diff::{
    DiffHighlightProvider, DiffMode, DiffRowKind, DiffState, FileDiff, LineRef, PreparedDiff, Side,
};

pub use super::highlight::ACTIVE_FULL_TEXT_BYTES;
use super::highlight::{DiffSyntax, DiffSyntaxData, MAX_DEFERRED_FULL_TEXT_BYTES, MAX_FULL_TEXT_BYTES, SharedLines, empty_shared_files};
pub use crate::prepared::PreparedDiffDoc;
use crate::{GAP_H, HEADER_H, KeyMatch, LINE_H, NOTE_H, RowHeights, drop_off_ui};

/// Review's "Show all lines" / "Hide non-diff lines" toggle.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExpandMode {
    #[default]
    Collapse,
    Expand,
}

/// A stripped diff and the versions of its sources in the same file order.
/// No full text or line index is retained by a cached snapshot.
#[derive(Clone)]
pub struct DiffSnapshot {
    files: SharedFileDiffs,
    fingerprints: Vec<(usize, u64, usize)>,
}

/// Short-lived during a file-list swap. Deferred sources stay unindexed until selected.
#[derive(Default)]
pub struct RetainedTexts {
    attached: Vec<(usize, Arc<str>)>,
    deferred: Vec<(usize, Arc<str>)>,
}

/// Open editors in the live document at the time a requested source arrives.
pub struct WideEditor {
    pub range: crate::LineRange,
    pub other_files: Vec<usize>,
}

impl DiffSnapshot {
    pub fn new(mut files: Vec<FileDiff>) -> Self {
        files.shrink_to_fit();
        Self { files: Rc::new(files), fingerprints: Vec::new() }
    }

    pub fn files(&self) -> &SharedFileDiffs { &self.files }
    pub fn fingerprint_bytes(&self) -> usize { self.fingerprints.capacity() * size_of::<(usize, u64, usize)>() }

    pub fn into_send_drop(self) -> impl Send + 'static {
        (crate::prepared::into_send_files(self.files), self.fingerprints)
    }
}

/// Diff document state for Review, narrow Changes, and plugin diff views, backed by
/// [`rune_kit::diff::DiffState`].
pub struct DiffDocState {
    pub state: DiffState,
    pub(crate) expand_mode: ExpandMode,
    pub(crate) hide_file_headers: bool,
    pub(crate) can_reload_working_tree: bool,
    pub(crate) syntax: Rc<DiffSyntax>,
    pub(crate) heights: RowHeights,
    pub find: super::find::DiffFind,
    pub(crate) overview: super::overview::DiffOverview,
}

impl Deref for DiffDocState { type Target = DiffState; fn deref(&self) -> &DiffState { &self.state } }
impl Default for DiffDocState { fn default() -> Self { Self::new(Vec::new()) } }

impl std::fmt::Debug for DiffDocState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DiffDocState").field("files", &self.state.files().len()).field("rows", &self.state.row_count()).field("mode", &self.state.mode()).finish()
    }
}

impl DiffDocState {
    pub(crate) fn from_parts(mut state: DiffState, expand_mode: ExpandMode, hide_file_headers: bool, data: DiffSyntaxData, find_query: Option<String>) -> Self {
        if expand_mode == ExpandMode::Expand { state.set_gaps_expanded(true); }
        let syntax = DiffSyntax::from_data(state.shared_files(), data);
        state.set_highlight_provider(Rc::clone(&syntax) as Rc<dyn DiffHighlightProvider>);
        let mut doc = Self { state, expand_mode, hide_file_headers, can_reload_working_tree: false, syntax, heights: RowHeights::default(), find: Default::default(), overview: Default::default() };
        if let Some(q) = find_query { doc.seed_find(q); doc.refind(); }
        doc
    }

    pub fn new(files: Vec<FileDiff>) -> Self {
        let mut doc = Self::from_parts(DiffState::new(Vec::new()), ExpandMode::Collapse, false, DiffSyntaxData::empty(), None);
        doc.state.set_wrap(true);
        if !files.is_empty() { doc.set_files(files); }
        doc
    }

    pub fn inline(file: FileDiff) -> Self { let mut doc = Self::new(vec![file]); doc.hide_file_headers = true; doc }

    /// Share a retained source with a single-file viewer without changing the active preview.
    /// Inactive files can have deferred text but no indexed lines in the main diff yet.
    pub fn source_text(&self, file: usize) -> Option<Arc<str>> {
        self.state.attached_text(file).cloned().or_else(|| self.syntax.0.borrow().1.source_text(file).cloned())
    }

    /// Check the displayed version before a late read can replace its fingerprint.
    /// Partial patches without a full source still support working-tree expansion.
    pub fn matches_file_source(&self, path: &str, text: &str) -> bool {
        let Some(file) = self.file_index(path) else { return false };
        self.syntax.0.borrow().1.fingerprint(file).is_none_or(|version| {
            version.1 == text.len() && version == super::highlight::source_fingerprint(text)
        })
    }

    /// A full refresh can arrive before the read started by a fold button. Let
    /// Rune apply the pending reveal on the live document before comparing it.
    pub fn hydrate_pending_gaps(&mut self, incoming: &PreparedDiffDoc, draft: Option<(&str, &WideEditor)>) -> bool {
        let only = self.state.only();
        let active = only.or(Some(self.state.visible_file()));
        let mut changed = false;
        for file in only.map_or(0..self.files().len(), |f| f..f + 1) {
            if self.state.can_expand(file) { continue; }
            let Some(text) = incoming.source_text(file) else { continue };
            let Some(version) = incoming.syntax.fingerprint(file) else { continue };
            let current = &self.files()[file];
            if !(0..=current.hunks.len()).any(|g| self.state.gap_pending(file, g))
                || self.syntax.0.borrow().1.fingerprint(file) != Some(version)
                || incoming.files().get(file) != Some(current)
            {
                continue;
            }
            changed |= self.attach_shared_text(file, Arc::clone(text), active);
        }
        // The request may have indexed a different file before the user switched.
        // Keep that source unindexed when the deferred cache has room.
        if let Some(visible) = only.filter(|&f| self.state.attached_text(f).is_some()) {
            let budget = Self::full_text_budget(self.can_reload_working_tree, true);
            for (&file, src) in incoming.syntax.attached.iter() {
                if Some(file) == only { continue; }
                let Some(version) = incoming.syntax.fingerprint(file) else { continue };
                let Some(current) = self.files().get(file) else { continue };
                if incoming.files().get(file) != Some(current) { continue; }
                let len = src.text.len();
                {
                    let data = &mut self.syntax.0.borrow_mut().1;
                    if data.source_text(file).is_some() || data.fingerprint(file) != Some(version) { continue; }
                    if data.attached_bytes().saturating_add(len) <= budget
                        && (!self.can_reload_working_tree || data.deferred_bytes().saturating_add(len) <= MAX_DEFERRED_FULL_TEXT_BYTES)
                    {
                        data.deferred.insert(file, Arc::clone(&src.text), len);
                        continue;
                    }
                }
                let Some((path, editor)) = draft else { continue };
                if current.path() != path || !self.needs_comment_context(file, editor.range) { continue; }
                let evicted = self.syntax.0.borrow_mut().1.attach_draft(file, src, visible, &editor.other_files, budget);
                let Some((lines, deferred)) = evicted else { continue };
                self.finish_attachment(file, Arc::clone(&src.text), lines, deferred);
                changed = true;
            }
        }
        if changed && self.find_open() { self.refind(); }
        changed
    }

    /// An append keeps all existing files. For a replacement, matching hunks alone
    /// cannot prove that the folded lines came from the same source.
    fn retained_index(&self, file: usize, text: &str, replacement: Option<&DiffSnapshot>) -> Option<usize> {
        let Some(next) = replacement else { return Some(file) };
        let old = self.files().get(file)?;
        let index = if next.files.get(file) == Some(old) { file } else { next.files.iter().position(|f| f == old)? };
        let pos = next.fingerprints.binary_search_by_key(&index, |&(i, _, _)| i).ok()?;
        let (_, hash, len) = next.fingerprints[pos];
        if len != text.len() { return None; }
        let current = self.syntax.0.borrow().1.fingerprint(file)
            .unwrap_or_else(|| super::highlight::source_fingerprint(text));
        (current == (hash, len)).then_some(index)
    }

    pub fn retained_source(&self, file: usize, replacement: Option<&DiffSnapshot>) -> Option<Arc<str>> {
        let text = self.state.attached_text(file)?;
        self.retained_index(file, text, replacement)?;
        Some(Arc::clone(text))
    }

    pub fn retained_texts(&self, replacement: Option<&DiffSnapshot>) -> RetainedTexts {
        let mut kept = RetainedTexts::default();
        if self.full_text_bytes() == 0 { return kept; }
        for file in 0..self.files().len() {
            let Some(text) = self.source_text(file) else { continue };
            let Some(index) = self.retained_index(file, &text, replacement) else { continue };
            if self.state.attached_text(file).is_some() {
                kept.attached.push((index, text));
            } else {
                kept.deferred.push((index, text));
            }
        }
        kept
    }

    /// The worker records the version even for sources too large to keep in memory.
    pub fn preview_fingerprint(&self, file: usize, range: crate::LineRange) -> Option<u64> {
        let source = self.syntax.0.borrow().1.fingerprint(file)?;
        super::highlight::preview_fingerprint(self.files().get(file)?, source, range)
    }

    pub fn inline_with_source(file: FileDiff, source: Option<Arc<str>>) -> Self {
        let mut doc = Self::inline(file);
        if doc.state.attached_text(0).is_none() && let Some(text) = source {
            doc.attach_shared_text(0, text, Some(0));
        }
        doc
    }

    pub fn inline_prepared(file: FileDiff) -> PreparedDiffDoc { Self::prepared_inner(vec![file], DiffMode::Unified, ExpandMode::Collapse, None, None, true, MAX_FULL_TEXT_BYTES) }
    pub fn prepared(files: Vec<FileDiff>, mode: DiffMode, expand_mode: ExpandMode, active_path: Option<&str>, find_query: Option<String>) -> PreparedDiffDoc { Self::prepared_inner(files, mode, expand_mode, active_path, find_query, false, MAX_FULL_TEXT_BYTES) }
    pub fn prepared_with_deferred_cap(files: Vec<FileDiff>, mode: DiffMode, expand_mode: ExpandMode, active_path: Option<&str>, find_query: Option<String>, deferred_cap: usize) -> PreparedDiffDoc { Self::prepared_inner(files, mode, expand_mode, active_path, find_query, false, deferred_cap) }

    fn prepared_inner(mut files: Vec<FileDiff>, mode: DiffMode, expand_mode: ExpandMode, active_path: Option<&str>, find_query: Option<String>, hide_file_headers: bool, deferred_cap: usize) -> PreparedDiffDoc {
        files.shrink_to_fit();
        let only = active_path.and_then(|p| files.iter().position(|f| f.path() == p || f.old_path.as_deref() == Some(p)));
        let mut syntax = DiffSyntaxData::empty();
        syntax.extract_sources(&files, only, deferred_cap);
        #[cfg(not(target_arch = "wasm32"))]
        let mut prepared = PreparedDiff::with_options(files, mode, true, only)
            .with_attached_texts(syntax.attached.iter().map(|(f, s)| (*f, Arc::clone(&s.text))));
        #[cfg(target_arch = "wasm32")]
        let mut prepared = PreparedDiff::with_options(files, mode, true, only)
            .with_attached_texts(super::split_bridge::data_attached_texts(&syntax));
        prepared.strip_sources();
        syntax.prewarm(prepared.files(), only);
        PreparedDiffDoc { prepared, expand_mode, hide_file_headers, syntax, find_query }
    }

    /// Moves all heavy owned allocations (`DiffState`, `FileDiff`s, shared `Arc<str>`s, syntax chunks,
    /// Find slab) into a `Send + 'static` payload for off-UI disposal without cloning shared files.
    pub fn into_send_drop(mut self) -> impl Send + 'static {
        self.state.clear_highlight_provider();
        let syntax = self.syntax.take_data();
        (self.state.into_send_drop(), syntax, self.find)
    }

    pub fn expand_mode(&self) -> ExpandMode { self.expand_mode }
    pub fn full_text_bytes(&self) -> usize { self.syntax.attached_bytes() }
    pub fn has_pending_highlights(&self) -> bool { self.syntax.has_pending() }
    pub fn side_line(&self, f: usize, side: Side, n: u32) -> Option<&str> { self.state.line_text(f, LineRef::new(side, n)) }

    /// A reverse drag across sides can put the box beyond the shorter file.
    /// Fall back to the actual start only when the full text rules out a folded line.
    pub fn comment_anchor(&self, file: usize, range: crate::LineRange) -> LineRef {
        let sel = range.diff_selection(file);
        let anchor = range.anchor();
        if anchor != sel.start && anchor != sel.end && self.can_expand(file)
            && self.state.line_text(file, anchor).is_none()
            && self.state.line_text(file, sel.start).is_some() && self.state.line_text(file, sel.end).is_some()
        {
            return sel.start;
        }
        anchor
    }

    pub fn has_comment_lines(&self, file: usize, range: crate::LineRange) -> bool {
        let sel = range.diff_selection(file);
        let anchor = self.comment_anchor(file, range);
        let has = |at| self.state.line_text(file, at).is_some();
        has(anchor) && (sel.start == anchor || has(sel.start)) && (sel.end == anchor || has(sel.end))
    }

    /// The excerpt can reach into a gap even when both selected rows are visible.
    pub fn needs_comment_context(&self, file: usize, range: crate::LineRange) -> bool {
        !self.can_expand(file) && (!self.has_comment_lines(file, range)
            || range.preview_lines().any(|at| self.state.line_text(file, at).is_none()))
    }

    #[cfg(target_arch = "wasm32")]
    #[inline]
    pub fn row_meta(&self, index: usize) -> Option<DiffRowMeta> { crate::core_ops::diff::row_meta(&self.state, index) }

    #[cfg(target_arch = "wasm32")]
    #[inline]
    pub fn row_of_line(&self, file: usize, side: Side, line: u32) -> Option<usize> { crate::core_ops::diff::row_of_line(&self.state, file, side, line) }

    #[cfg(target_arch = "wasm32")]
    #[inline]
    pub fn visible_rows(&self) -> std::ops::Range<usize> { crate::core_ops::diff::visible_rows(&self.state) }

    pub fn can_reload_working_tree(&self) -> bool { self.can_reload_working_tree }

    /// Enables or disables stripping inactive full-file source texts on single-file preview
    /// switches. Only live working-tree reviews (`ChangeMode::Git` backed by a live server)
    /// may set this to `true`; historical Turn/Branch snapshots and offline/fixture diffs must
    /// keep it `false` so unrecoverable source texts are never dropped.
    pub fn set_can_reload_working_tree(&mut self, reloadable: bool) {
        self.can_reload_working_tree = reloadable;
    }

    fn full_text_budget(reloadable: bool, single_file: bool) -> usize {
        if reloadable && single_file {
            ACTIVE_FULL_TEXT_BYTES
        } else {
            MAX_FULL_TEXT_BYTES
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub(super) fn active_full_text_budget(&self) -> usize {
        Self::full_text_budget(self.can_reload_working_tree, self.state.only().is_some())
    }

    /// Trims inactive caches while viewing a single file (`only() == Some(active)`):
    /// - When [`Self::can_reload_working_tree`] is `true` (live working-tree review), evicts
    ///   non-active attached/deferred full-file texts above `max_bytes`, detaches them from
    ///   `DiffState`, drops non-active highlight chunks, and cancels evicted syntax sessions.
    /// - When `false` (historical Turn/Branch or offline/fixture diffs), never drops unrecoverable
    ///   source text: demotes non-active attached texts back to raw deferred `Arc<str>`s to free
    ///   derived line-start tables, highlight chunks, and syntax sessions.
    pub fn trim_inactive_full_texts(&mut self, max_bytes: usize) -> bool {
        #[cfg(target_arch = "wasm32")]
        {
            return super::split_bridge::trim_inactive_full_texts(self, max_bytes);
        }
        #[cfg(not(target_arch = "wasm32"))]
        self.trim_inactive_full_texts_impl(max_bytes)
    }

    pub(super) fn trim_inactive_full_texts_impl(&mut self, max_bytes: usize) -> bool {
        let Some(active) = state_ops::only(&self.state) else {
            return false;
        };
        let (detached, evicted_def, evicted_chunks) =
            self.syntax.trim_inactive(active, max_bytes, self.can_reload_working_tree);
        let dropped_arcs: Vec<_> = detached
            .iter()
            .map(|(ev, _)| *ev)
            .filter(|&ev| ev != active)
            .filter_map(|ev| state_ops::detach_file_text(&mut self.state, ev))
            .collect();
        let trimmed = !detached.is_empty()
            || !evicted_def.is_empty()
            || !evicted_chunks.is_empty()
            || !dropped_arcs.is_empty();
        if trimmed {
            drop_off_ui((detached, evicted_def, evicted_chunks, dropped_arcs));
        }
        trimmed
    }

    pub fn show_only(&mut self, file: Option<usize>) {
        #[cfg(target_arch = "wasm32")]
        {
            super::split_bridge::show_only(self, file);
            return;
        }
        #[cfg(not(target_arch = "wasm32"))]
        self.show_only_impl(file);
    }

    pub(super) fn show_only_impl(&mut self, file: Option<usize>) {
        let prev = state_ops::only(&self.state);
        state_ops::show_only(&mut self.state, file);
        let mut attached = false;
        match state_ops::only(&self.state) {
            Some(f) => {
                if !self.can_reload_working_tree {
                    // Demote non-active line tables before indexing `f` so historical/offline
                    // switches never evict unrecoverable `deferred` texts under `MAX_FULL_TEXT_BYTES`.
                    self.trim_inactive_full_texts_impl(MAX_FULL_TEXT_BYTES);
                }
                if !self.syntax.touch_attached(f) {
                    let lazy_text = self
                        .syntax
                        .take_deferred(f)
                        .or_else(|| state_ops::files(&self.state).get(f).and_then(|fd| fd.text(Side::New)).map(Arc::<str>::from));
                    if let Some(shared) = lazy_text {
                        attached = self.attach_shared_text_impl(f, shared, Some(f));
                    }
                }
                if self.can_reload_working_tree {
                    self.trim_inactive_full_texts_impl(ACTIVE_FULL_TEXT_BYTES);
                }
            }
            None => {
                for (f, shared) in self.syntax.take_all_deferred() {
                    if !self.syntax.touch_attached(f) {
                        attached |= self.attach_shared_text_impl(f, shared, None);
                    }
                }
                let file_count = state_ops::files(&self.state).len();
                for f in 0..file_count {
                    if !self.syntax.touch_attached(f) {
                        let lazy_text = state_ops::files(&self.state).get(f).and_then(|fd| fd.text(Side::New)).map(Arc::<str>::from);
                        if let Some(shared) = lazy_text {
                            attached |= self.attach_shared_text_impl(f, shared, None);
                        }
                    }
                }
            }
        }
        if !self.find_open() { self.find.clear_slab(); } else if state_ops::only(&self.state) != prev || attached { self.refind_impl(); }
    }

    pub fn set_wrap(&mut self, wrap: bool) { if self.state.wrap() != wrap { self.heights.clear(); self.state.set_wrap(wrap); } }

    pub fn set_mode(&mut self, mode: DiffMode) {
        if self.state.mode() != mode {
            self.heights.clear();
            self.state.set_mode(mode);
            if self.find_open() { self.refind(); }
        }
    }

    pub fn set_expand_mode(&mut self, mode: ExpandMode) {
        if self.expand_mode != mode {
            self.expand_mode = mode;
            self.state.set_gaps_expanded(mode == ExpandMode::Expand);
            if self.find_open() { self.refind(); }
        }
    }

    fn detach_for_swap(&mut self) {
        self.state.clear_highlight_provider();
        self.syntax.clear_files();
        self.heights.clear();
        #[cfg(not(target_arch = "wasm32"))]
        self.overview.clear();
        #[cfg(target_arch = "wasm32")]
        super::split_bridge::overview_clear(&mut self.overview);
        if !self.find_open() { self.find.clear_slab(); }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let (s, (src, def)) = (self.state.clear_attached_texts(), self.syntax.clear_attached());
            if !s.is_empty() || !src.is_empty() || !def.is_empty() { drop_off_ui((s, src, def)); }
        }
        #[cfg(target_arch = "wasm32")]
        {
            let s = self.state.clear_attached_texts();
            if !s.is_empty() { drop_off_ui(s); }
            super::split_bridge::syntax_clear_attached(&self.syntax);
        }
        self.syntax.reset(16);
    }

    pub fn take_files(&mut self) -> Vec<FileDiff> {
        self.detach_for_swap();
        let files = self.state.take_files();
        self.state.set_highlight_provider(Rc::clone(&self.syntax) as Rc<dyn DiffHighlightProvider>);
        files
    }

    pub fn snapshot_bytes(&self) -> usize {
        files_bytes(self.files()).saturating_add(size_of_val(self.syntax.0.borrow().1.source_fingerprints.as_slice()))
    }

    pub fn snapshot(&self) -> DiffSnapshot {
        DiffSnapshot { files: self.shared_files(), fingerprints: self.syntax.0.borrow().1.source_fingerprints.clone() }
    }

    /// Appending folder entries preserves every existing file index. A replacement
    /// list must get its own fingerprints, even when the paths haven't changed.
    pub fn take_with_appended(&mut self, added: Vec<FileDiff>) -> DiffSnapshot {
        let fingerprints = std::mem::take(&mut self.syntax.0.borrow_mut().1.source_fingerprints);
        let mut files = self.take_files();
        files.extend(added);
        files.shrink_to_fit();
        DiffSnapshot { files: Rc::new(files), fingerprints }
    }

    pub fn restore_snapshot(&mut self, snapshot: DiffSnapshot, mut kept: RetainedTexts, can_reload: bool, active_path: Option<&str>) {
        self.set_shared_files(snapshot.files);
        self.set_can_reload_working_tree(can_reload);
        self.syntax.0.borrow_mut().1.source_fingerprints = snapshot.fingerprints;
        // Replacing Rune's file list resets the visible index before the tree selection lands.
        let active = active_path.and_then(|path| self.file_index(path)).unwrap_or_else(|| self.state.visible_file());
        for (file, text) in kept.attached {
            if !self.attach_shared_text(file, Arc::clone(&text), Some(active)) {
                kept.deferred.push((file, text));
            }
        }
        if self.find_open() { self.refind(); }
        let cap = if can_reload { MAX_DEFERRED_FULL_TEXT_BYTES } else { MAX_FULL_TEXT_BYTES };
        let mut remaining = cap.min(MAX_FULL_TEXT_BYTES.saturating_sub(self.full_text_bytes()));
        let data = &mut self.syntax.0.borrow_mut().1;
        for (file, text) in kept.deferred {
            let len = text.len();
            if len > remaining { continue; }
            remaining -= len;
            #[cfg(not(target_arch = "wasm32"))]
            data.deferred.insert(file, text, len);
            #[cfg(target_arch = "wasm32")]
            data.pending_deferred.push((file, text));
        }
    }

    pub fn set_files(&mut self, mut files: Vec<FileDiff>) {
        files.shrink_to_fit();
        let mut extracted = DiffSyntaxData::empty();
        extracted.extract_sources(&files, None, MAX_FULL_TEXT_BYTES);
        files.iter_mut().for_each(FileDiff::strip_sources);
        self.set_shared_files(if files.is_empty() { empty_shared_files() } else { Rc::new(files) });
        #[cfg(not(target_arch = "wasm32"))]
        if !extracted.attached.is_empty() {
            self.state.attach_file_texts(extracted.attached.iter().map(|(f, s)| (*f, Arc::clone(&s.text))));
            let old = self.syntax.set_attached(extracted.attached);
            if !old.is_empty() { drop_off_ui(old); }
            if self.expand_mode == ExpandMode::Expand { self.state.set_gaps_expanded(true); }
            if self.find_open() { self.refind(); }
        }
        #[cfg(target_arch = "wasm32")]
        {
            let texts = super::split_bridge::data_attached_texts(&extracted);
            if !texts.is_empty() {
                self.state.attach_file_texts(texts);
                super::split_bridge::syntax_adopt_attached(&self.syntax, extracted);
                if self.expand_mode == ExpandMode::Expand { self.state.set_gaps_expanded(true); }
                if self.find_open() { self.refind(); }
            }
        }
    }

    pub fn set_shared_files(&mut self, files: SharedFileDiffs) {
        self.detach_for_swap();
        self.state.set_shared_files(files);
        if self.expand_mode == ExpandMode::Expand { self.state.set_gaps_expanded(true); }
        self.syntax.set_files(self.state.shared_files());
        self.state.set_highlight_provider(Rc::clone(&self.syntax) as Rc<dyn DiffHighlightProvider>);
        if self.find_open() { self.refind(); }
    }

    fn attach_shared_text(&mut self, f: usize, shared: Arc<str>, active: Option<usize>) -> bool {
        #[cfg(target_arch = "wasm32")]
        {
            return super::split_bridge::attach_shared_text(self, f, shared, active);
        }
        #[cfg(not(target_arch = "wasm32"))]
        self.attach_shared_text_impl(f, shared, active)
    }

    pub(super) fn attach_shared_text_impl(&mut self, f: usize, shared: Arc<str>, active: Option<usize>) -> bool {
        let budget = Self::full_text_budget(self.can_reload_working_tree, state_ops::only(&self.state).is_some());
        let Some((evicted, evicted_def)) = self.syntax.attach(f, Arc::clone(&shared), active, budget) else {
            return false;
        };
        self.finish_attachment(f, shared, evicted, evicted_def);
        true
    }

    fn finish_attachment(&mut self, f: usize, shared: Arc<str>, evicted: Vec<(usize, SharedLines)>, evicted_def: Vec<Arc<str>>) {
        let evicted_ids: Vec<usize> = evicted.iter().map(|(ev, _)| *ev).collect();
        let dropped_arcs: Vec<_> = evicted_ids.iter().filter(|&&ev| ev != f).filter_map(|&ev| state_ops::detach_file_text(&mut self.state, ev)).collect();
        state_ops::attach_file_text(&mut self.state, f, shared);
        if !evicted.is_empty() || !evicted_def.is_empty() || !dropped_arcs.is_empty() {
            drop_off_ui((evicted, evicted_def, dropped_arcs));
        }
        self.syntax.invalidate_for_files(f, &evicted_ids);
        if self.expand_mode == ExpandMode::Expand { state_ops::set_gaps_expanded(&mut self.state, true); }
    }

    pub fn attach_file_text(&mut self, path: &str, text: &str) -> bool {
        self.attach_file_source(path, Arc::from(text))
    }

    /// Keep the main preview and open inline viewer on the same source allocation.
    pub fn attach_file_source(&mut self, path: &str, shared: Arc<str>) -> bool {
        let Some(f) = self.file_index(path) else { return false };
        let active = self.state.only().or(Some(self.state.visible_file()));
        if !self.attach_shared_text(f, shared, active) {
            self.text_failed(path);
            return false;
        }
        if self.find_open() { self.refind(); }
        true
    }

    pub fn text_failed(&mut self, path: &str) {
        if let Some(f) = self.file_index(path) { self.state.fail_file_text(f); }
    }

    pub fn clear_full_texts(&mut self) -> bool {
        if self.syntax.attached_bytes() == 0 { return false; }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let (s, (src, def)) = (self.state.clear_attached_texts(), self.syntax.clear_attached());
            if !s.is_empty() || !src.is_empty() || !def.is_empty() { drop_off_ui((s, src, def)); }
        }
        #[cfg(target_arch = "wasm32")]
        {
            let s = self.state.clear_attached_texts();
            if !s.is_empty() { drop_off_ui(s); }
            super::split_bridge::syntax_clear_attached(&self.syntax);
        }
        self.heights.clear();
        self.syntax.reset(16);
        if self.find_open() { self.refind(); } else { self.find.clear_slab(); }
        true
    }

    pub fn poll_highlights(&mut self) -> bool {
        #[cfg(target_arch = "wasm32")]
        {
            return super::split_bridge::poll_highlights(self);
        }
        #[cfg(not(target_arch = "wasm32"))]
        self.poll_highlights_impl()
    }

    pub(super) fn poll_highlights_impl(&mut self) -> bool {
        if !self.syntax.has_pending_impl() {
            return false;
        }
        let (vis, only, total) = (state_ops::visible_rows(&self.state), state_ops::only(&self.state), state_ops::row_count(&self.state));
        let vis_empty = vis.is_empty();
        let range = if vis_empty { 0..total.min(96) } else { vis.start.min(total)..vis.end.min(total) };
        let mut visible: Option<VisibleChunks> = None;
        let changed = self.syntax.poll(|f, c| {
            if only == Some(f as usize) && vis_empty {
                return true;
            }
            visible
                .get_or_insert_with(|| VisibleChunks::collect(&self.state, range.clone()))
                .contains_near(f, c)
        });
        if changed { state_ops::invalidate_highlights(&mut self.state); }
        changed
    }

    pub fn handle_key(&mut self, ev: &KeyEvent, tx: &mut Tx, keys: &dyn KeyMatch) -> bool {
        if self.find_key(ev, tx, keys) { return true; }
        if keys.is_copy_selection(ev, tx) {
            return self.state.selected_text().is_some_and(|t| { tx.copy(t); true });
        }
        self.state.key(ev, tx).then(|| tx.instant()).is_some()
    }

    pub fn rows_height(&self) -> f32 {
        (0..self.state.row_count()).map(|i| match self.state.row_meta(i).map(|m| m.kind) {
            Some(DiffRowKind::FileHeader) if self.hide_file_headers => 0.0,
            Some(DiffRowKind::FileHeader) => HEADER_H,
            Some(DiffRowKind::FileNote) => NOTE_H,
            Some(DiffRowKind::Gap(_)) => GAP_H,
            _ => LINE_H,
        }).sum()
    }

    // The main preview and inline viewers share source text. Each keeps its own line indexes.
    fn source_bytes_dedup(&self, seen: &mut HashSet<usize>) -> usize {
        let data = &self.syntax.0.borrow().1;
        let texts = data.attached.iter().map(|(_, lines)| &lines.text)
            .chain(data.deferred.iter().map(|(_, text)| text));
        #[cfg(target_arch = "wasm32")]
        let texts = texts.chain(data.pending_texts.iter().chain(&data.pending_deferred).map(|(_, text)| text));
        let mut sources = data.attached_bytes();
        for text in texts {
            if !seen.insert(Arc::as_ptr(text).addr()) {
                sources = sources.saturating_sub(text.len());
            }
        }
        sources
    }

    pub fn estimated_bytes_dedup(&self, seen: &mut HashSet<usize>) -> usize {
        let files = if !self.files().is_empty() && seen.insert(self.files_ptr()) { files_bytes(self.files()) } else { 0 };
        files
            .saturating_add(self.source_bytes_dedup(seen))
            .saturating_add(self.syntax.chunks_bytes())
            .saturating_add(self.syntax.source_fingerprints_bytes())
            .saturating_add(self.state.row_count() * 48)
            .saturating_add(self.heights.estimated_bytes())
            .saturating_add(self.find.estimated_bytes())
            .saturating_add({
                #[cfg(not(target_arch = "wasm32"))]
                { self.overview.estimated_bytes() }
                #[cfg(target_arch = "wasm32")]
                { super::split_bridge::overview_estimated_bytes(&self.overview) }
            })
    }
}

/// Compact sorted, deduplicated `(file, chunk)` pairs present in `visible_rows`, collected in one
/// pass so `DiffSyntax::poll`'s `near(f, c)` check runs in `O(log visible_chunks)` with exact `±1`
/// chunk semantics (even across folded gaps between distant hunks).
struct VisibleChunks(Vec<(u32, u32)>);

impl VisibleChunks {
    fn collect(state: &DiffState, range: std::ops::Range<usize>) -> Self {
        let mut chunks = Vec::new();
        for r in range {
            let Some(m) = state_ops::row_meta(state, r) else { continue };
            let file = m.file as u32;
            for ln in [m.old_line, m.new_line].into_iter().flatten() {
                let entry = (file, ln.saturating_sub(1) / crate::CHUNK_LINES);
                if chunks.last() != Some(&entry) {
                    chunks.push(entry);
                }
            }
        }
        chunks.sort_unstable();
        chunks.dedup();
        Self(chunks)
    }

    fn contains_near(&self, file: u32, chunk: u32) -> bool {
        let lo = chunk.saturating_sub(1);
        let hi = chunk.saturating_add(1);
        let idx = self.0.partition_point(|&entry| entry < (file, lo));
        self.0
            .get(idx)
            .is_some_and(|&(f, c)| f == file && c <= hi)
    }
}

/// Approximate heap bytes retained by a slice of [`FileDiff`]s.
pub fn files_bytes(files: &[FileDiff]) -> usize {
    files.iter().fold(size_of_val(files), |acc, f| {
        let h = f.hunks.iter().fold(0usize, |a, hk| {
            let base = a.saturating_add(size_of_val(hk)).saturating_add(hk.section.capacity());
            hk.lines.iter().fold(base, |b, l| b.saturating_add(size_of_val(l)).saturating_add(l.text.capacity()))
        });
        acc.saturating_add(h).saturating_add(f.old_path.as_ref().map_or(0, String::capacity)).saturating_add(f.new_path.as_ref().map_or(0, String::capacity)).saturating_add(f.source_bytes())
    })
}

/// `DiffState` queries and mutations invoked from `workspace_diff`-resident code paths: direct
/// calls on native builds, routed through [`crate::core_ops::diff`] on `wasm32` so `DiffState`
/// stays owned by `workspace_code`.
#[cfg(target_arch = "wasm32")]
pub(super) mod state_ops {
    pub(in super::super) use crate::core_ops::diff::{
        attach_file_text, can_expand, collapsed, detach_file_text, files, hidden,
        invalidate_highlights, is_file_monotonic, keys_rev, line_highlights, line_text, mode, only,
        request_expand, request_expand_around, rev, row_count, row_meta, row_of_line,
        scroll_to_file, scroll_to_line, selection, set_collapsed, set_gaps_expanded,
        set_selection, show_only, single_column, sticky_file, visible_rows, wrap,
    };
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) mod state_ops {
    use std::ops::Range;
    use std::sync::Arc;
    use rune::Tx;
    use rune_kit::diff::{
        DiffMode, DiffRowMeta, DiffState, Expand, FileDiff, LineRange, LineRef, ProvidedHighlights, Side,
    };

    #[inline] pub(in super::super) fn files(s: &DiffState) -> &[FileDiff] { s.files() }
    #[inline] pub(in super::super) fn rev(s: &DiffState) -> u64 { s.rev() }
    #[inline] pub(in super::super) fn keys_rev(s: &DiffState) -> u64 { s.keys_rev() }
    #[inline] pub(in super::super) fn row_count(s: &DiffState) -> usize { s.row_count() }
    #[inline] pub(in super::super) fn visible_rows(s: &DiffState) -> Range<usize> { s.visible_rows() }
    #[inline] pub(in super::super) fn sticky_file(s: &DiffState) -> Option<usize> { s.sticky_file() }
    #[inline] pub(in super::super) fn only(s: &DiffState) -> Option<usize> { s.only() }
    #[inline] pub(in super::super) fn mode(s: &DiffState) -> DiffMode { s.mode() }
    #[inline] pub(in super::super) fn wrap(s: &DiffState) -> bool { s.wrap() }
    #[inline] pub(in super::super) fn collapsed(s: &DiffState, f: usize) -> bool { s.collapsed(f) }
    #[inline] pub(in super::super) fn can_expand(s: &DiffState, f: usize) -> bool { s.can_expand(f) }
    #[inline] pub(in super::super) fn hidden(s: &DiffState, f: usize, g: usize) -> Option<u32> { s.hidden(f, g) }
    #[inline] pub(in super::super) fn single_column(s: &DiffState, f: usize) -> Option<Side> { s.single_column(f) }
    #[inline] pub(in super::super) fn row_meta(s: &DiffState, i: usize) -> Option<DiffRowMeta> { s.row_meta(i) }
    #[inline] pub(in super::super) fn row_of_line(s: &DiffState, f: usize, side: Side, line: u32) -> Option<usize> { s.row_of_line(f, side, line) }
    #[inline] pub(in super::super) fn is_file_monotonic(s: &DiffState, f: usize) -> bool { s.is_file_monotonic(f) }
    #[inline] pub(in super::super) fn line_text(s: &DiffState, f: usize, at: LineRef) -> Option<&str> { s.line_text(f, at) }
    #[inline] pub(in super::super) fn line_highlights(s: &DiffState, f: usize, at: LineRef, text: &str) -> ProvidedHighlights { s.line_highlights(f, at, text) }
    #[inline] pub(in super::super) fn selection(s: &DiffState) -> Option<LineRange> { s.selection() }
    #[inline] pub(in super::super) fn show_only(s: &mut DiffState, f: Option<usize>) { s.show_only(f); }
    #[inline] pub(in super::super) fn set_collapsed(s: &mut DiffState, f: usize, c: bool) { s.set_collapsed(f, c); }
    #[inline] pub(in super::super) fn set_gaps_expanded(s: &mut DiffState, e: bool) { s.set_gaps_expanded(e); }
    #[inline] pub(in super::super) fn set_selection(s: &mut DiffState, sel: Option<LineRange>) { s.set_selection(sel); }
    #[inline] pub(in super::super) fn invalidate_highlights(s: &mut DiffState) { s.invalidate_highlights(); }
    #[inline] pub(in super::super) fn scroll_to_file(s: &mut DiffState, f: usize, tx: &mut Tx) { s.scroll_to_file(f, tx); }
    #[inline] pub(in super::super) fn scroll_to_line(s: &mut DiffState, f: usize, at: LineRef, tx: &mut Tx) { s.scroll_to_line(f, at, tx); }
    #[inline] pub(in super::super) fn request_expand(s: &mut DiffState, f: usize, g: usize, how: Expand) -> bool { s.request_expand(f, g, how) }
    #[inline] pub(in super::super) fn request_expand_around(s: &mut DiffState, f: usize, g: usize) -> bool { s.request_expand_around(f, g) }
    #[inline] pub(in super::super) fn attach_file_text(s: &mut DiffState, f: usize, text: Arc<str>) -> bool { s.attach_file_text(f, text) }
    #[inline] pub(in super::super) fn detach_file_text(s: &mut DiffState, f: usize) -> Option<Arc<str>> { s.detach_file_text(f) }
}
