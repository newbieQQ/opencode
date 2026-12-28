// Lazily loaded Pair a device dialog (QR code, countdown, address editor, and retry states).
// Deferred until the user opens the Pair a device dialog.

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
const ALERT_CENTER = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 20,
    color: "status-danger",
    role: "alert",
    wrap: true,
    textAlign: "center",
});

// Validates a user-typed pairing address (`packages/gui-plugins/src/pairing/remote.ts::parseAddress`,
// `opencode#67733`): HTTPS only, no username/password/query/fragment, trailing slashes stripped.
// Empty string returns `{ address: null }` (return to remote access); invalid returns `null`.
function parseAddress(value) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed === "") {
        return { address: null };
    }
    if (/[\s?#]/.test(trimmed)) {
        return null;
    }
    const m = trimmed.match(/^https:\/\/([^/]+)(\/.*)?$/i);
    if (!m) {
        return null;
    }
    const authority = m[1];
    const path = m[2] || "";
    if (!authority || authority.includes("@")) {
        return null;
    }
    let host = "";
    let port = "";
    if (authority.startsWith("[")) {
        const end = authority.indexOf("]");
        if (end <= 1) {
            return null;
        }
        host = authority.slice(0, end + 1).toLowerCase();
        const rest = authority.slice(end + 1);
        if (rest !== "") {
            if (!/^:\d+$/.test(rest)) {
                return null;
            }
            const num = Number(rest.slice(1));
            if (num < 1 || num > 65535) {
                return null;
            }
            port = num === 443 ? "" : `:${num}`;
        }
    } else {
        const idx = authority.lastIndexOf(":");
        let rawHost = authority;
        if (idx !== -1) {
            const rawPort = authority.slice(idx + 1);
            if (!/^\d+$/.test(rawPort)) {
                return null;
            }
            const num = Number(rawPort);
            if (num < 1 || num > 65535) {
                return null;
            }
            rawHost = authority.slice(0, idx);
            port = num === 443 ? "" : `:${num}`;
        }
        if (!rawHost || /[^a-zA-Z0-9.-]/.test(rawHost) || rawHost.startsWith(".") || rawHost.endsWith(".") || rawHost.includes("..")) {
            return null;
        }
        host = rawHost.toLowerCase();
    }
    const cleanPath = path.replace(/\/+$/, "");
    return { address: `https://${host}${port}${cleanPath}` };
}

function countdown(seconds) {
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function render(v, ctrl) {
    const s = ctrl.getState();
    if (!s) {
        return null;
    }
    const { I18n, Dialog, System, Qr, rev, addressEditor } = ctrl;
    const uiState = ctrl.ui;
    const machine = ctrl.getMachine();
    const narrow = ctrl.Layout.Narrow();
    const size = narrow ? 200 : 320;
    function frame(props, children) {
        return ui.col({
            key: "pairing-qr-frame", w: "full", h: size + (narrow ? 24 : 48), radius: 6,
            fill: "surface-1", pad: narrow ? 12 : 24, gap: 8, center: true, ...props,
        }, children);
    }

    function close() {
        uiState.editing = false;
        uiState.invalid = false;
        Dialog.Close();
        ctrl.dispatch({ type: "dialog.closed" });
        ctrl.dispatchCopy({ type: "reset" });
    }

    function openEditor() {
        const state = ctrl.getState();
        addressEditor.SetText((state && state.address) || "");
        uiState.invalid = false;
        uiState.editing = true;
        addressEditor.Focus();
        rev.Fire();
    }

    function saveAddress() {
        if (ctrl.closeIfDismissed()) {
            return;
        }
        const parsed = parseAddress(addressEditor.Text());
        if (!parsed) {
            uiState.invalid = true;
            rev.Fire();
            return;
        }
        uiState.editing = false;
        uiState.invalid = false;
        ctrl.dispatchCopy({ type: "reset" });
        ctrl.dispatch({ type: "address.saved", address: parsed.address });
    }

    const d = s.dialog;
    if (d.status !== "closed") {
        ctrl.markDialogSeenOpen();
    }
    const loading = d.status === "code" || d.status === "waiting" || d.status === "restarting" || d.status === "opening";
    const setup = d.status === "turning-on" || d.status === "tunnel";
    const kind = loading ? "loading" : setup ? "setup" : d.status;
    // Another phase of the dialog, such as Try again setting up remote access, leaves the editor.
    if (kind !== uiState.lastKind) {
        uiState.lastKind = kind;
        uiState.editing = false;
        uiState.invalid = false;
    }
    function refreshBtn(disabled) {
        return ui.button({
            key: "pairing-refresh",
            text: I18n.T("refresh"),
            variant: "ghost",
            disabled,
            onPress: () => {
                if (ctrl.closeIfDismissed()) {
                    return;
                }
                ctrl.dispatchCopy({ type: "reset" });
                ctrl.dispatch({ type: "code.refresh" });
            },
        });
    }
    function addressEditorView() {
        const items = [
            ui.field({
                key: "pairing-address-input",
                editor: addressEditor,
                w: "full",
                dir: "ltr",
                size: "large",
                label: I18n.T("address.label"),
                placeholder: I18n.T("address.placeholder"),
                invalid: uiState.invalid,
                onSubmit: saveAddress,
            }),
        ];
        if (uiState.invalid) {
            items.push(
                ui.text(I18n.T("address.invalid"), {
                    key: "pairing-address-error",
                    size: 12,
                    weight: "regular",
                    lineHeight: 16,
                    color: "status-danger",
                    role: "alert",
                    wrap: true,
                })
            );
        }
        items.push(
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.spacer(),
                ui.button({
                    key: "pairing-address-cancel",
                    text: I18n.T("common.cancel"),
                    variant: "ghost",
                    onPress: () => {
                        uiState.editing = false;
                        uiState.invalid = false;
                        rev.Fire();
                    },
                }),
                ui.button({
                    key: "pairing-address-save",
                    text: I18n.T("address.save"),
                    variant: "neutral",
                    onPress: saveAddress,
                }),
            ])
        );
        return ui.col({ key: "pairing-address-editor", w: "full", gap: 8 }, items);
    }
    function addressOption() {
        if (!s.relay || s.relay.managed) return [];
        return [ui.button({
            key: "pairing-use-address", text: I18n.T("address.use"), variant: "ghost",
            disabled: uiState.editing, onPress: openEditor,
        })];
    }
    const source = s.address ? `${I18n.T("relay.address")} · ${s.address}` : !s.relay ? I18n.T("relay.loading")
        : s.relay.api === ctrl.official ? I18n.T("relay.official") : `${I18n.T("relay.hosted")} · ${s.relay.api}`;
    const actions = [ui.text(source, { size: 13, weight: "medium", color: "text-chrome", grow: 1, minW: 0, truncate: true })];
    if (s.relay?.managed) actions.push(ui.button({
        key: "pairing-manage", text: I18n.T("relay.manage"), size: "small", variant: "ghost", onPress: ctrl.manage,
    }));
    actions.push(ui.iconButton({ key: "pairing-settings", icon: "settings-gear", label: I18n.T("title"),
        help: I18n.T("title"), size: "small", variant: "ghost", onPress: ctrl.settings }));
    const body = [ui.row({ key: "pairing-source", w: "full", gap: 8, align: "center" }, actions)];
    const url = d.status === "ready" ? d.url : null;
    const copyView = ctrl.copyView(url);
    if (d.status === "ready") {
        // The QR code carries the pairing address as `opencode pair --remote` / `--url` prints it,
        // {"code","urls"} JSON, which the app's scanner reads. Scanners expect dark modules on
        // a light quiet zone, so the code keeps black on white in every theme (`page.tsx`).
        const qr = Qr.Encode(JSON.stringify({ code: d.code, urls: [d.address] }));
        body.push(
            frame({ fill: "bg-base", role: "img", label: I18n.T("qr") }, [
                ui.box({ w: size, h: size, fill: ui.hex("#ffffff") }, [
                    ui.icon(qr.icon, { size, color: ui.hex("#000000") }),
                ]),
            ])
        );
        if (uiState.editing) {
            body.push(addressEditorView());
        } else {
            body.push(
                ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
                    // Desktop marks this countdown role="timer" (page.tsx), but Rune's bridge rejects that
                    // role until https://github.com/anomalyco/rune/pull/1089 is in the pin, and the dialog stopped
                    // drawing as a code arrived. Plain text until then: read, never announced as it ticks.
                    ui.text(I18n.T("expires", { time: countdown(machine.remaining(s, System.Now())) }), {
                        size: 12,
                        weight: "regular",
                        lineHeight: 16,
                        tabular: true,
                        color: "text-muted",
                    }),
                    ui.spacer(),
                    ui.row({ gap: 8, align: "center" }, [
                        ...s.relay?.managed ? [] : [ui.button({
                            key: "pairing-edit-address",
                            text: I18n.T("edit"),
                            variant: "ghost",
                            onPress: openEditor,
                        })],
                        refreshBtn(d.refreshing != null),
                        ui.button({
                            key: "pairing-copy-link",
                            text: I18n.T(copyView.label),
                            icon: copyView.icon,
                            variant: "neutral",
                            disabled: copyView.disabled,
                            onPress: () => {
                                ctrl.dispatchCopy({ type: "copy.requested", url: d.url });
                            },
                        }),
                    ]),
                ])
            );
        }
    } else if (d.status === "confirm") {
        body.push(frame({ gap: 12 }, [
            ui.icon("pair", { key: "pairing-icon", size: 28, color: "icon-weak" }),
            ui.text(I18n.T("relay.consent"), {
                key: "pairing-consent", size: 13, color: "text-chrome", wrap: true, textAlign: "center",
            }),
            ui.row({ key: "pairing-start", gap: 8, align: "center", wrap: true }, [
                ...addressOption(),
                ui.button({
                    key: "pairing-enable", text: I18n.T("relay.enable"), variant: "primary",
                    onPress: () => ctrl.dispatch({ type: "dialog.confirmed" }),
                }),
            ]),
        ]));
        if (uiState.editing) body.push(addressEditorView());
    } else if (loading || setup) {
        const inner = [ui.loader({ key: "pairing-progress", size: 20 })];
        if (setup) {
            inner.push(
                ui.text(I18n.T("setup.title"), {
                    key: "pairing-setup-title",
                    size: 13,
                    weight: "medium",
                    lineHeight: 16,
                    color: "text-chrome",
                    textAlign: "center",
                    wrap: true,
                })
            );
            inner.push(
                ui.text(I18n.T("setup.description"), {
                    key: "pairing-setup-description",
                    size: 12,
                    weight: "regular",
                    lineHeight: 16,
                    color: "text-muted",
                    textAlign: "center",
                    wrap: true,
                })
            );
        }
        body.push(frame({ role: "status" }, inner));
    } else if (d.status === "failed" || d.status === "blocked") {
        body.push(
            frame({ gap: 12 }, [
                ui.text(d.error || I18n.T(d.message || "setup.error"), ALERT_CENTER),
                // Remote access failed, so an address that already reaches this computer is the other way to pair.
                ui.row({ gap: 8, align: "center", wrap: true }, [
                    ...addressOption(),
                    ui.button({
                        key: "pairing-retry",
                        text: I18n.T("retry"),
                        variant: "neutral",
                        onPress: () => {
                            if (ctrl.closeIfDismissed()) {
                                return;
                            }
                            ctrl.dispatch({ type: "retry" });
                        },
                    }),
                ]),
            ])
        );
        if (uiState.editing) {
            body.push(addressEditorView());
        }
    } else if (d.status === "code-error") {
        // A failed code fetch hides the link, so the way to try again stays next to the error.
        body.push(
            ui.col({ w: "full", gap: 4, align: "center" }, [
                ui.text(I18n.T("error"), ALERT_CENTER),
                refreshBtn(false),
            ])
        );
    } else {
        body.push(frame({ gap: 12 }, [ui.text(I18n.T("pair.unavailable"), ALERT_CENTER)]));
    }
    if (copyView.error) {
        body.push(ui.text(I18n.T("copy.error"), ALERT));
    }
    return ui.col({ key: "pairing-dialog", w: "full", h: "full" }, [
        ui.row({ key: "pairing-dialog-header", w: "full", pad: 16 }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                ui.text(I18n.T("pair.title"), {
                    size: 15,
                    weight: "medium",
                    lineHeight: 20,
                    tracking: -0.13,
                    color: "text-chrome",
                }),
                ui.text(I18n.T("dialog.description"), {
                    size: 13,
                    weight: "regular",
                    lineHeight: 20,
                    tracking: -0.04,
                    color: "text-muted",
                    wrap: true,
                }),
            ]),
            ui.box(
                {
                    key: "pairing-dialog-close",
                    role: "button",
                    label: I18n.T("common.close"),
                    w: 20,
                    h: 20,
                    mt: -2,
                    mr: -2,
                    radius: 4,
                    center: true,
                    hover: "surface-hover",
                    onPress: close,
                },
                [ui.icon("dialog-close", { size: 16, color: "icon-weak" })]
            ),
        ]),
        ui.col({ key: "pairing-dialog-body", w: "full", grow: 1, minH: 0, scrollY: true, gap: 12, px: 16, pb: 16 }, body),
    ]);
}

module.exports = { render };
