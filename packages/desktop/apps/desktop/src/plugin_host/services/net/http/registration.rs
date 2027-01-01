//! A one-use MYOC Remote registration has to close *after* its opening POST, even when the
//! app VM is destroyed before it receives the response. Only the bundled app half
//! owns this operation. Manual registration in the management window is independent.

use std::cell::Cell;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use opencode_plugin_runtime::js::{Completer, JsError, JsResult};
use opencode_plugin_spec::{HttpMethod, HttpRequest};

use super::{complete_http_response, run_native_request};
use crate::plugin_host::plugin::{Half, Kind};
use crate::plugin_host::{MYOC_REMOTE, Tier};

pub(in crate::plugin_host::services) fn owns(half: &Half) -> bool {
    half.kind == Kind::App && half.tier == Tier::Bundled && half.id.as_ref() == MYOC_REMOTE
}

pub(super) fn operation(req: &HttpRequest) -> Option<bool> {
    if req.method != Some(HttpMethod::Post) || !req.url.ends_with("/api/v1/host/manage/opentunnel/registration") {
        return None;
    }
    req.json.as_ref()?.get("open")?.as_bool()
}

// All app halves run on one UI thread. Dropping `close` releases the worker without
// requiring a live script, a disk copy of the token or a separate executable.
#[derive(Default)]
enum Registration {
    #[default]
    Idle,
    Active { vm: u64, close: Sender<Completer>, finished: Receiver<()> },
    Closing(Receiver<()>),
}

enum Event {
    Open { vm: u64, close: Sender<Completer>, finished: Receiver<()> },
    Close(u64),
    Reap(Option<u64>),
    Quit,
}

enum Action {
    Start,
    Release(Sender<Completer>),
    Wait(Receiver<()>),
    None,
}

thread_local! {
    static REGISTRATION: Cell<Registration> = const { Cell::new(Registration::Idle) };
}

fn step(event: Event) -> Action {
    use Registration::{Active, Closing, Idle};
    let current = match REGISTRATION.take() {
        Active { ref finished, .. } | Closing(ref finished)
            if matches!(event, Event::Open { .. }) && !matches!(finished.try_recv(), Err(mpsc::TryRecvError::Empty)) => Idle,
        state => state,
    };
    let (next, action) = match (current, event) {
        (Idle, Event::Open { vm, close, finished }) => (Active { vm, close, finished }, Action::Start),
        (Active { vm, close, finished }, Event::Close(owner)) if owner == vm => (Closing(finished), Action::Release(close)),
        (Active { vm, close, finished }, Event::Reap(keep)) if Some(vm) != keep => (Closing(finished), Action::Release(close)),
        (Active { finished, .. } | Closing(finished), Event::Quit) => (Idle, Action::Wait(finished)),
        (state, _) => (state, Action::None),
    };
    REGISTRATION.set(next);
    action
}

pub(super) fn submit(vm: u64, req: HttpRequest, open: bool, done: Completer) -> JsResult<()> {
    if !open {
        let Action::Release(close) = step(Event::Close(vm)) else {
            return Err(JsError::runtime("No active MYOC Remote registration"));
        };
        return close.send(done).map_err(|_| JsError::runtime("MYOC Remote registration expired"));
    }
    let (close, released) = mpsc::channel();
    let (complete, finished) = mpsc::channel();
    if !matches!(step(Event::Open { vm, close, finished }), Action::Start) {
        return Err(JsError::runtime("MYOC Remote registration still in progress"));
    }
    std::thread::Builder::new().name("myoc-remote-registration".into()).spawn(move || {
        run(req, done, released);
        complete.send(()).ok();
    }).map_err(|e| JsError::runtime(e.to_string()))?;
    Ok(())
}

fn run(mut req: HttpRequest, done: Completer, released: Receiver<Completer>) {
    if !done.is_live() { return; }
    complete_http_response(run_native_request(&req, None), false, done);
    // Allow the VM's 120-second expiry callback to arrive before retiring the worker.
    let reply = match released.recv_timeout(Duration::from_secs(125)) {
        Ok(done) => Some(done),
        Err(mpsc::RecvTimeoutError::Disconnected) => None,
        Err(mpsc::RecvTimeoutError::Timeout) => return, // The server's two-minute limit has elapsed.
    };
    req.json = Some(serde_json::json!({"open": false}));
    let response = run_native_request(&req, None);
    if !response.as_ref().is_ok_and(|r| r.status().is_success()) {
        eprintln!("MYOC: could not close temporary MYOC Remote registration");
    }
    if let Some(done) = reply { complete_http_response(response, false, done); }
}

pub(in crate::plugin_host::services) fn reap(keep_vm: Option<u64>) {
    if let Action::Release(close) = step(Event::Reap(keep_vm)) { drop(close); }
}

pub(in crate::plugin_host) fn finish_quit() {
    // Only shutdown waits, and only for a bounded part of the network timeout.
    if let Action::Wait(finished) = step(Event::Quit)
        && matches!(finished.recv_timeout(Duration::from_secs(5)), Err(mpsc::RecvTimeoutError::Timeout))
    {
        eprintln!("MYOC: MYOC Remote registration cleanup timed out, awaiting server expiry");
    }
}
