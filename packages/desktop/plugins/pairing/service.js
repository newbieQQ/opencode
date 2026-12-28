// One queue across windows. No read may land between changing the service,
// starting it again and discovering the identity it actually attached.
const service = {};

service.create = function () {
    return { status: "open", issued: 0, restartEpoch: 0, relay: null, active: null, pending: [] };
};

function exec(s, job, step, args, timeout) {
    const attempt = ++s.issued;
    s.active = { call: job.call, request: job.request, attempt, step };
    return { type: "exec", attempt, args, timeout };
}

function advance(s, effects) {
    if (!s.active && s.pending.length) {
        effects.push(exec(s, s.pending.shift(), "reading", ["get", "relay"], 20));
    }
    return effects;
}

function parse(stdout) {
    try {
        const relay = JSON.parse(stdout);
        if (typeof relay.api !== "string" || typeof relay.enabled !== "boolean") return null;
        if (relay.hostname != null && typeof relay.hostname !== "string") return null;
        // Contract values omit null fields when sent back by the window VM.
        if (relay.hostname == null) delete relay.hostname;
        if (relay.pending != null && typeof relay.pending !== "string") return null;
        return relay;
    } catch {
        return null;
    }
}

service.step = function (s, e) {
    if (s.status === "disposed") {
        return e.type === "requested" ? [{ type: "reject", call: e.call, message: "Pairing stopped" }] : [];
    }
    if (e.type === "disposed") {
        const jobs = s.active ? [s.active, ...s.pending] : s.pending;
        s.status = "disposed";
        s.active = null;
        s.pending = [];
        return jobs.map((job) => ({ type: "reject", call: job.call, message: "Pairing stopped" }));
    }
    if (e.type === "requested") {
        s.pending.push({ call: e.call, request: e.request });
        return advance(s, []);
    }
    const job = s.active;
    if (!job || job.attempt !== e.attempt) return [];
    const request = job.request;
    s.active = null;
    function finish(error) {
        if (job.step !== "reading") s.restartEpoch += 1;
        const result = error ? { type: "reject", call: job.call, message: error }
            : { type: "resolve", call: job.call, value: s.relay };
        return advance(s, [result]);
    }
    if (e.type === "failed") {
        if (job.step !== "reading") s.relay = null;
        return finish(e.message);
    }
    if (job.step === "setting" || job.step === "starting") {
        if (job.step === "setting" && !request.reset) {
            return [exec(s, job, "starting", ["start"], 60)];
        }
        return [exec(s, job, "refreshing", ["get", "relay"], 20)];
    }
    const relay = parse(e.stdout);
    s.relay = relay;
    if (!relay) return finish("Invalid service configuration");
    if (request.kind === "get-remote") return finish();
    if (job.step === "refreshing") {
        return finish(relay.api === request.api ? null : "Relay changed");
    }
    if (request.kind === "set-relay") {
        if (request.reset) {
            if (relay.external || relay.api !== request.api || relay.enabled || (relay.hostname || relay.pending) !== request.reset) {
                return finish("Tunnel identity changed");
            }
            return [exec(s, job, "setting", ["set", "relay", request.api, `reset:${request.reset}`], 60)];
        }
        if (relay.api === request.api && !relay.external) return finish();
        // A different window may have enabled access after the confirmation was shown.
        if (relay.api !== request.previous.api || relay.external !== request.previous.external ||
            (relay.enabled && !request.previous.enabled)) return finish("Relay changed");
        s.restartEpoch += 1;
        return [exec(s, job, "setting", ["set", "relay", request.api], 60)];
    }
    if (relay.api !== request.api || relay.external !== request.previous.external) return finish("Relay changed");
    if (!request.restart && relay.enabled === request.enabled) return finish();
    if (request.enabled && (relay.identityError || relay.hostname !== request.previous.hostname ||
        relay.pending !== request.previous.pending)) return finish("Tunnel identity changed");
    const args = request.enabled ? ["set", "remote", "true", relay.api] : ["set", "remote", "false"];
    s.restartEpoch += 1;
    return [exec(s, job, "setting", args, 330)];
};

module.exports = service;
