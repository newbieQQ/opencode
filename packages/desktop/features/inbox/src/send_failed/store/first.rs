//! A browser queue rewrite replaces prompts with new IDs, then cancels the
//! originals. Keep the journal row until both the queue and its worker finish.

use std::sync::{Arc, Mutex};
use std::task::{Poll, Waker};
use std::time::Duration;

use opencode_kit::async_task::spawn_async_after;
use opencode_storage::{Done, OutboxUpdate, StorageError, StorageOp, with_storage};

#[derive(Debug)]
enum Save {
    Pending(Option<Waker>),
    Finished(Result<(), StorageError>),
}

#[derive(Debug)]
pub(crate) struct FirstClaim {
    server: String,
    id: String,
    save: Mutex<Save>,
}

impl PartialEq for FirstClaim {
    fn eq(&self, other: &Self) -> bool {
        self.server == other.server && self.id == other.id
    }
}

impl FirstClaim {
    pub(super) fn new(server: String, id: String) -> Arc<Self> {
        Arc::new(Self { server, id, save: Mutex::new(Save::Pending(None)) })
    }

    pub(super) fn save(self: &Arc<Self>, update: OutboxUpdate, attempt: u32) -> StorageOp {
        let claim = self.clone();
        Box::new(move |st| {
            let pending = claim.clone();
            let row = update.clone();
            let done: Done = Box::new(move |result| {
                if let Err(e) = &result && attempt < 3 && !e.is_outbox_conflict() && !e.is_outbox_memory_only() {
                    retry(pending.save(update, attempt + 1), attempt);
                    return;
                }
                let old = std::mem::replace(&mut *pending.save.lock().unwrap_or_else(std::sync::PoisonError::into_inner), Save::Finished(result));
                if let Save::Pending(Some(waker)) = old { waker.wake(); }
            });
            st.outbox().update(&claim.server, &claim.id, row, Some(done));
        })
    }

    /// Only the rewrite worker waits. If the tab closes before commit, the
    /// original ID still exists on the server for recovery to find.
    pub(crate) async fn ready(&self) -> Result<(), String> {
        std::future::poll_fn(|cx| {
            let mut save = self.save.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            match &mut *save {
                Save::Pending(waker) => {
                    *waker = Some(cx.waker().clone());
                    Poll::Pending
                }
                Save::Finished(result) => Poll::Ready(result.as_ref().copied().map_err(ToString::to_string)),
            }
        }).await
    }
}

impl Drop for FirstClaim {
    fn drop(&mut self) {
        // A missing or foreign row is no longer ours to delete.
        let save = self.save.get_mut().unwrap_or_else(std::sync::PoisonError::into_inner);
        if matches!(save, Save::Finished(Err(e)) if e.is_outbox_conflict()) { return; }
        with_storage(release(std::mem::take(&mut self.server), std::mem::take(&mut self.id), 0));
    }
}

// A surviving Accepted row blocks all later sends in this session while the
// tab lives. Retry only its deletion, even after the queue job has gone away.
fn release(server: String, id: String, attempt: u32) -> StorageOp {
    Box::new(move |st| {
        let key = (server.clone(), id.clone());
        let done: Done = Box::new(move |result| {
            if let Err(e) = result && !e.is_outbox_memory_only() {
                retry(release(server, id, attempt.saturating_add(1)), attempt);
            }
        });
        st.outbox().delete(&key.0, &key.1, Some(done));
    })
}

fn retry(op: StorageOp, attempt: u32) {
    let delay = Duration::from_millis((250 << attempt.min(5)).min(5000));
    let _ = spawn_async_after("outbox-first", delay, async move { with_storage(op) });
}
