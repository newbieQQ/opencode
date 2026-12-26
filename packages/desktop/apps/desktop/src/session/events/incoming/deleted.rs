//! Linear-time session deletion helpers: deduplicates server-reported deleted IDs, collects
//! descendant sessions in BFS order without per-node allocations, and maintains `session_states`
//! parent-count snapshots across `missing_on_server` updates.

use std::collections::{HashMap, HashSet, VecDeque};

use opencode_kit::{client::Incoming, servers::ServerKey};
use rune::Tracked;

use crate::{App, Route};

const INDEX_THRESHOLD: usize = 8;

const TOMBSTONE_MAX_ENTRIES: usize = 1024;
const TOMBSTONE_MAX_BYTES: usize = 64 * 1024;
const TOMBSTONE_REST_MAX_ENTRIES: usize = 256;
const TOMBSTONE_REST_MAX_BYTES: usize = 16 * 1024;

/// Queued only on a deletion. Every window forgets its own replies, but only the
/// window holding the matching start can move its unsent prompts back to the draft.
pub(crate) struct DeletedWork {
    pub requests: Box<[String]>,
    starts: std::cell::RefCell<Vec<crate::send_failed::Sent>>,
}

impl DeletedWork {
    pub(crate) fn take_start(&self, session: &str, held: &str) -> Vec<crate::send_failed::Sent> {
        let mut rows = self.starts.borrow_mut();
        if !rows.iter().any(|s| s.session == session && s.id == held) { return Vec::new(); }
        rows.extract_if(.., |s| s.session == session).collect()
    }

    #[cfg(feature = "perf-monitor")]
    pub(crate) fn heap_bytes(&self, seen: &mut HashSet<usize>) -> usize {
        let rows = self.starts.borrow();
        size_of::<Self>()
            .saturating_add(std::mem::size_of_val(&*self.requests))
            .saturating_add(self.requests.iter().map(String::capacity).sum::<usize>())
            .saturating_add(rows.capacity().saturating_mul(size_of::<crate::send_failed::Sent>()))
            .saturating_add(crate::send_failed::Sent::heap_bytes(&rows, seen))
    }
}

/// Sessions deleted on one server (`session.deleted`) until created again. Lives in that server's
/// shared `ServerData` beside `inboxes`, so every window of the server reads the same tombstones.
#[derive(Default)]
pub(crate) struct DeletedTombstones {
    ids: HashMap<Box<str>, u64>,
    order: VecDeque<Box<str>>,
    del_gen: u64,
    /// Logical bytes of live entries (`ids` + the FIFO copy), maintained in O(1).
    live_bytes: usize,
}

impl DeletedTombstones {
    /// Logical bytes one tombstone retains: the ID boxed once in the map and once in the FIFO.
    fn entry_bytes(sid: &str) -> usize {
        sid.len().saturating_mul(2).saturating_add(std::mem::size_of::<Box<str>>().saturating_mul(2)).saturating_add(std::mem::size_of::<u64>())
    }

    pub(crate) fn contains(&self, sid: &str) -> bool {
        self.ids.contains_key(sid)
    }

    pub(in super::super) fn ignores(&self, message: &Incoming) -> bool {
        if self.ids.is_empty() { return false; }
        let sid = match message {
            Incoming::Event { ty, data } if ty == "form.created" && data["form"].is_object() => {
                data["form"]["sessionID"].as_str().unwrap_or_default()
            }
            Incoming::Event { ty, data } if !matches!(ty.as_str(), "session.created" | "session.deleted") => {
                data["sessionID"].as_str().unwrap_or_default()
            }
            Incoming::Delta(d) => &d.session_id,
            Incoming::StepStreamed(step) => &step.session_id,
            Incoming::PartLifecycle(part) => &part.session_id,
            Incoming::UsageUpdated(usage) => &usage.session_id,
            Incoming::ToolEvent(tool) => &tool.session_id,
            Incoming::ToolProgress { session_id, .. } => session_id,
            _ => return false,
        };
        self.contains(sid)
    }

    pub(crate) fn insert(&mut self, sid: &str) {
        if sid.is_empty() {
            return;
        }
        self.del_gen = self.del_gen.saturating_add(1);
        if self.ids.insert(sid.into(), self.del_gen).is_none() {
            self.live_bytes = self.live_bytes.saturating_add(Self::entry_bytes(sid));
        } else {
            self.order.retain(|id| &**id != sid);
        }
        self.order.push_back(sid.into());
        self.trim(TOMBSTONE_MAX_ENTRIES, TOMBSTONE_MAX_BYTES);
    }

    pub(crate) fn remove(&mut self, sid: &str) {
        if self.ids.remove(sid).is_none() {
            return;
        }
        self.order.retain(|id| &**id != sid);
        self.live_bytes = self.live_bytes.saturating_sub(Self::entry_bytes(sid));
    }

    pub(crate) fn generation(&self) -> u64 {
        self.del_gen
    }

    /// Only a read started after deletion can establish that the session exists again.
    pub(crate) fn accepts_read(&mut self, sid: &str, issued_gen: u64) -> bool {
        let Some(&deleted) = self.ids.get(sid) else { return true };
        if issued_gen < deleted { return false; }
        self.remove(sid);
        true
    }

    /// Merges another copy's tombstones (a window joining the server's shared peer).
    pub(crate) fn absorb(&mut self, from: Self) {
        self.del_gen = self.del_gen.max(from.del_gen);
        for sid in from.order {
            self.insert(&sid);
        }
    }

    fn trim(&mut self, max_entries: usize, max_bytes: usize) {
        while self.order.len() > max_entries || self.live_bytes > max_bytes {
            let Some(sid) = self.order.pop_front() else { break };
            self.ids.remove(&*sid);
            self.live_bytes = self.live_bytes.saturating_sub(Self::entry_bytes(&sid));
        }
        self.shrink_capacity();
    }

    fn shrink_capacity(&mut self) {
        let target = self.ids.len().max(4);
        if self.ids.capacity() > target.saturating_mul(2) {
            self.ids.shrink_to(target);
        }
        let target = self.order.len().max(8);
        if self.order.capacity() > target.saturating_mul(2) {
            self.order.shrink_to(target);
        }
    }

    pub(crate) fn reclaim(&mut self, aggressive: bool) {
        if aggressive {
            self.trim(TOMBSTONE_REST_MAX_ENTRIES, TOMBSTONE_REST_MAX_BYTES);
        } else {
            self.shrink_capacity();
        }
    }

    /// Approximate heap bytes retained by the set, deque and boxed IDs for `perf-monitor`.
    #[cfg(feature = "perf-monitor")]
    pub(crate) fn estimated_bytes(&self) -> usize {
        let mut bytes = self.ids.capacity().saturating_mul(std::mem::size_of::<(Box<str>, u64)>());
        bytes = bytes.saturating_add(self.order.capacity().saturating_mul(std::mem::size_of::<Box<str>>()));
        for id in self.ids.keys() {
            bytes = bytes.saturating_add(id.len());
        }
        for id in &self.order {
            bytes = bytes.saturating_add(id.len());
        }
        bytes
    }
}

pub(crate) fn note_session_created(s: &mut App, sid: &str) {
    s.deleted_sessions.remove(sid);
}

pub(crate) fn session_is_deleted(s: &App, sid: &str) -> bool {
    s.deleted_sessions.contains(sid)
}

#[cfg(feature = "perf-monitor")]
pub(crate) fn tombstone_bytes(s: &App) -> usize {
    s.deleted_sessions.estimated_bytes()
}

pub(crate) fn reclaim_tombstones(s: &mut App, aggressive: bool) {
    s.deleted_sessions.reclaim(aggressive);
}

pub(super) fn deleted_ids(s: &App, server: &ServerKey, id: &str, deleted: &[String]) -> (Vec<String>, bool) {
    let mut ids = Vec::with_capacity(deleted.len().max(1));
    ids.push(id.to_owned());
    let mut seen: Option<HashSet<&str>> = None;
    for (idx, del) in deleted.iter().enumerate() {
        let is_new = match &mut seen {
            Some(set) => set.insert(del.as_str()),
            None if ids.len() > INDEX_THRESHOLD => {
                let mut set = HashSet::with_capacity(deleted.len().saturating_add(1));
                set.insert(id);
                set.extend(deleted[..idx].iter().map(String::as_str));
                let inserted = set.insert(del.as_str());
                seen = Some(set);
                inserted
            }
            None => !ids.contains(del),
        };
        if is_new {
            ids.push(del.clone());
        }
    }
    Tracked::untracked(&s.services.session_states).extend_descendants(server.as_str(), &mut ids);
    let mut open_deleted = false;
    if let Route::Session { id: open, server: on } = &*s.route && on == server {
        let chain: Vec<&str> = s.ancestors(open).collect();
        let open_root = crate::launch::saved::page_tab::root_of(s, open);
        let extra: Vec<&str> = {
            let existing: Option<HashSet<&str>> = (ids.len() > INDEX_THRESHOLD)
                .then(|| ids.iter().map(String::as_str).collect());
            let has = |cand: &str| match &existing {
                Some(set) => set.contains(cand),
                None => ids.iter().any(|d| d == cand),
            };
            let below = if has(open_root) {
                open_deleted = true;
                &chain[..]
            } else if let Some(hit) = chain.iter().rposition(|&a| has(a)) {
                open_deleted = true;
                &chain[..hit]
            } else {
                &[][..]
            };
            let mut missing = Vec::new();
            for &anc in below.iter().rev() {
                if !has(anc) && !missing.contains(&anc) {
                    missing.push(anc);
                }
            }
            missing
        };
        if !extra.is_empty() {
            ids.extend(extra.into_iter().map(str::to_owned));
            Tracked::untracked(&s.services.session_states).extend_descendants(server.as_str(), &mut ids);
        }
    }
    (ids, open_deleted)
}

pub(super) fn has_state_hit(
    states: &crate::session_state::States,
    server: &str,
    counts: Option<&HashMap<&str, usize>>,
    id: &str,
) -> bool {
    match counts {
        Some(map) => states.get(server, id).is_some() || map.contains_key(id),
        None => states.has_or_is_parent(server, id),
    }
}

pub(super) fn update_parent_counts<'a>(
    counts: &mut HashMap<&'a str, usize>,
    prev: Option<&'a str>,
    next: Option<&'a str>,
) {
    if prev == next {
        return;
    }
    if let Some(old) = prev {
        let remove = match counts.get_mut(old) {
            Some(n) if *n > 1 => {
                *n -= 1;
                false
            }
            Some(_) => true,
            None => false,
        };
        if remove {
            counts.remove(old);
        }
    }
    if let Some(new) = next {
        *counts.entry(new).or_insert(0) += 1;
    }
}

impl App {
    /// Removes `sid` and any descendant subagents from the server's shared session data when
    /// `session.deleted` arrives over SSE. Snapshot the surviving parent and removed IDs for
    /// every window before discarding their shared rows.
    pub(in super::super) fn apply_deleted(&mut self, sid: &str, done: &mut super::super::Done) {
        if let crate::Source::Live { server, .. } = Tracked::untracked(&self.source) {
            // A read issued after deletion must not join an older native GET on this server.
            server.invalidate_inflight_gets();
        }
        let mut gone = vec![sid.to_owned()];
        let mut any_in_sessions = false;
        let sessions_len = {
            let sessions = Tracked::untracked(&self.sessions);
            if sessions.len() <= INDEX_THRESHOLD {
                let mut at = 0;
                while at < gone.len() {
                    let cur = gone[at].as_str();
                    let mut found = [0usize; INDEX_THRESHOLD];
                    let mut found_len = 0;
                    for (idx, s) in sessions.iter().enumerate() {
                        let row_id = s.id.as_str();
                        if row_id == cur {
                            any_in_sessions = true;
                        } else if s.parent.as_deref() == Some(cur) && !gone.iter().any(|g| g == row_id) {
                            found[found_len] = idx;
                            found_len += 1;
                        }
                    }
                    for &idx in &found[..found_len] {
                        let child_id = sessions[idx].id.as_str();
                        if !gone.iter().any(|g| g == child_id) {
                            gone.push(child_id.to_owned());
                        }
                    }
                    at += 1;
                }
            } else {
                let mut order: Vec<usize> = Vec::new();
                for (idx, s) in sessions.iter().enumerate() {
                    if s.id.as_str() == sid {
                        any_in_sessions = true;
                    } else if s.parent.as_deref() == Some(sid) {
                        order.push(idx);
                    }
                }
                if !order.is_empty() {
                    let mut by_parent: HashMap<&str, Vec<usize>> = HashMap::new();
                    for (idx, s) in sessions.iter().enumerate() {
                        if let Some(parent) = s.parent.as_deref() && parent != sid {
                            by_parent.entry(parent).or_default().push(idx);
                        }
                    }
                    let mut seen: HashSet<&str> = HashSet::with_capacity(order.len().saturating_add(1));
                    seen.insert(sid);
                    order.retain(|&idx| seen.insert(sessions[idx].id.as_str()));
                    let mut at = 0;
                    while at < order.len() {
                        let cur = sessions[order[at]].id.as_str();
                        if let Some(children) = by_parent.get(cur) {
                            for &idx in children {
                                if seen.insert(sessions[idx].id.as_str()) {
                                    order.push(idx);
                                }
                            }
                        }
                        at += 1;
                    }
                    any_in_sessions = true;
                    gone.reserve(order.len());
                    for idx in order {
                        gone.push(sessions[idx].id.to_string());
                    }
                }
            }
            sessions.len()
        };
        let (surviving_parent, removed) = {
            let gone_set: Option<HashSet<&str>> = (gone.len() > INDEX_THRESHOLD && sessions_len > INDEX_THRESHOLD)
                .then(|| gone.iter().map(String::as_str).collect());
            let is_gone = |cand: &str| match &gone_set {
                Some(set) => set.contains(cand),
                None => gone.iter().any(|g| g == cand),
            };
            let surviving_parent = self
                .ancestors(sid)
                .skip(1)
                .find(|anc| {
                    !is_gone(anc)
                        && (self.session_untracked(anc).is_some()
                            || !crate::session_state::is_missing(self, anc))
                })
                .map(Box::from);
            let removed = if any_in_sessions {
                let before = Tracked::untracked(&self.sessions).len();
                self.sessions.retain(|s| !is_gone(s.id.as_str()));
                Tracked::untracked(&self.sessions).len() != before
            } else {
                false
            };
            (surviving_parent, removed)
        };
        let (changed, work) = self.drop_deleted_data(&gone);
        done.info |= removed || changed;
        done.deleted = gone.into_boxed_slice();
        done.deleted_parent = surviving_parent;
        if !work.requests.is_empty() || !work.starts.borrow().is_empty() {
            done.deleted_work = Some(Box::new(work));
        }
    }

    pub(super) fn drop_deleted_data(&mut self, gone: &[String]) -> (bool, DeletedWork) {
        let mut removed = false;
        let mut starts = Vec::new();
        for id in gone {
            self.deleted_sessions.insert(id);
            if Tracked::untracked(&self.running).contains(id) { removed |= self.running.remove(id); }
            if Tracked::untracked(&self.inboxes).contains_key(id) { removed |= self.inboxes.remove(id).is_some(); }
            let rows = crate::queue::split::take_session_sends(self, id);
            removed |= !rows.is_empty();
            if rows.iter().any(crate::send_failed::Sent::creates) { starts.extend(rows); }
        }
        let keys = (gone.len() > INDEX_THRESHOLD).then(|| gone.iter().map(String::as_str).collect::<HashSet<_>>());
        let deleted = |sid: &str| keys.as_ref().map_or_else(|| gone.iter().any(|id| id == sid), |k| k.contains(sid));
        let requests: HashSet<_> = Tracked::untracked(&self.requests).iter()
            .filter(|(sid, _)| deleted(sid)).map(|(_, id)| id.clone())
            .chain(Tracked::untracked(&self.pending).iter().filter(|p| deleted(p.session())).map(|p| p.id().to_owned()))
            .collect();
        if !requests.is_empty() {
            self.pending.retain(|p| !deleted(p.session()));
            self.requests.retain(|(sid, _)| !deleted(sid));
            removed = true;
        }
        (removed, DeletedWork { requests: requests.into_iter().collect(), starts: starts.into() })
    }
}
