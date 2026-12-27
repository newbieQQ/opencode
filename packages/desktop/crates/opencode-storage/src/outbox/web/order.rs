//! Admission order and claim eligibility are decided against the same IndexedDB snapshot.

use super::{OutboxRow, StoredRow, lock};

fn can_pass(stored: &StoredRow) -> bool {
    #[derive(serde::Deserialize)]
    struct Prompt<'a> { delivery: &'a str }
    let row = &stored.row;
    // The other writer can't add this ID to its older queue-first entry's `after` list.
    if stored.other_writer().is_some() && row.operation_json.starts_with(r#"{"SendFirst":"#) { return false; }
    row.inbox && row.state.eq_ignore_ascii_case("Waiting") && row.prompt_json.as_deref().is_some_and(|json| {
        serde_json::from_str::<Prompt<'_>>(json).is_ok_and(|p| p.delivery == "Queue")
    })
}

pub(super) fn place_new(row: &mut OutboxRow, others: &[StoredRow]) {
    let session = others.iter().filter(|r| r.row.session == row.session && !matches!(r.row.state.as_str(), "Failed" | "failed" | "Accepted" | "accepted"));
    let Some(last) = session.clone().map(|r| r.row.seq).max() else { return };
    if row.operation_json.starts_with(r#"{"SendFirst":"#) {
        // Only pass a suffix of queued prompts. Jumping over a later steer or
        // in-flight row can leave each tab waiting for the other's first entry.
        let prev = session.clone().filter(|r| !can_pass(r)).map(|r| r.row.seq).max();
        let next = session.map(|r| r.row.seq).filter(|&seq| prev.is_none_or(|n| seq > n)).min();
        if let Some(next) = next {
            let seq = prev.map_or_else(|| next.saturating_sub(1024), |n| n.midpoint(next));
            if seq < next && prev.is_none_or(|n| seq > n) {
                row.seq = seq;
                return;
            }
        }
    }
    // If there is no free slot, append and let the normal server queue rewrite
    // move the prompt first. Never renumber a live peer's rows.
    row.seq = row.seq.max(last.saturating_add(1024));
}

pub(super) fn blocked(row: &OutboxRow, others: &[StoredRow]) -> bool {
    others.iter().any(|other| {
        if other.row.session != row.session || other.row.id == row.id { return false; }
        if other.row.server != row.server { return false; }
        let earlier = (other.row.seq, &other.row.id) < (row.seq, &row.id);
        let waits = match other.row.state.as_str() {
            "Sending" | "sending" | "Unconfirmed" | "unconfirmed" | "Preparing" => true,
            // A queue-first admission retains its claim through the server rewrite.
            "Accepted" => other.writer.is_some(),
            "Waiting" | "waiting" | "WorktreeReady" => earlier,
            _ => false,
        };
        if !waits { return false; }
        match other.writer {
            None => lock::recover_legacy(&row.server),
            Some(writer) if writer != lock::tab_writer() => lock::watch(&row.server, writer),
            Some(_) => {}
        }
        true
    })
}
