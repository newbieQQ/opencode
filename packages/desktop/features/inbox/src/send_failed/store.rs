//! Where the outbox keeps its prompts: one row each in `opencode.sqlite` (the storage crate's
//! Tier 0, committed with a full sync), written and read on the storage thread. The UI thread
//! only hands over what changed; nothing here touches a file, and the web build backs the same
//! calls with IndexedDB.
//!
//! A hand-off's write travels with its row: the storage thread gives it to the window's writer
//! the moment the row is durable, so the network never waits on the UI thread and never sees a
//! prompt the next launch wouldn't check for. Each read delivers its rows directly to the log that
//! asked for it (waking all listeners for that server), while write failures wait in the server's
//! mailbox for the next window that polls that server.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use opencode_kit::client::Write;
use opencode_storage::{self as storage, Storage, StorageError, StorageOp};
use rune::Waker;

use super::{Log, Sent, row};

pub(super) type ReadResult = Result<Vec<Sent>, StorageError>;

struct ReadSlot {
    done: AtomicBool,
    result: Mutex<Option<ReadResult>>,
}

/// One in-flight storage read owned by the `Log` that asked for it (`Store::Reading`), so
/// another window polling the same server before joining a peer can never steal its reply.
pub(crate) struct PendingRead {
    slot: Arc<ReadSlot>,
}

impl std::fmt::Debug for PendingRead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PendingRead").field("done", &self.is_ready()).finish()
    }
}

impl PendingRead {
    pub(super) fn is_ready(&self) -> bool {
        self.slot.done.load(Ordering::Acquire)
    }

    fn take(self) -> ReadResult {
        self.slot
            .result
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .unwrap_or_else(|| Err(StorageError("outbox storage read did not complete".into())))
    }
}

/// Delivery handle moved into the storage-thread read callback. If dropped without completing,
/// its `Drop` guard records an error and wakes listeners so callers never stay stuck in `Reading`.
struct ReadReply {
    server: String,
    slot: Arc<ReadSlot>,
    sent: bool,
}

impl ReadReply {
    fn finish(mut self, rows: ReadResult) {
        self.sent = true;
        *self.slot.result.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(rows);
        self.slot.done.store(true, Ordering::Release);
        wake_listeners(&self.server);
    }
}

impl Drop for ReadReply {
    fn drop(&mut self) {
        if !self.sent {
            *self.slot.result.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
                Some(Err(StorageError("outbox storage read did not complete".into())));
            self.slot.done.store(true, Ordering::Release);
            wake_listeners(&self.server);
        }
    }
}

#[derive(Debug)]
enum ReadPhase {
    Opening,
    Refreshing,
    Retry,
}

pub(super) enum ReadFailure { Ignore, Retry, UseMemory }

#[derive(Debug)]
pub(crate) struct Load {
    phase: ReadPhase,
    reads: Vec<PendingRead>,
    cancelled: HashSet<Box<str>>,
    cancelled_sessions: HashSet<Box<str>>,
}

/// Where the outbox's prompts are kept.
#[derive(Debug, Default)]
pub(crate) enum Store {
    /// In memory only: a fixture, a story, a run that doesn't save, or storage that couldn't open.
    #[default]
    Memory,
    /// Server `server`'s rows are being read. New prompts are written meanwhile; none is handed
    /// over until the older ones are in, so the outbox keeps their order.
    Reading { server: String, load: Box<Load> },
    /// Read: every change lands in the database.
    Open { server: String },
}

impl Store {
    pub(super) fn start_read(&mut self, server: String, adopt_urls: &[String], adopt_default_hash: bool, window: &str) -> StorageOp {
        let phase = if self.server() == Some(server.as_str()) { ReadPhase::Refreshing } else { ReadPhase::Opening };
        let cancelled_sessions = match self {
            Self::Reading { server: prev, load } if *prev == server => std::mem::take(&mut load.cancelled_sessions),
            _ => HashSet::new(),
        };
        let (pending, op) = read_op(&server, adopt_urls, adopt_default_hash, window);
        let load = Box::new(Load { phase, reads: vec![pending], cancelled: HashSet::new(), cancelled_sessions });
        *self = Self::Reading { server, load };
        op
    }

    pub(super) fn cancelled(&self, id: &str) -> bool {
        matches!(self, Self::Reading { load, .. } if load.cancelled.contains(id))
    }

    pub(super) fn cancelled_session(&self, session: &str) -> bool {
        matches!(self, Self::Reading { load, .. } if load.cancelled_sessions.contains(session))
    }

    pub(super) fn absorb(&mut self, from: Self) {
        match (&mut *self, from) {
            (Self::Memory, other) => *self = other,
            (Self::Reading { server, .. }, Self::Open { server: other }) if *server == other => {
                *self = Self::Open { server: other };
            }
            (Self::Reading { server, load }, Self::Reading { server: other, load: more }) if *server == other => {
                load.reads.extend(more.reads);
                load.cancelled.extend(more.cancelled);
                load.cancelled_sessions.extend(more.cancelled_sessions);
            }
            _ => {}
        }
    }

    pub(super) fn server(&self) -> Option<&str> {
        match self {
            Store::Memory => None,
            Store::Reading { server, .. } | Store::Open { server } => Some(server),
        }
    }

    pub(super) fn is_memory(&self) -> bool {
        matches!(self, Store::Memory)
    }

    pub(super) fn retry_server(&self) -> Option<&str> {
        match self {
            Self::Reading { server, load } if matches!(load.phase, ReadPhase::Retry) => Some(server),
            _ => None,
        }
    }

    pub(super) fn read_failed(&mut self, server: &str, error: &StorageError) -> ReadFailure {
        let Self::Reading { server: current, load } = self else { return ReadFailure::Ignore };
        if current != server || !load.reads.is_empty() { return ReadFailure::Ignore; }
        // An aborted IndexedDB transaction can hide an older handoff even on first
        // open. Never let a later send bypass the journal or its receipt check.
        if matches!(load.phase, ReadPhase::Opening) && (!cfg!(target_arch = "wasm32") || error.is_outbox_memory_only()) {
            *self = Self::Memory;
            return ReadFailure::UseMemory;
        }
        load.phase = ReadPhase::Retry;
        ReadFailure::Retry
    }

    pub(super) fn has_ready_read(&self) -> bool {
        match self {
            Store::Reading { load, .. } => load.reads.iter().any(PendingRead::is_ready),
            Store::Memory | Store::Open { .. } => false,
        }
    }

    pub(super) fn take_ready_reads(&mut self) -> (Vec<ReadResult>, Vec<StorageOp>) {
        let Store::Reading { server, load } = self else { return (Vec::new(), Vec::new()) };
        let Load { reads, cancelled, cancelled_sessions, .. } = &mut **load;
        let mut ready = Vec::new();
        let mut deletes = Vec::new();
        let mut i = 0;
        while i < reads.len() {
            if reads[i].is_ready() {
                // Filter every peer's snapshot before the first success switches us to Open.
                let mut result = reads.swap_remove(i).take();
                if let Ok(rows) = &mut result {
                    rows.retain(|s| {
                        if cancelled.contains(s.id.as_str()) { return false; }
                        if cancelled_sessions.contains(s.session.as_str()) {
                            if cancelled.insert(s.id.as_str().into()) {
                                deletes.push(delete_op(server.clone(), s.id.clone()));
                            }
                            return false;
                        }
                        true
                    });
                }
                ready.push(result);
            } else {
                i += 1;
            }
        }
        (ready, deletes)
    }
}

/// Delete by the journal's (server, id) key now, even if the snapshot hasn't reached the UI.
/// A read already in flight can still contain the row, so fence it until that read ends.
pub(super) fn cancel_loading(host: &mut dyn super::SendFailedHost, id: &str, deleting: bool) {
    let Store::Reading { server, load } = &mut host.unsent_mut().store else { return };
    if !load.cancelled.insert(id.into()) { return; }
    let server = server.clone();
    // On an unusually large cancellation burst, replace the snapshot behind the deletes
    // rather than evicting any ID that the old snapshot might still contain.
    let refresh = load.cancelled.len() >= 256 || id.len() > 256;
    if !deleting {
        host.with_storage(delete_op(server.clone(), id.to_owned()));
    }
    if refresh {
        reload(host, server);
    }
}

pub(super) fn reload(host: &mut dyn super::SendFailedHost, server: String) {
    let window = host.window_id().to_owned();
    let can_adopt = server == opencode_kit::servers::ServerKey::SIDECAR || server.starts_with("sidecar:") || server.contains("://");
    let (adopt_urls, adopt_default_hash) = if can_adopt { host.outbox_sidecar_adopt() } else { (Vec::new(), false) };
    let op = host.unsent_mut().store.start_read(server, &adopt_urls, adopt_default_hash, &window);
    host.with_storage(op);
}

/// Fence `session` while `Store::Reading` is in flight so unread rows belonging to a deleted
/// session are dropped and deleted from storage when the snapshot drains.
pub(crate) fn cancel_loading_session(host: &mut dyn super::SendFailedHost, session: &str) {
    if session.is_empty() { return; }
    let Store::Reading { load, .. } = &mut host.unsent_mut().store else { return };
    load.cancelled_sessions.insert(session.into());
}

/// Default fallback for [`super::SendFailedHost::remove_transcript_echo`]: drops message `id`
/// from `session`'s transcript and removes the map entry if that leaves it empty with no cold chunks.
pub(super) fn remove_transcript_echo<H: super::SendFailedHost + ?Sized>(host: &mut H, session: &str, id: &str) {
    if !host.transcripts().get(session).is_some_and(|t| t.messages.iter().any(|m| m.id() == id)) {
        return;
    }
    let mut drop_empty = false;
    if let Some(t) = host.transcripts_mut().get_mut(session) {
        t.messages.retain(|m| m.id() != id);
        t.bump_structural_rev();
        drop_empty = t.messages.is_empty() && !t.has_cold();
    }
    if drop_empty {
        host.transcripts_mut().remove(session);
    }
}

fn delete_op(server: String, id: String) -> StorageOp {
    Box::new(move |st: &Storage| st.outbox().delete(&server, &id, None))
}

#[cfg(target_arch = "wasm32")]
mod first;

#[cfg(target_arch = "wasm32")]
pub(crate) use first::FirstClaim;

#[cfg(target_arch = "wasm32")]
pub(super) fn hold_first(host: &mut dyn super::SendFailedHost, mut first: crate::queue::machine::First) -> crate::queue::machine::First {
    let log = host.unsent_mut();
    let Some(server) = log.store.server().map(str::to_owned) else { return first };
    let Some(sent) = log.get_mut(&first.id) else { return first };
    if std::mem::take(&mut sent.row) != Row::Written { return first; }
    // Transfer deletion from the send's Accepted effect to the rewrite. A crash
    // after a cancellation must not make the obsolete ID eligible for replay.
    let mut update = row::update(sent);
    update.state = "Accepted".into();
    let claim = FirstClaim::new(server, first.id.clone());
    host.with_storage(claim.save(update, 0));
    first.claim = Some(claim);
    first
}

/// Whether a prompt has a row in the database.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Row {
    /// None yet (a fixture's prompt, an outbox in memory, or one whose first row failed).
    #[default]
    None,
    /// Written, or on its way to the storage thread: later steps change its columns.
    Written,
}

/// What the storage thread reports back to the UI thread.
pub(super) enum Mail {
    /// The transaction saw entries missing from this page's local queue.
    #[cfg(target_arch = "wasm32")]
    Placed { id: String, seq: i64 },
    /// A writer exited or a claim found a legacy row missing from the opening read.
    #[cfg(target_arch = "wasm32")]
    Reload,
    /// Another tab owns the write or has already retired this row.
    #[cfg(target_arch = "wasm32")]
    Superseded { id: String, handoff: u32 },
    /// A row couldn't be committed (`handoff`: the write that waited on it never went).
    NotSaved { id: String, handoff: Option<u32> },
    /// Hand-off `handoff`'s row is durable, but the window's writer was gone.
    NotSent { id: String, handoff: u32 },
}

/// How a hand-off's write waits for its row.
pub(super) enum Forward {
    /// It's on the write lane already, making its request; `gate` lets it post once the row is
    /// durable (or drops it).
    #[cfg(not(target_arch = "wasm32"))]
    Gate { gate: std::sync::mpsc::SyncSender<bool>, handoff: u32 },
    /// It goes to `writer` once the row is durable (a page has one thread: the lane can't wait).
    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    After { writer: opencode_kit::async_task::AsyncQueue<Write>, write: Box<Write>, handoff: u32 },
}

impl Forward {
    fn handoff(&self) -> u32 {
        match self {
            #[cfg(not(target_arch = "wasm32"))]
            Forward::Gate { handoff, .. } => *handoff,
            Forward::After { handoff, .. } => *handoff,
        }
    }

    /// The row is durable (`true`) or couldn't be saved: the write goes, or never does.
    fn settle(self, saved: bool, to: &str, id: String) {
        match self {
            #[cfg(not(target_arch = "wasm32"))]
            Forward::Gate { gate, handoff } => {
                if gate.send(saved).is_err() && saved {
                    // The writer lane dropped while waiting for the row commit: return the prompt
                    // to Waiting so the next pump sends it on the new writer.
                    post(to, Mail::NotSent { id, handoff });
                }
            }
            Forward::After { writer, write, handoff } => {
                if saved && writer.send(*write).is_err() {
                    post(to, Mail::NotSent { id, handoff });
                }
            }
        }
    }
}

#[derive(Default)]
struct Mailbox {
    mail: Vec<(String, Mail)>,
    /// The windows of each server, woken when its mail comes.
    wakers: Vec<(String, Waker)>,
}

static MAILBOX: Mutex<Mailbox> = Mutex::new(Mailbox { mail: Vec::new(), wakers: Vec::new() });
static HAS_MAIL: AtomicBool = AtomicBool::new(false);

thread_local! {
    /// Mirror of `(server, waker)` pairs already appended to the append-only `MAILBOX.wakers`
    /// so per-frame polls skip locking `MAILBOX` once a window has registered on a server.
    static LISTENED: RefCell<Vec<(String, Waker)>> = const { RefCell::new(Vec::new()) };
}

fn mailbox() -> std::sync::MutexGuard<'static, Mailbox> {
    MAILBOX.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn wake_listeners(server: &str) {
    let wake: Vec<Waker> = {
        let m = mailbox();
        m.wakers.iter().filter(|(s, _)| s == server).map(|(_, w)| w.clone()).collect()
    };
    wake.iter().for_each(|w| w());
}

fn post(server: &str, mail: Mail) {
    let wake: Vec<Waker> = {
        let mut m = mailbox();
        #[cfg(target_arch = "wasm32")]
        if matches!(mail, Mail::Reload) && m.mail.iter().any(|(s, e)| s == server && matches!(e, Mail::Reload)) {
            return;
        }
        m.mail.push((server.to_owned(), mail));
        HAS_MAIL.store(true, Ordering::Release);
        m.wakers.iter().filter(|(s, _)| s == server).map(|(_, w)| w.clone()).collect()
    };
    wake.iter().for_each(|w| w());
}

/// Returns `true` when at least one server has undrained outbox mail waiting.
#[inline]
pub(super) fn has_mail() -> bool {
    HAS_MAIL.load(Ordering::Acquire)
}

/// Returns `true` when `server` specifically has undrained outbox mail waiting (O(1) atomic fast
/// path when the global mailbox is empty so orphaned foreign-server mail never wakes this server).
pub(super) fn has_mail_for(server: &str) -> bool {
    if !has_mail() {
        return false;
    }
    mailbox().mail.iter().any(|(s, _)| s == server)
}

/// Window `waker` polls `server`'s outbox: it's woken when mail for it comes.
pub(super) fn listen(server: &str, waker: Option<Waker>) {
    let Some(waker) = waker else { return };
    let seen = LISTENED.with_borrow(|list| {
        list.iter().any(|(s, w)| s == server && std::sync::Arc::ptr_eq(w, &waker))
    });
    if seen {
        return;
    }
    let mut m = mailbox();
    if !m.wakers.iter().any(|(s, w)| s == server && std::sync::Arc::ptr_eq(w, &waker)) {
        m.wakers.push((server.to_owned(), waker.clone()));
    }
    drop(m);
    LISTENED.with_borrow_mut(|list| list.push((server.to_owned(), waker)));
}

/// The mail waiting for `server`, oldest first.
pub(super) fn take(server: &str) -> Vec<Mail> {
    if !has_mail() {
        return Vec::new();
    }
    let mut m = mailbox();
    if !m.mail.iter().any(|(s, _)| s == server) {
        if m.mail.is_empty() {
            HAS_MAIL.store(false, Ordering::Release);
        }
        return Vec::new();
    }
    let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut m.mail).into_iter().partition(|(s, _)| s == server);
    if rest.is_empty() {
        HAS_MAIL.store(false, Ordering::Release);
    }
    m.mail = rest;
    mine.into_iter().map(|(_, mail)| mail).collect()
}

/// Builds a storage-thread read of server `server`'s prompts, taking in the rows an import left
/// under the file hash of its journal (`outbox-<sha256>.json`: this server's, or an older build's
/// per-window one, `window`'s), plus exact positively-owned managed sidecar URLs (`adopt_urls`).
fn read_op(server: &str, adopt_urls: &[String], adopt_default_hash: bool, window: &str) -> (PendingRead, StorageOp) {
    let mut adopt: Vec<String> = Vec::new();
    let mut push_unique = |key: String| {
        if key != server && !adopt.contains(&key) {
            adopt.push(key);
        }
    };
    let push_hashes = |push: &mut dyn FnMut(String), scope_base: &str| {
        for scope in [format!("server\n{scope_base}"), format!("{window}\n{scope_base}")] {
            push(format!("sha256:{}", opencode_storage::chunk::blob_id(scope.as_bytes())));
        }
    };
    push_hashes(&mut push_unique, server);
    for raw in adopt_urls {
        let url = raw.trim_end_matches('/');
        if url.is_empty() || url == server {
            continue;
        }
        push_unique(url.to_owned());
        push_hashes(&mut push_unique, url);
    }
    if server == opencode_kit::servers::ServerKey::SIDECAR && adopt_default_hash {
        push_hashes(&mut push_unique, opencode_kit::client::DEFAULT_SERVER);
    }
    let server = server.to_owned();
    let slot = Arc::new(ReadSlot { done: AtomicBool::new(false), result: Mutex::new(None) });
    let pending = PendingRead { slot: slot.clone() };
    let reply = ReadReply { server: server.clone(), slot, sent: false };
    let op: StorageOp = Box::new(move |st: &Storage| {
        #[cfg(target_arch = "wasm32")]
        st.outbox().on_recovery_needed(|server| post(server, Mail::Reload));
        st.outbox().read(
            &server,
            adopt,
            Box::new(move |rows| {
                reply.finish(rows.map(|rows| rows.into_iter().map(row::sent).collect()));
            }),
        );
    });
    (pending, op)
}

/// Orders a server's prompts across launches: later than any stored before, with headroom for
/// queue-first prompts inserted ahead of waiting entries.
static LAST: AtomicI64 = AtomicI64::new(0);

pub fn next_seq() -> i64 {
    let now = opencode_platform::wall_ms().saturating_mul(1000);
    let mut last = LAST.load(Ordering::Relaxed);
    loop {
        let next = now.max(last.saturating_add(1024));
        match LAST.compare_exchange_weak(last, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return next,
            Err(seen) => last = seen,
        }
    }
}

/// Raises the global sequence floor so entries persisted behind `seq` are ordered before new ones.
pub fn advance_seq_floor(seq: i64) {
    LAST.fetch_max(seq, Ordering::Relaxed);
}

/// Deterministic outbox ordering: compares `(seq, id)` pairs.
pub(crate) fn key_after(seq: i64, id: &str, cur_seq: i64, cur_id: &str) -> bool {
    (seq, id) > (cur_seq, cur_id)
}

/// The wall clock may have moved backwards since the previous launch. Rows already enqueued
/// while Reading must follow the snapshot too, before any of them can be handed to a writer.
pub(crate) fn prepare_restored_rows(host: &mut dyn super::SendFailedHost, server: &str, rows: Vec<Sent>) -> Vec<Sent> {
    let mut kept = Vec::with_capacity(rows.len());
    let mut committed = HashMap::new();
    for s in rows {
        if host.is_session_deleted(&s.session) {
            host.with_storage(delete_op(server.to_owned(), s.id.clone()));
            continue;
        }
        if host.unsent_untracked().get(&s.id).is_none() {
            kept.push(s);
        } else if cfg!(target_arch = "wasm32") {
            // A writer-exit refresh can bring in rows both before and after a local
            // prompt. IndexedDB already ordered that prompt against the other tabs.
            committed.insert(s.id, s.seq);
        }
    }
    if let Some(last) = kept.iter().map(|s| s.seq).chain(committed.values().copied()).max() {
        advance_seq_floor(last);
        if host.unsent_untracked().is_reading() {
            let changed = host.unsent_mut().rebase_waiting(last, &committed);
            for id in changed.into_iter().rev() {
                if let Some(op) = host.unsent_mut().persist_op(&id, None) { host.with_storage(op); }
            }
        }
    }
    kept
}

impl Log {
    #[cfg(target_arch = "wasm32")]
    pub(super) fn placed(&mut self, id: &str, seq: i64) {
        let Some(s) = self.get_mut(id) else { return };
        if s.seq == seq || !s.journaled || s.phase == super::Phase::Accepted { return; }
        s.seq = seq;
        advance_seq_floor(seq);
        self.sort_by_seq();
    }

    /// The split loader already saved the row and handed off the draft. Restore
    /// the local entry for queued actions without re-admitting it. The opening
    /// read reconciles its position with the sequence assigned by IndexedDB.
    #[cfg(target_arch = "wasm32")]
    pub fn resume_waiting(&mut self, mut sent: Sent, seq: i64, operation: super::machine::Operation, why: String) {
        sent.journaled = true;
        sent.row = Row::Written;
        sent.phase = super::Phase::Waiting { why };
        sent.seq = seq;
        sent.operation = operation;
        self.note(sent);
    }

    /// Joining an already open peer supersedes this window's pending snapshot.
    pub(super) fn rebase_against(&mut self, open: &Log) {
        if let Some(last) = open.sent.iter().filter(|s| self.get(&s.id).is_none()).map(|s| s.seq).max() {
            advance_seq_floor(last);
            for id in self.rebase_waiting(last, &HashMap::new()).into_iter().rev() { self.persist(&id, None); }
        }
    }

    /// Queue-first rows have an explicit position and `after` anchors. Preserve them and
    /// move only ordinary new submissions, in their original order. Updates omit `seq`.
    fn rebase_waiting(&mut self, mut last: i64, committed: &HashMap<String, i64>) -> Vec<String> {
        let mut changed = Vec::new();
        for s in &mut self.sent {
            if !s.journaled || !matches!(s.phase, super::Phase::Waiting { .. } | super::Phase::Preparing) { continue; }
            if let Some(&seq) = committed.get(&s.id) {
                s.seq = seq;
                continue;
            }
            // A concurrent Web admission missing from the snapshot already has a
            // transaction queued behind it. That transaction assigns the position.
            if cfg!(target_arch = "wasm32") { continue; }
            if s.operation.first_after().is_some() { continue; }
            if s.seq <= last {
                s.seq = next_seq();
                s.row = Row::None;
                changed.push(s.id.clone());
            }
            last = s.seq;
        }
        changed
    }

    /// Builds the storage operation to land prompt `id` as it is now: its first row (with its
    /// bytes), the columns a step changed, or its removal once the server has it. `forward` goes
    /// to its writer once the row is durable. In memory, returns `None`.
    pub(super) fn persist_op(&mut self, id: &str, forward: Option<Forward>) -> Option<StorageOp> {
        let server = self.store.server().map(str::to_owned)?;
        let s = self.sent.iter_mut().find(|s| s.id == id)?;
        if !s.journaled {
            return None;
        }
        if s.phase == super::Phase::Accepted {
            if std::mem::take(&mut s.row) == Row::Written {
                return Some(delete_op(server, id.to_owned()));
            }
            return None;
        }
        let first = s.row == Row::None;
        s.row = Row::Written;
        let handoff = forward.as_ref().map(Forward::handoff);
        #[cfg(target_arch = "wasm32")]
        let generation = s.handoffs;
        let (to, row_id) = (server.clone(), id.to_owned());
        let done: opencode_storage::Done = Box::new(move |result| match (result, forward) {
            (Ok(()), Some(f)) => {
                rune::marks::mark("outbox.committed");
                f.settle(true, &to, row_id);
            }
            (Ok(()), None) => {}
            // Discard the gated write. Reporting NotSaved would restore the other tab's
            // prompt and try to recreate its journal row as Failed.
            #[cfg(target_arch = "wasm32")]
            (Err(e), _) if e.is_outbox_conflict() => post(&to, Mail::Superseded { id: row_id, handoff: generation }),
            // Another page has an earlier prompt. Keep our row and retry the handoff
            // through the ordinary backoff, without reporting a storage failure.
            #[cfg(target_arch = "wasm32")]
            (Err(e), Some(f)) if e.is_outbox_blocked() => post(&to, Mail::NotSent { id: row_id, handoff: f.handoff() }),
            (Err(e), forward) => {
                opencode_kernel::diag_eprintln!("opencode-rune: outbox row {row_id} not saved: {e}");
                if let Some(f) = forward {
                    f.settle(false, &to, row_id.clone());
                }
                // A later step's row failing leaves the last durable one, which still holds it.
                if first || handoff.is_some() {
                    post(&to, Mail::NotSaved { id: row_id, handoff });
                }
            }
        });
        rune::marks::mark("outbox.put");
        if first {
            let build = {
                let snapshot = s.clone();
                // Its draft goes with its first row only.
                s.left_draft = super::LeftDraft::None;
                let (server, s) = (server.clone(), snapshot);
                Box::new(move || {
                    let put = row::build(server, s);
                    #[cfg(target_arch = "wasm32")]
                    let put = opencode_storage::OutboxPut {
                        placed: Some(|r| post(&r.server, Mail::Placed { id: r.id.clone(), seq: r.seq })),
                        ..put
                    };
                    put
                }) as opencode_storage::OutboxBuild
            };
            return Some(Box::new(move |st: &Storage| st.outbox().put(build, Some(done))));
        }
        let update = row::update(s);
        let id = id.to_owned();
        Some(Box::new(move |st: &Storage| st.outbox().update(&server, &id, update, Some(done))))
    }

    /// Lands prompt `id` using the configured process-wide storage runner.
    pub(super) fn persist(&mut self, id: &str, forward: Option<Forward>) {
        if let Some(op) = self.persist_op(id, forward) {
            storage::with_storage(op);
        }
    }

    /// Builds the storage delete operation when prompt `s` leaves the outbox.
    pub(super) fn forget_op(&mut self, s: &mut Sent) -> Option<StorageOp> {
        let server = self.store.server().map(str::to_owned)?;
        if std::mem::take(&mut s.row) == Row::Written {
            return Some(delete_op(server, s.id.clone()));
        }
        None
    }

    /// Prompt `s` left the outbox (sent elsewhere, edited back, deleted): its row goes.
    pub(super) fn forget(&mut self, s: &mut Sent) {
        if let Some(op) = self.forget_op(s) {
            storage::with_storage(op);
        }
    }
}
