// Lazily loaded controller for the Pairing plugin's window half: manages machine state,
// timers, app-half contract calls, local-server polling/watches, and copy-link state.
// Loaded on first Settings > Pairing render or dialog dismissal so startup only parses `init.js`.

let _machine = null;
function getMachine() {
    return _machine || (_machine = require("./machine.js"));
}
let _copy = null;
function getCopy() {
    return _copy || (_copy = require("./copy.js"));
}
let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}
let _dialog = null;
function getDialog() {
    return _dialog || (_dialog = require("./dialog.js"));
}

const OFFICIAL = "https://opentunnel.xyz";

// The local service publishes one private route label under its active SDK identity.
function remoteAddress(urls, relay) {
    if (!Array.isArray(urls) || !relay?.hostname) {
        return null;
    }
    for (const url of urls) {
        if (typeof url === "string") {
            const m = url.match(/^https:\/\/([a-z0-9-]+)\.([a-z0-9.-]+)\/?$/i);
            if (m && m[2].toLowerCase() === relay.hostname.toLowerCase()) {
                return `https://${m[1]}.${m[2]}`;
            }
        }
    }
    return null;
}

// Positive OS PID reported by `GET /api/info` (0 means a runtime with no process identity).
function serverPid(info) {
    return info && typeof info.pid === "number" && info.pid > 0 ? info.pid : null;
}

function create(deps) {
    const {
        I18n,
        Dialog,
        Commands,
        Toast,
        Server,
        Servers,
        System,
        Qr,
        live,
        rev,
        addressStore,
        addressEditor,
    } = deps;
    const uiState = { editing: false, invalid: false, lastKind: "" };

    function savedAddress() {
        const v = addressStore.Get();
        return v && typeof v.url === "string" && v.url.length > 0 ? v : null;
    }

    const addressChanged = addressStore.Changed.Connect(() => {
        if (state) dispatch({ type: "address.changed", address: savedAddress() });
    });

    function api() {
        if (live.State() !== "active") {
            return null;
        }
        return live.Get();
    }

    // The page's state, made when the page first draws, as Desktop's page mounts.
    let state = null;
    let hosted = null;
    function provider() {
        if (!hosted) hosted = require("./hosted.js").create(deps, () => {
            if (state.relay?.managed) dispatch({ type: "account.changed" });
        });
        return hosted;
    }
    let copyState = null;

    function getCopyState() {
        if (copyState === null) {
            copyState = getCopy().create();
        }
        return copyState;
    }
    // Each attempt's timer, and the app half call it waits on with the event its answer makes.
    const timers = {};
    const calls = {};
    let copyTimer = null;
    let ticker = null;
    let tickerGen = 0;
    let main = "";
    let syncedService = false;
    let lastRemote = null;
    let checkGen = 1;
    let checkInFlightGen = 0;
    let connectedSub = null;
    let serversSub = null;
    let dialogSeenOpen = false;
    let lastLocalHealthy = null;
    let lastLocalSig = null;

    function cancel(handle) {
        if (handle != null) {
            try {
                task.cancel(handle);
            } catch {
                // Already finished or currently running.
            }
        }
    }

    function collect() {
        const a = api();
        if (!a) {
            return;
        }
        for (const attempt of Object.keys(calls)) {
            const c = calls[attempt];
            if (!c) continue;
            const result = a.results[String(c.call)];
            if (result) {
                delete calls[attempt];
                dispatch(c.answer(result));
            }
        }
    }

    // Mirrors the app half's remote-access restart state so every window drops stale codes
    // immediately and waits until `service set remote` + `service start` finish.
    function syncService() {
        if (!state) {
            return;
        }
        const a = api();
        if (!a) {
            syncedService = false;
            lastRemote = null;
            return;
        }
        const initial = !syncedService;
        syncedService = true;
        const restarting = a.restarting === true;
        const enabling = a.enabling === true;
        const epoch = typeof a.restartEpoch === "number" ? a.restartEpoch : 0;
        const remote = typeof a.remote === "boolean" ? a.remote : null;
        const relay = a.relay;
        if (relay && ["api", "external", "enabled", "hostname", "pending", "identityError"].some((k) => state.relay?.[k] !== relay[k])) {
            dispatch({ type: "relay.loaded", relay: { ...relay, managed: relay.api !== OFFICIAL && !relay.external } });
        }
        if (
            state.restarting === restarting &&
            state.restartingEnabling === enabling &&
            state.restartEpoch === epoch &&
            lastRemote === remote
        ) {
            return;
        }
        lastRemote = remote;
        dispatch({ type: "service.changed", initial, restarting, enabling, epoch, remote });
    }

    // Asks the app half; `answer` turns its result into the machine's event. A missing app half
    // answers as a failure at once.
    function ask(attempt, kind, payload, answer) {
        const a = api();
        if (!a) {
            dispatch(answer({ error: I18n.T("common.requestFailed") }));
            return;
        }
        calls[attempt] = { call: a.request(kind, payload), answer };
        syncService();
        collect();
    }

    function timer(attempt, seconds, event) {
        timers[attempt] = task.delay(seconds, () => {
            delete timers[attempt];
            delete calls[attempt];
            dispatch(event);
        });
    }

    // The host's answer when the app has no server of its own: pairing can't work at all, so the
    // dialog says so instead of polling for a tunnel.
    const NO_LOCAL_SERVER = "This app has no local server";

    async function serverRequest(method, path, options) {
        const answer = options
            ? await Server.RequestAsync(method, path, null, options)
            : await Server.RequestAsync(method, path);
        if (answer && !answer.ok && answer.error === NO_LOCAL_SERVER) {
            return [null, true, 0];
        }
        const status = answer && typeof answer.status === "number" ? answer.status : 0;
        if (!answer || !answer.ok || !answer.json || typeof answer.json !== "object") {
            return [null, false, status];
        }
        const json = answer.json;
        return [json.data && typeof json.data === "object" ? json.data : json, false, status];
    }

    // Explicit timeout routes through `plugin_request` without 503 retry backoff so stopping or
    // starting responses invalidate a stale QR code immediately instead of blocking.
    function serverInfo(timeout) {
        return serverRequest("GET", "local:/api/info", { timeout: Math.max(1, Math.min(timeout, 10)) });
    }

    function disconnect(handle) {
        if (handle != null && typeof handle.Disconnect === "function") {
            handle.Disconnect();
        }
    }

    function stopWatch() {
        const c = connectedSub;
        const s = serversSub;
        connectedSub = null;
        serversSub = null;
        lastLocalHealthy = null;
        lastLocalSig = null;
        disconnect(c);
        disconnect(s);
    }

    // Reconciles local state when the host replaced or closed the dialog without firing `onDismiss`.
    function closeIfDismissed() {
        if (!state || state.dialog.status === "closed") {
            stopWatch();
            return true;
        }
        if (Dialog.IsOpen("pair")) {
            dialogSeenOpen = true;
            return false;
        }
        stopWatch();
        uiState.editing = false;
        uiState.invalid = false;
        dispatch({ type: "dialog.closed" });
        if (copyState !== null && copyState.status !== "idle") {
            dispatchCopy({ type: "reset" });
        }
        return true;
    }

    // Before the host drains the queued `Dialog.Open` request after `onPress`, `Dialog.IsOpen` can
    // still report false for an immediate microtask rejection (e.g. `NO_LOCAL_SERVER`).
    function closeIfDismissedAfterOpen() {
        if (Dialog.IsOpen("pair")) {
            dialogSeenOpen = true;
            return false;
        }
        return dialogSeenOpen ? closeIfDismissed() : false;
    }

    function checkServer() {
        if (!state) {
            return;
        }
        const gen = checkGen;
        if (checkInFlightGen === gen) {
            return;
        }
        const d = state.dialog;
        if (d.status !== "ready" && d.status !== "code") {
            return;
        }
        const code = d.status === "ready" ? d.code : null;
        const attempt = d.status === "code" ? d.attempt : null;
        const expectedPid = d.pid ?? null;
        const expectedTunnel = state.address == null ? d.address : null;
        checkInFlightGen = gen;
        task.spawn(async () => {
            try {
                const [info, noServer] = await serverInfo(3);
                if (gen !== checkGen || !state) {
                    return;
                }
                const cur = state.dialog;
                if (
                    code != null
                        ? cur.status !== "ready" || cur.code !== code
                        : cur.status !== "code" || cur.attempt !== attempt
                ) {
                    return;
                }
                if (closeIfDismissed()) {
                    return;
                }
                if (noServer) {
                    dispatch({ type: "server.changed", available: false });
                    return;
                }
                if (!info) {
                    dispatch({ type: "service.restarted", pid: null, delayed: true });
                    return;
                }
                const pid = serverPid(info);
                const tunnel = remoteAddress(info.urls, state.relay);
                if (
                    (expectedPid != null && pid != null && pid !== expectedPid) ||
                    (expectedTunnel != null && tunnel !== expectedTunnel)
                ) {
                    dispatch({ type: "service.restarted", pid, delayed: false });
                }
            } finally {
                if (checkInFlightGen === gen) {
                    checkInFlightGen = 0;
                }
            }
        });
    }

    function snapshotLocal() {
        const health = Servers.Health("local");
        const ep = Servers.Endpoint("local");
        const healthy = health != null ? health.healthy === true : null;
        const checking = health != null ? health.checking === true : false;
        const url = ep && typeof ep.url === "string" ? ep.url : null;
        return { healthy, checking, sig: `${healthy}|${checking}|${url}` };
    }

    function needsWatch(status) {
        return !["closed", "blocked", "confirm", "failed", "code-error", "unavailable"].includes(status);
    }

    function ensureWatch() {
        if (connectedSub != null && serversSub != null) {
            return;
        }
        stopWatch();
        const snap = snapshotLocal();
        lastLocalHealthy = snap.healthy;
        lastLocalSig = snap.sig;
        connectedSub = Server.Connected.Connect((up) => {
            if (closeIfDismissed() || Servers.Current() !== "local") {
                return;
            }
            if (!up) {
                dispatch({ type: "service.restarted", pid: null, delayed: true });
            } else {
                checkServer();
            }
        });
        serversSub = Servers.Changed.Connect(() => {
            if (closeIfDismissed()) {
                return;
            }
            const next = snapshotLocal();
            const prevHealthy = lastLocalHealthy;
            const prevSig = lastLocalSig;
            lastLocalHealthy = next.healthy;
            lastLocalSig = next.sig;
            if (next.sig === prevSig) {
                return;
            }
            if (prevHealthy === true && (next.healthy === false || next.checking)) {
                dispatch({ type: "service.restarted", pid: null, delayed: true });
                return;
            }
            if (state.dialog.status === "ready" || state.dialog.status === "code") {
                checkServer();
            }
        });
    }

    function run(effect) {
        const t = effect.type;
        const attempt = effect.attempt;
        if (t === "abort") {
            hosted?.release(attempt);
            cancel(timers[attempt]);
            delete timers[attempt];
            delete calls[attempt];
        } else if (t === "open-dialog") {
            dialogSeenOpen = false;
            Dialog.Open("pair");
        } else if (t === "store-address") {
            addressStore.Set(effect.address ?? { url: null });
        } else if (t === "wait") {
            const kind = effect.kind;
            if (kind === "tunnel" || kind === "server") {
                timers[attempt] = task.delay(effect.delay, () => {
                    delete timers[attempt];
                    delete calls[attempt];
                    if (closeIfDismissed()) {
                        return;
                    }
                    dispatch({ type: "wait.ended", kind, attempt });
                });
            } else {
                timer(attempt, effect.delay, { type: "wait.ended", kind, attempt });
            }
        } else if (t === "read-remote") {
            timer(attempt, effect.timeout, { type: "read.done", attempt });
            ask(attempt, "remote", null, (r) => ({
                type: "read.done",
                attempt,
                enabled: r.error ? null : r.value.enabled,
                error: r.error === "relay.upgrade" ? I18n.T("relay.upgrade") : null,
            }));
        } else if (t === "set-relay") {
            timer(attempt, 170, { type: "relay.selected", attempt, ok: false });
            ask(attempt, "setRelay", { api: effect.api, previous: effect.previous, reset: effect.reset }, (r) => ({
                type: "relay.selected", attempt, ok: !r.error, enabled: r.value?.enabled,
            }));
        } else if (t === "set-remote") {
            timer(attempt, effect.timeout, { type: "change.done", attempt, ok: false });
            task.spawn(async () => {
                if (effect.enabled && effect.pairing) {
                    const [info, noServer] = await serverInfo(5);
                    if (!timers[attempt] || closeIfDismissedAfterOpen()) return;
                    if (noServer || !info) {
                        dispatch({ type: "change.done", attempt, ok: false });
                        return;
                    }
                }
                if (effect.enabled && effect.relay.managed) {
                    const error = await provider().check(attempt, effect.relay, true);
                    if (!timers[attempt] || (effect.pairing && closeIfDismissedAfterOpen())) return;
                    if (error) {
                        dispatch({ type: "change.done", attempt, ok: false, error });
                        return;
                    }
                }
                if (!timers[attempt]) return;
                dispatch({ type: "change.committed", attempt });
                ask(attempt, "setRemote", { relay: effect.relay, enabled: effect.enabled, restart: effect.restart },
                    (r) => ({ type: "change.done", attempt, ok: r.error == null }));
            });
        } else if (t === "read-screen") {
            const a = api();
            dispatch({
                type: "screen.read.done",
                attempt,
                enabled: a ? a.screenActive === true : null,
            });
        } else if (t === "set-screen") {
            timer(attempt, effect.timeout, { type: "screen.change.done", attempt, ok: false });
            ask(attempt, "setScreen", { enabled: effect.enabled }, (r) => ({
                type: "screen.change.done",
                attempt,
                ok: r.error == null,
            }));
        } else if (t === "poll-tunnel") {
            timer(attempt, effect.timeout, { type: "tunnel.missing", attempt });
            task.spawn(async () => {
                const [info, noServer] = await serverInfo(effect.timeout);
                syncService();
                if (!timers[attempt] || closeIfDismissedAfterOpen()) {
                    return;
                }
                const tunnel = info ? remoteAddress(info.urls, state.relay) : null;
                if (noServer) {
                    dispatch({ type: "server.changed", available: false });
                } else if (!tunnel && info?.urls?.some((url) => typeof url === "string" && url.startsWith("https://"))) {
                    dispatch({ type: "pair.blocked", attempt, message: "relay.mismatch" });
                } else {
                    dispatch(
                        tunnel
                            ? { type: "tunnel.found", attempt, tunnel, pid: serverPid(info) }
                            : { type: "tunnel.missing", attempt, alive: info != null }
                    );
                }
            });
        } else if (t === "poll-server") {
            timer(attempt, effect.timeout, { type: "server.missing", attempt });
            task.spawn(async () => {
                const [info, noServer] = await serverInfo(effect.timeout);
                syncService();
                if (!timers[attempt] || closeIfDismissedAfterOpen()) {
                    return;
                }
                if (noServer) {
                    dispatch({ type: "server.changed", available: false });
                } else {
                    dispatch(
                        info
                            ? { type: "server.ready", attempt, pid: serverPid(info) }
                            : { type: "server.missing", attempt }
                    );
                }
            });
        } else if (t === "check-address") {
            timer(attempt, getMachine().REMOTE_READ_TIMEOUT, { type: "code.failed", attempt });
            ask(attempt, "remote", null, (result) => ({ type: "address.checked", attempt, ok: !result.error }));
        } else if (t === "fetch-code") {
            // Managed pairing can wait for the close POST and then read tunnel status (25s each).
            timer(attempt, effect.timeout + (state.relay?.managed ? 55 : 0), { type: "code.failed", attempt });
            const expectedPid = effect.pid ?? null;
            const expectedTunnel = effect.tunnel ? effect.address : null;
            const probeTimeout = Math.min(effect.timeout, 5);
            task.spawn(async () => {
                if (expectedTunnel && state.relay?.managed) {
                    const error = await provider().check(attempt, state.relay, false);
                    if (!timers[attempt] || closeIfDismissedAfterOpen()) return;
                    if (error) {
                        dispatch({ type: "pair.blocked", attempt, error });
                        return;
                    }
                }
                let pidBefore = expectedPid;
                if (pidBefore == null) {
                    const [infoBefore, noServerBefore] = await serverInfo(probeTimeout);
                    syncService();
                    if (!timers[attempt] || closeIfDismissedAfterOpen()) {
                        return;
                    }
                    if (noServerBefore) {
                        dispatch({ type: "server.changed", available: false });
                        return;
                    }
                    if (!infoBefore) {
                        dispatch({ type: "code.stale", attempt, pid: null });
                        return;
                    }
                    pidBefore = serverPid(infoBefore);
                }
                const [pairing, noServer, status] = await serverRequest("POST", "local:/api/pair");
                syncService();
                if (!timers[attempt] || closeIfDismissedAfterOpen()) {
                    return;
                }
                if (noServer) {
                    dispatch({ type: "server.changed", available: false });
                    return;
                }
                if (!pairing || typeof pairing.code !== "string") {
                    if (status === 503 || status === 0) {
                        dispatch({ type: "code.stale", attempt, pid: null });
                    } else {
                        dispatch({ type: "code.failed", attempt });
                    }
                    return;
                }
                const [infoAfter, noServerAfter] = await serverInfo(probeTimeout);
                syncService();
                if (!timers[attempt] || closeIfDismissedAfterOpen()) {
                    return;
                }
                if (noServerAfter) {
                    dispatch({ type: "server.changed", available: false });
                    return;
                }
                const pidAfter = serverPid(infoAfter);
                const tunnelAfter = infoAfter ? remoteAddress(infoAfter.urls, state.relay) : null;
                if (
                    !infoAfter ||
                    (pidBefore != null && pidAfter != null && pidBefore !== pidAfter) ||
                    (expectedTunnel != null && tunnelAfter !== expectedTunnel)
                ) {
                    dispatch({ type: "code.stale", attempt, pid: infoAfter ? pidAfter : null });
                    return;
                }
                dispatch({
                    type: "code.loaded",
                    attempt,
                    code: pairing.code,
                    expiresIn: typeof pairing.expires_in === "number" ? pairing.expires_in : 300,
                    now: System.Now(),
                    pid: pidAfter ?? pidBefore,
                });
            });
        }
    }

    // The countdown is the dialog's only clock: it ticks while a code shows.
    function clock() {
        const ready = state != null && state.dialog.status === "ready";
        if (ready && ticker == null) {
            tickerGen += 1;
            const gen = tickerGen;
            let ticks = 0;
            ticker = task.spawn(async () => {
                while (true) {
                    await task.wait(1);
                    if (gen !== tickerGen || closeIfDismissed()) {
                        return;
                    }
                    dispatch({ type: "tick", now: System.Now() });
                    if (gen !== tickerGen) {
                        return;
                    }
                    ticks += 1;
                    if (ticks % getMachine().ALIVE_CHECK_INTERVAL === 0) {
                        checkServer();
                    }
                }
            });
        } else if (!ready && ticker != null) {
            tickerGen += 1;
            const h = ticker;
            ticker = null;
            cancel(h);
        }
    }

    const queue = [];
    let draining = false;
    function dispatch(event) {
        // A press can land before the deferred first draw made the state.
        if (!state) {
            ensure();
        }
        queue.push(event);
        if (draining) {
            return;
        }
        const wasWatching = needsWatch(state.dialog.status);
        const wasReady = state.dialog.status === "ready";
        draining = true;
        try {
            while (queue.length > 0) {
                for (const effect of getMachine().step(state, queue.shift())) {
                    run(effect);
                }
            }
        } finally {
            draining = false;
        }
        if (wasReady && state.dialog.status !== "ready" && copyState !== null && copyState.status !== "idle") {
            dispatchCopy({ type: "reset" });
        }
        const status = state.dialog.status;
        if (needsWatch(status)) {
            ensureWatch();
        } else {
            if (hosted && state.remote.status !== "changing") {
                hosted.dispose();
                hosted = null;
            }
            if (status === "closed") {
                dialogSeenOpen = false;
            }
            if (wasWatching) {
                checkGen += 1;
            }
            stopWatch();
        }
        clock();
        rev.Fire();
    }

    function dispatchCopy(event) {
        const [nextState, effects] = getCopy().transition(getCopyState(), event);
        copyState = nextState;
        for (const effect of effects) {
            if (effect.type === "cancel-timer") {
                cancel(copyTimer);
                copyTimer = null;
            } else if (effect.type === "schedule-feedback") {
                const attempt = effect.attempt;
                copyTimer = task.delay(effect.delay, () => {
                    copyTimer = null;
                    dispatchCopy({ type: "feedback.ended", attempt });
                });
            } else if (effect.type === "write") {
                const attempt = effect.attempt;
                const url = effect.url;
                task.spawn(() => {
                    let ok = false;
                    try {
                        System.CopyText(url);
                        ok = true;
                    } catch {
                        ok = false;
                    }
                    dispatchCopy({ type: ok ? "copy.succeeded" : "copy.failed", attempt });
                });
            }
        }
        rev.Fire();
    }

    // Follows the app half through its generations, and its pending and inactive states.
    function follow() {
        const status = live.State();
        const key = status === "active" ? `active:${live.Generation()}` : status;
        if (key === main || !state) {
            return;
        }
        // A new value from the same app half (an answer landing) is no new generation.
        if (status === "active" && main.startsWith("active:")) {
            return;
        }
        main = key;
        if (status !== "active") {
            syncedService = false;
            lastRemote = null;
        }
        dispatch({ type: "main.changed", active: status === "active", pending: status === "pending" });
    }

    function ensure() {
        if (state) {
            return;
        }
        state = getMachine().create(true, savedAddress());
        follow();
        syncService();
        rev.Fire();
    }

    const ctrl = {
        I18n,
        Dialog,
        System,
        Qr,
        live,
        rev,
        Layout: deps.Layout,
        addressEditor,
        ui: uiState,
        api,
        official: OFFICIAL,
        manage() {
            if (!Commands.Run("myoc-remote-manager.manage", state.relay?.managed ? state.relay.api : "")) {
                Toast.Error(I18n.T("relay.server"), I18n.T("relay.unavailable"));
                return;
            }
            if (state.dialog.status !== "closed") {
                Dialog.Close();
                ctrl.onDismiss();
            }
        },
        async select(api) {
            ensure();
            const previous = state.relay;
            if (!previous || (previous.api === api && !previous.external)) return;
            if (previous.enabled && !(await Dialog.ConfirmAsync({
                title: I18n.T("relay.switch"), body: I18n.T("relay.warning", { api }),
                confirmLabel: I18n.T("relay.confirm"), cancelLabel: I18n.T("common.cancel"), destructive: true,
            }))) return;
            if (state.relay === previous) dispatch({ type: "relay.select", api });
        },
        async reset() {
            const relay = state.relay;
            const hostname = relay?.hostname || relay?.pending;
            if (!relay?.managed || relay.enabled || !hostname) return;
            const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("relay.reset"), body: I18n.T("relay.resetWarning", { hostname }),
                confirmLabel: I18n.T("relay.reset"), cancelLabel: I18n.T("common.cancel"), destructive: true,
            });
            if (confirmed && state.relay === relay) dispatch({ type: "relay.select", api: relay.api, reset: hostname });
        },
        settings() {
            Dialog.Close();
            ctrl.onDismiss();
            deps.Layout.OpenSettings("pairing");
        },
        getState() {
            return state;
        },
        getMachine,
        copyView(url) {
            return getCopy().view(getCopyState(), url);
        },
        markDialogSeenOpen() {
            dialogSeenOpen = true;
        },
        closeIfDismissed,
        closeIfOpen() {
            if (state && state.dialog.status !== "closed") {
                closeIfDismissed();
            }
        },
        dispatch,
        dispatchCopy,
        ensure,
        onLiveChanged() {
            follow();
            syncService();
            collect();
        },
        onEditorChanged() {
            if (uiState.invalid) {
                uiState.invalid = false;
            }
        },
        onDismiss() {
            uiState.editing = false;
            uiState.invalid = false;
            dispatch({ type: "dialog.closed" });
            dispatchCopy({ type: "reset" });
        },
        renderPage(v) {
            return getView().render(v, ctrl);
        },
        renderDialog(v) {
            if (!state) {
                return null;
            }
            return getDialog().render(v, ctrl);
        },
        dispose() {
            addressChanged.Disconnect();
            for (const timer of Object.values(timers)) cancel(timer);
            hosted?.dispose();
            checkGen += 1;
            stopWatch();
            tickerGen += 1;
            cancel(ticker);
            ticker = null;
            cancel(copyTimer);
            copyTimer = null;
        },
    };
    return ctrl;
}

module.exports = { create };
