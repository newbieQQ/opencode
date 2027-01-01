// Request IDs cross the VM boundary synchronously. The asynchronous result is
// published by MYOC Remote, which owns the credentials and the one-use registration.
function create({ Contracts, Commands, I18n }, invalidate) {
    const live = Contracts.Use("myoc-remote-manager.service");
    const account = Contracts.Use("myoc-remote-manager.account");
    let state = { phase: "idle" };
    let version = null;

    function release(attempt) {
        if (state.phase === "idle" || state.attempt !== attempt) return;
        const current = state;
        state = { phase: "idle" };
        if (current.id != null) live.Get()?.release(current.id);
        if (current.resolve) current.resolve("cancelled");
    }

    function collect() {
        const service = live.Get();
        const currentAccount = account.Get();
        if (version != null && (!service || currentAccount?.version !== version)) {
            version = null;
            release(state.attempt);
            invalidate();
            return;
        }
        if (state.phase === "waking") {
            if (!service || !currentAccount) return;
            const id = service.request(state.input);
            // Keep listening. Closing publishes its result even if the first dialog went away.
            if (id === "closing") {
                version = currentAccount.version;
                return;
            }
            if (id != null) {
                version = currentAccount.version;
                state = { ...state, phase: "checking", id };
                // A local sign-in error can be published before request returns its ID.
                collect();
                return;
            }
            const resolve = state.resolve;
            state = { phase: "idle" };
            resolve(I18n.T("relay.check"));
            return;
        }
        const result = service?.result;
        if (state.phase !== "checking" || (service && (!result || result.id < state.id))) return;
        const current = state;
        const error = result?.id === current.id ? result.error : I18n.T("relay.unavailable");
        state = !error && result.registration ? { phase: "open", id: current.id, attempt: current.attempt } : { phase: "idle" };
        current.resolve(error);
    }

    const connection = live.Changed.Connect(collect);
    const changes = account.Changed.Connect(collect);
    function check(attempt, relay, register) {
        if (state.phase !== "idle") return Promise.resolve(I18n.T("relay.check"));
        if ((!account.Get() || !live.Get()) && !Commands.Run("myoc-remote-manager.wake")) return Promise.resolve(I18n.T("relay.unavailable"));
        return new Promise((resolve) => {
            const hostname = relay.hostname || relay.pending;
            state = { phase: "waking", attempt, resolve, input: { api: relay.api, hostname, register } };
            collect();
        });
    }

    return {
        check,
        release,
        dispose() {
            changes.Disconnect();
            connection.Disconnect();
            release(state.attempt);
        },
    };
}

module.exports = { create };
