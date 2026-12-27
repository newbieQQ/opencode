# MYOC DSH Remote Implementation Plan

> **For agentic workers** — Use `superpowers:executing-plans` or `superpowers:subagent-driven-development` to work through the checkboxes.

**Goal** 让 MYOC 原生桌面随安装提供可管理的 DSH Remote，兼容已安装旧包的用户。

**Architecture** 桌面构建自动发现 `plugins/<id>/plugin.toml`。插件保留窗口与应用两个入口，宿主沿用原有启停与外部包冲突处理流程。

**Tech Stack** Rust、Rune、Psychoscript CommonJS、GUI 合约 1.22。

**Spec** [DSH Remote 设计](../specs/2026-12-28-dsh-remote-design.md)

## Global Constraints

- 仅支持 Windows、macOS 和 Linux，保留 `dsh-remote-manager`、全局 `config` 和原系统凭据键。
- 保留 MIT 声明。不改外部仓库、用户配置、移动端和服务端，不操作真实设备或远程开关。
- 以下路径和命令以 `packages/desktop` 为基准。按本目录的 AGENTS.md 使用应用场景验证。

## Review Focus

1. 全新安装无需外部包即可从标题栏和命令打开同一窗口。
2. 留有旧全局配置时只显示内置版，其他重名包仍被拒绝。
3. 稳定版可以停用并恢复 DSH，其他核心内置服务仍受保护。
4. 未登录时显示登录表单，打开窗口不会开启远程访问。
5. 原生启动记录与打包内容一致，Web 保持原插件集合。

---

### Task 1 — 内置插件及旧版兼容

**文件** 在 `plugins/dsh-remote-manager/` 引入 `plugin.toml`、`init.js`、`app.js`、`lib/api.js`、`lib/pairing-flow.js`、`icons/dsh-remote-manager.svg` 和 `LICENSE`。其余文件位于 `apps/desktop/src/plugin_host/`。

**接口** 继续提供 `dsh-remote-manager.service`，由 `init.js` 注册标题栏、设置、命令和管理窗口。`runtime/sidecar/fetch.rs` 的 `resolve_packages` 保持现有签名。

- [x] 核对迁移前的原生清单及外部包版本，确认内置目录中缺少该 ID。
- [x] 从设计所指的版本导入运行文件，清单限定 `os = ["windows", "macos", "linux"]`。仅按宿主实际需要适配，并在 `README.md` 说明来源和用法。
- [x] 在 `ui/view.rs` 共用同一可管理性判断，覆盖稳定版列表和开关。在 `runtime/sidecar/fetch.rs` 仅忽略对应内置 ID 已存在时本机全局配置中有效的旧 `opencode-dsh-remote` 包。
- [x] 用 `cargo rustc --locked --offline -p opencode-desktop --bin opencode-desktop` 构建原生客户端。用隔离的 `--fixture`、`--tree` 和 `--script` 检查标题栏、命令、设置、登录界面和开关恢复，核对设备与隧道操作仍走原插件接口。
- [x] 用隔离的本地服务加载旧包和其他同 ID 的对照包，核实 DSH 只出现一次且普通冲突仍有提示。
- [x] 从英文场景采集 `runtime/prebaked_en.json` 的新增记录，使用构建器生成的哈希。核对原生清单包含 DSH、Web 清单不含 DSH，确认版本与其他记录不变。
- [x] 运行 `git diff --check`，核对变更范围后本地提交 `feat(desktop): bundle DSH Remote management in MYOC`。
