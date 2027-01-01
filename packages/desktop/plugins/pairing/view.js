// Lazily loaded Settings > Pairing page view. Deferred until the user opens Settings > Pairing.

const ui = require("@opencode/ui");

// `text-13-regular` as the page's alerts draw it.
const ALERT = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 20,
    color: "status-danger",
    role: "alert",
    wrap: true,
});

function pairRow(v, disabled, ctrl) {
    const I18n = ctrl.I18n;
    return ui.settingsRow(
        { key: "pairing-device", id: "pairing", title: I18n.T("pair.title"), description: I18n.T("pair.description") },
        ui.button({
            key: "settings-pair-device",
            text: I18n.T("pair.open"),
            variant: "neutral",
            disabled,
            onPress: () => {
                ctrl.closeIfOpen();
                ctrl.dispatch({ type: "dialog.opened" });
            },
        })
    );
}

function render(v, ctrl) {
    const I18n = ctrl.I18n;
    const live = ctrl.live;
    const machine = ctrl.getMachine();
    // The page's state starts on its first draw, which already shows it as the app half's
    // first answers leave it: remote access reading, the display setting known.
    let s = ctrl.getState();
    if (!s) {
        task.delay(0, ctrl.ensure);
        const starting = machine.create(true);
        if (live.State() === "active") {
            starting.remote = { status: "loading", attempt: 0, waiting: false, failures: 0 };
            // The app half answers the display setting at once.
            starting.screen = { status: "ready", enabled: ctrl.api().screenActive === true };
        }
        s = starting;
    }
    const view = machine.page(s);
    const rows = [];
    const relay = s.relay;
    const switching = s.selection.status === "switching";
    const locked = switching || s.restarting || s.remote.status === "changing" || s.remote.status === "loading";
    const description = !relay ? I18n.T(view.remoteError ? "remote.error" : "relay.loading")
        : relay.external ? `${I18n.T("relay.external")} · ${relay.api}` : relay.managed ? relay.api : I18n.T("relay.direct");
    rows.push(ui.settingsRow({ key: "relay-method", id: "settings-relay", title: I18n.T("relay.title"), description },
        !relay ? ui.spacer() : ui.tabs({
            key: "relay-options", variant: "pill",
            size: ctrl.Layout.Narrow() ? "small" : "normal",
            items: [
                { id: "official", label: I18n.T("relay.official"), disabled: locked },
                { id: "hosted", label: I18n.T("relay.hosted"), disabled: locked },
            ],
            value: relay.api !== ctrl.official ? "hosted" : "official",
            onChange: (event) => {
                if (locked || !relay) return;
                if (event.value === "official") ctrl.select(ctrl.official);
                if (event.value === "hosted") ctrl.manage();
            },
        })
    ));
    if (relay && relay.api !== ctrl.official) {
        rows.push(ui.settingsRow({ key: "relay-account", id: "settings-relay-account", title: "MYOC Remote" }, ui.button({
            key: "relay-manage", text: I18n.T("relay.manage"), variant: "neutral", disabled: locked,
            onPress: ctrl.manage,
        })));
    }
    if (relay?.managed && (relay.hostname || relay.pending)) {
        rows.push(ui.settingsRow({ key: "relay-identity", title: relay.hostname || relay.pending,
            description: I18n.T(relay.enabled ? "relay.resetOff" : "relay.resetHint") }, ui.button({
            key: "relay-reset", text: I18n.T("relay.reset"), variant: "neutral", disabled: locked || relay.enabled,
            onPress: ctrl.reset,
        })));
    }
    rows.push(pairRow(v, view.pairDisabled, ctrl));
    if (view.mainActive) {
        rows.push(
            ui.settingsRow(
                {
                    key: "pairing-access",
                    id: "settings-remote-access",
                    title: I18n.T("remote.title"),
                    description: I18n.T("remote.description"),
                },
                ui.switch({
                    key: "remote-access-switch",
                    label: I18n.T("remote.title"),
                    checked: view.remoteChecked,
                    disabled: view.remoteDisabled,
                    onChange: (event) => {
                        ctrl.dispatch({ type: "toggled", enabled: event.checked === true });
                    },
                })
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    key: "pairing-screen",
                    id: "settings-keep-screen-active",
                    title: I18n.T("screenActive.title"),
                    description: I18n.T("screenActive.description"),
                },
                ui.switch({
                    key: "keep-screen-active-switch",
                    label: I18n.T("screenActive.title"),
                    checked: view.screenChecked,
                    disabled: view.screenDisabled,
                    onChange: (event) => {
                        ctrl.dispatch({ type: "screen.toggled", enabled: event.checked === true });
                    },
                })
            )
        );
    }
    const section = [ui.settingsList({ key: "pairing-list" }, rows)];
    if (view.remoteError || s.selection.status === "failed" || relay?.identityError) {
        section.push(ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
            ui.text(s.remote.error || I18n.T(relay?.identityError ? "relay.identity" : "remote.error"), ALERT),
            ui.button({ key: "relay-retry", text: I18n.T("retry"), variant: "ghost", size: "small",
                onPress: () => ctrl.dispatch({ type: "remote.retry" }) }),
        ]));
    }
    if (view.screenError) {
        section.push(
            ui.row({ gap: 8, align: "center", wrap: true }, [
                ui.text(I18n.T("screenActive.error"), ALERT),
                ui.button({
                    key: "pairing-screen-retry",
                    text: I18n.T("retry"),
                    variant: "ghost",
                    size: "small",
                    onPress: () => {
                        ctrl.dispatch({ type: "screen.retry" });
                    },
                }),
            ])
        );
    }
    if (view.unavailable) {
        section.push(ui.text(I18n.T("pair.unavailable"), ALERT));
    }
    return ui.col({ key: "pairing-section", w: "full", gap: 16 }, section);
}

module.exports = { render };
