// Desktop's built-in Pairing plugin (`packages/gui-plugins/src/pairing`), the window half
// (`renderer.tsx`, `page.tsx`): Settings > Pairing (Pair a device, Remote access, Keep screen
// active) and the Pair device command. Pair a device turns remote access on, waits for this
// machine's server to advertise its tunnel, then shows a code from it (`POST /api/pair`) as a QR
// code and a link, replaced as it expires. Remote access and the display setting go through the
// app half (`app.js`) and its `pairing` contract; codes come from the local server itself.

const plugin = require("@opencode/plugin");

let _controller = null;
function getControllerModule() {
    return _controller || (_controller = require("./controller.js"));
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Dialog = ctx.GetService("Dialog");
    const Layout = ctx.GetService("Layout");
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const System = ctx.GetService("System");
    const Store = ctx.GetService("Store");
    const Qr = ctx.GetService("Qr");
    const Contracts = ctx.GetService("Contracts");
    const Commands = ctx.GetService("Commands");
    const Toast = ctx.GetService("Toast");
    const live = Contracts.Use("pairing");
    const rev = ctx.CreateSignal();
    // Persists the custom HTTPS pairing address across sessions (`index.ts:8-9`, `opencode#67733`).
    const addressStore = Store.Value("address", { url: null });
    // Allocated in fixed setup order so editor handles stay stable across hot reloads.
    const addressEditor = ctx.CreateEditor("");
    let controller = null;

    function getController() {
        if (controller === null) {
            controller = getControllerModule().create({
                I18n,
                Dialog,
                Server,
                Servers,
                System,
                Qr,
                Layout,
                Contracts,
                Commands,
                Toast,
                live,
                rev,
                addressStore,
                addressEditor,
            });
        }
        return controller;
    }

    addressEditor.Changed.Connect(() => {
        if (controller !== null) {
            controller.onEditorChanged();
        }
        rev.Fire();
    });

    live.Changed.Connect(() => {
        if (controller !== null) {
            controller.onLiveChanged();
        }
        rev.Fire();
    });

    function version() {
        return `${live.Generation()}|${rev.Version()}|${addressEditor.Version()}|${Layout.Narrow()}`;
    }

    ctx.AddSettingsPage({
        id: "pairing",
        icon: "pair",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            { id: "pairing", title: I18n.T("title"), keywords: "pair device qr phone remote 配对 远程连接" },
            { id: "settings-relay", title: I18n.T("relay.title"), keywords: "MYOC Remote self-hosted OpenTunnel 自建服务器 防蹭" },
            {
                id: "settings-remote-access",
                title: I18n.T("remote.title"),
                description: I18n.T("remote.description"),
                keywords: "internet tunnel opentunnel",
            },
            {
                id: "settings-keep-screen-active",
                title: I18n.T("screenActive.title"),
                description: I18n.T("screenActive.description"),
                keywords: "display sleep awake local",
            },
        ],
        render: (v) => v.Memo("page", version(), () => getController().renderPage(v)),
    });

    ctx.AddDialog({
        id: "pair",
        title: I18n.T("pair.title"),
        size: "large",
        render: (v) => v.Memo("dialog", version(), () => (controller !== null ? controller.renderDialog(v) : null)),
        onDismiss: () => {
            getController().onDismiss();
        },
    });

    function quick() {
        getController().dispatch({ type: "dialog.opened" });
    }

    ctx.AddTitlebarItem({
        id: "remote",
        alwaysInTitlebar: true,
        show: () => ({ label: I18n.T("title"), title: I18n.T("title"), icon: "qr" }),
        run: quick,
    });
    ctx.AddCommand({ id: "quick", title: I18n.T("pair.title"), hidden: true, run: quick });
    ctx.AddCommand({
        id: "select", title: I18n.T("relay.title"), hidden: true,
        run: (api) => {
            if (api) getController().select(api);
        },
    });
    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.title"),
        keywords: "pair remote MYOC Remote OpenTunnel 二维码 配对 自建服务器",
        group: I18n.T("command.category.server"),
        slash: { name: "pair" },
        run: () => {
            if (controller !== null) {
                controller.closeIfOpen();
            }
            Layout.OpenSettings("pairing");
        },
    });

    ctx.Disposing.Connect(() => {
        if (controller !== null) {
            controller.dispose();
        }
    });
});
