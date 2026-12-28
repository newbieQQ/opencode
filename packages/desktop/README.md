<p align="center">
  <a href="../../README.md">
    <picture>
      <source srcset="../../.github/assets/myoc-logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="../../.github/assets/myoc-logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="../../.github/assets/myoc-logo-light.svg" alt="MYOC" height="44">
    </picture>
  </a>
</p>

<h3 align="center">MYOC Desktop</h3>

<p align="center">
  MYOC is based on OpenCode Desktop and built in Rust with <a href="https://github.com/anomalyco/rune">Rune</a>.<br>
  It runs natively on macOS, Windows, and Linux and in the browser over WebGPU.
</p>

<p align="center">
  <a href="https://opencode.ai"><picture><source srcset="https://opencode.ai/brand/badges/opencode-built-with-a-dark-20.svg" media="(prefers-color-scheme: dark)"><source srcset="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" media="(prefers-color-scheme: light)"><img src="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" alt="Built with OpenCode" height="20"></picture></a>
  <img src="https://img.shields.io/badge/engine-Rune-242424?style=flat-square&labelColor=161616" alt="Engine: Rune" height="20">
  <img src="https://img.shields.io/badge/backends-Metal%20%C2%B7%20DX12%20%C2%B7%20Vulkan%20%C2%B7%20WebGPU-242424?style=flat-square&labelColor=161616" alt="Backends: Metal, DX12, Vulkan, WebGPU" height="20">
</p>

<p align="center">
  <picture>
    <source srcset="docs/assets/app-hero-dark.png" media="(prefers-color-scheme: dark)">
    <source srcset="docs/assets/app-hero-light.png" media="(prefers-color-scheme: light)">
    <img src="docs/assets/app-hero-light.png" alt="OpenCode (Rune) session with native GPU generative UI, vector flowchart, and split diff review" width="100%">
  </picture>
</p>

## MYOC layouts

[Run MYOC from source](#run-from-source) and open **Settings › Plugin manager**. The bundled [Islands plugin](plugins/islands/plugin.toml) adds a project sidebar, top tabs and a heatmap of daily model calls on the new-session page. The heatmap covers all projects on the current server, using the current UTC offset. Turning the plugin off restores your built-in layout. See the [navigation API guide](crates/opencode-plugin-spec/docs/writing-a-plugin.md#navigation-layouts) to build your own layout.

## Remote connections

On Windows, macOS and Linux, open **Settings › Remote connections** or run `/pair`. New installations use official OpenTunnel without a DSH account. The title bar shortcut opens device pairing for the selected server. Pairing can enable remote access. Changing servers turns off remote access and disconnects paired devices. Pair them again to reconnect.

Choose **Self-hosted** to sign in to [DSH Remote](plugins/dsh-remote-manager/plugin.toml). Review the public OpenTunnel address and select the server. **Account and tunnels** lets you manage devices and tunnels. When this computer needs a new tunnel, MYOC allows one registration for up to two minutes. The pairing code has its own expiry. If DSH is unavailable, MYOC keeps your selection. Signing out or disabling DSH in **Plugin manager** leaves an existing tunnel running. Turn off **Remote access** to disconnect it.

If you deleted this computer's tunnel on the server, turn off **Remote access** and choose **Reset local tunnel**. Check the hostname before confirming. This permanently removes the selected tunnel's local credentials. It leaves server records and other profiles intact. Pair again to register a new tunnel.

The Windows portable ZIP includes `opencode-cli.exe` and `opencode-cli.version`. Keep both beside `opencode-desktop.exe`. Use `opencode-cli.exe` for the `opencode` commands below if your installed CLI predates remote server selection.

`opencode service get relay` shows the selected public API, tunnel hostname and remote access state. Existing `OPENTUNNEL_API` settings keep their original profile until you switch. `opencode service set relay official` selects official OpenTunnel and `opencode service set relay https://tunnel.example.com` selects a self-hosted API. `opencode service unset relay` restores the environment setting. Each explicitly selected API has a separate tunnel identity.

Switching servers stops the local service to invalidate all pairing codes, including codes for custom HTTPS addresses. MYOC restarts the local service automatically when you switch in Settings. After a CLI switch, run `opencode service start` to restart it locally. Remote access stays off until you enable it again.

MYOC maintains a copy of the [DSH Remote 1.0.0 desktop plugin](https://github.com/newbieQQ/ds-harness-remote/tree/835bec3d0929ce96d4a5cf1ce2967d25ef1d213e/opencode) under its [MIT license](plugins/dsh-remote-manager/LICENSE). The built-in plugin takes precedence over the old `opencode-dsh-remote` entry in your local global configuration. MYOC leaves that configuration intact.

## Upstream OpenCode `dev` builds

The downloads below come from the upstream OpenCode project.

| Platform | Download (`dev`) |
| --- | --- |
| **macOS** | [Apple Silicon (`.dmg`)](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-mac-arm64.dmg) · [Intel (`.dmg`)](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-mac-x64.dmg) |
| **Windows** | [x64 setup](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-win-x64.exe) · [arm64 setup](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-win-arm64.exe) |
| **Linux x64** | [AppImage](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-linux-x86_64.AppImage) · [DEB](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-linux-amd64.deb) · [RPM](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-linux-x86_64.rpm) |
| **Linux arm64** | [AppImage](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-linux-arm64.AppImage) · [DEB](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-linux-arm64.deb) · [RPM](https://opencode.ai/update/api/dev/desktop/opencode/opencode-desktop-linux-aarch64.rpm) |

<sub>Set <code>chmod +x</code> on Linux AppImage files. macOS, Windows, and Linux AppImage <code>dev</code> builds (blue **OpenCode Dev** app) auto-update in the background. Want to test a pull request alongside <code>dev</code>? See <a href="docs/trying-opencode-rune.md">docs/trying-opencode-rune.md</a>. Release channels and signing: <a href="docs/releasing.md">docs/releasing.md</a>.</sub>

## What's inside

<p align="center">
  <img src="docs/assets/showcase-terminal.png" alt="Side tabs, session timeline, and Ghostty-VT terminal pane" width="49%">
  <img src="docs/assets/showcase-diagram.png" alt="Native GPU vector sequence diagram in light mode" width="49%">
</p>
<p align="center">
  <img src="docs/assets/showcase-appearance.png" alt="Settings Appearance showing Windfoil GPU outline text rendering" width="49%">
  <img src="docs/assets/showcase-egg.png" alt="New-session wordmark Easter egg: 800-pin 3D GPU board and lodger" width="49%">
</p>

- **Windfoil GPU text.** Draws each glyph's exact coverage directly from its vector outline on the GPU, so text stays sharp while zooming or moving.
- **Zero Chromium at startup.** The built-in browser pane (`⌃⌘B` / `Ctrl+Alt+B`) fetches an isolated CEF sidecar (`apps/browser-engine`) lazily on demand. If you never open it, you never pay for it.
- **Real native engines.** **Ghostty-VT** (`libghostty-vt`) terminal tabs, virtualized syntax-highlighted code and split diffs (`opencode-code-view`), native GPU ```` ```ui ```` generative UI and vector diagrams (`rune-parts`), lazy-downloaded Word/Excel/PowerPoint previews (`apps/office-engine` + `office-protocol`), local **Hex** voice dictation (`hex-client`), crash-safe SQLite with an mmap draft journal (`opencode-storage`), and 64 locales with RTL.
- **0 ms UI iteration.** Built-in Psychoscript JS plugins (`plugins/*`) reload live in place with `--plugin-hot` without touching `rustc`.
- **Headless eyes, zero tests.** By policy, this workspace (`packages/desktop`) has no automated tests or mocks (*"Application code is truth"*, see [AGENTS.md](AGENTS.md)). The binary renders any scene or 111-story playground view offscreen to PNG (`--snap`), dumps its live element tree (`--tree`), and replays scripted input (`--script`).
- **Wordmark Easter egg.** Pull on the final `C` in MYOC on a new-session tab to reveal the 800-pin 3D GPU board and Brick Breaker with synthesized sound (`features/egg`). Press `⌘⇧⌥R` (`Dev › Rewind`) to enable Rewind recording (off by default), then press it again to freeze the last minute of layout frames and scrub a glitch frame by frame.

## Run from source

Run all `cargo` and `scripts/*` commands below with `packages/desktop` as the working directory (`cd packages/desktop`), or run `bun run dev:desktop` from the monorepo root:

```sh
cd packages/desktop
cargo run -p opencode-desktop -- --live
```

For fast local iteration (skips debuginfo, Office fonts, and standalone story modules, and enables Psychoscript JS `--plugin-hot` live reload):

```sh
scripts/dev-fast.sh          # macOS / Linux
pwsh scripts/dev-fast.ps1    # Windows
```

To scaffold a new Psychoscript JS plugin (`plugins/<id>/`) or decoupled Rust feature crate (`features/<id>/`), run `scripts/new-feature.sh` (or `pwsh scripts/new-feature.ps1`). See [docs/fast-builds.md](docs/fast-builds.md) for profiles, `sccache`, and fast linkers, and [`crates/opencode-plugin-spec/docs/writing-a-plugin.md`](crates/opencode-plugin-spec/docs/writing-a-plugin.md) for the plugin guide.

### Other targets

| Target | Command |
| --- | --- |
| **Standalone `session-view` playground** (no server) | `cargo run -p session-view --example read_only` |
| **Local macOS `.app`** (`~/Applications/OpenCode (Rune).app`) | `apps/desktop/scripts/dev.sh` (or `--release`) |
| **Browser `wasm32`/WebGPU** (`apps/web`) | `pwsh scripts/web.ps1` |

> **Release builds:** `--profile release` is what ships — fat LTO, one codegen unit, plus the PGO profiles in `apps/desktop/pgo/` via `pwsh apps/desktop/scripts/release.ps1` (Windows x64) and `apps/desktop/scripts/build-app.sh` (Apple Silicon macOS). A plain `cargo build --release` omits the PGO profile and takes 25–60 minutes and ~10 GB RAM for one `rustc`. Use `--profile release-quick` or `--profile release-thin` for fast optimized iteration ([docs/fast-builds.md](docs/fast-builds.md)).

## Architecture

Organized by **progressive disclosure** across four tiers: start at Tier 1 and step down only when a feature needs lower-level metal. Full crate inventory, dependency graph, and wiring guide live in [ARCHITECTURE.md](ARCHITECTURE.md).

<p align="center">
  <picture>
    <source srcset="docs/assets/architecture-dark.svg" media="(prefers-color-scheme: dark)">
    <source srcset="docs/assets/architecture-light.svg" media="(prefers-color-scheme: light)">
    <img src="docs/assets/architecture-light.svg" alt="OpenCode (Rune) four-tier progressive disclosure architecture" width="100%">
  </picture>
</p>

| Tier | Path | Purpose |
| --- | --- | --- |
| **Tier 1** | `plugins/*` | Built-in Psychoscript JS plugins (panels, dialogs, commands, server sources); hot-reloads without touching Rust |
| **Tier 2** | `features/*` | Decoupled Rust feature crates (`opencode-feature-*`) with zero cross-feature deps and non-generic `&mut dyn *Host` boundaries |
| **Tier 3** | `crates/*` | Shell kernel (`opencode-kernel`), UI foundation (`opencode-ui`), headless runtime (`opencode-runtime`), platform/storage/search/i18n/plugin-runtime libraries, and embeddable crates (`session-view`, `opencode-code-view`, `opencode-kit`, `rune-parts`, `terminal`, `browser-pane`, `office-preview`, `project-icon`, `hex-client`, `otlp-lite`) |
| **Tier 4** | `apps/*` | Host shells and packaging: `apps/desktop` (`opencode-desktop` lib + native bin), `apps/web` (`opencode-web` wasm32/WebGPU), `apps/installer` (`opencode-rune-setup`), and `apps/browser-engine` (on-demand CEF sidecar, excluded from workspace) |

<details>
<summary><strong>Embedding <code>session-view</code> in another Rune app</strong></summary>

<br>

Add git dependencies from `anomalyco/opencode` pinned to a commit rev matching your `anomalyco/rune` pin (Cargo resolves workspace crates in `packages/desktop/crates/*` by package name):

```toml
opencode-kit = { git = "https://github.com/anomalyco/opencode", rev = "<rev>" }
session-view = { git = "https://github.com/anomalyco/opencode", rev = "<rev>" }
```

Hold a `session_view::ViewState` on your app state (calling `view.setup(waker, headless)` during setup), implement `session_view::TimelineHost` (using `session_view::delegate_view_state!` for the state accessors), drive `session_view::poll(s, now, tx)` each frame, and render `session_view::read_only(s, p, id, transcript)` or `session_view::timeline_area(s, p, id, transcript, pills, header)` alongside `session_view::overlays(s, p, cx)`. See [`crates/session-view/examples/read_only.rs`](crates/session-view/examples/read_only.rs) for a complete minimal host.

</details>

## Checks

This workspace (`packages/desktop`) has no automated tests (see [AGENTS.md](AGENTS.md)). Verify changes by running the app and the cheap pre-push guardrails (architecture layers, file size, folder shape, dialog sizes, and generated tables; rules in [ARCHITECTURE.md](ARCHITECTURE.md)):

```sh
scripts/guardrails.sh          # macOS / Linux / Git Bash
pwsh scripts/guardrails.ps1    # Windows PowerShell
```

Run `scripts/clippy.sh` separately for workspace-wide `-D warnings` checks across feature sets.
