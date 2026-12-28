# MYOC Windows In-App Updates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Windows x64 正式安装版和官方便携版中完成增量优先、完整包兜底的应用内升级。

**Architecture:** 由一套正式程序目录派生 Setup、ZIP、完整更新与直达补丁。使用 MYOC 签名和限定来源的 Rune 更新清单，沿用 Windows 原生更新服务、退出交接与回退。

**Tech Stack:** Rust、`rune-update`、`win-install`、`net-trust`、Bun、PowerShell、GitHub Actions。

**Spec:** [MYOC Windows 客户端内更新](../specs/2026-12-28-myoc-in-app-updates-design.md)

## Global Constraints

- 只在 `builtin-remote` 工作树内操作，回退点 `4b2d394022`。不推送、不发布、不操作个人安装和真实账号。
- 以下桌面路径相对 `packages/desktop`，Cargo 和桌面脚本从该目录运行。遵守桌面 `AGENTS.md`，用实际构建和隔离运行验证，不添加自动测试或测试步骤。
- Windows x64 正式版沿用 `stable`、`ai.opencode.desktop` 和 `opencode` 协议。开发、预览、其他平台不加入正式升级。
- `schema: 1`，`myoc`、`desktop`、`stable`、`windows-x64-zst`，SHA-256、Ed25519 和单调发布序号。正式私钥仅在 `myoc-release` 下使用。演练用独立临时密钥。
- 保留自动检查偏好、十分钟检查间隔、退出确认和默认关闭的退出安装。更新不启动浏览器，不触碰用户数据或全局 CLI。

## Review Focus

1. 共用应用 ID 的其他产品及混入的个人文件不得被覆盖。
2. 首次安装没有归档摘要，也应能使用匹配的补丁。已知摘要不匹配不得靠版本号误选。
3. 旧清单、错误产品、不同标签、非 GitHub 跳转和无效签名不能触发执行。
4. 「稍后」期间目录或暂存 CLI 有变化，交接前必须重新核对。
5. 重新发布同一草稿不可混入其他构建的补丁，也不能把旧版重新设为 `Latest`。

---

### Task 1 — 生成可重现验证的更新内容

**Files** 新建 `scripts/myoc-release.mjs` 和 `scripts/myoc-manifest.mjs`，复用 `crates/update-delta/src/main.rs`。

**Interfaces** `bun scripts/myoc-release.mjs <package|delta|sign|verify> <目录> <版本>`。`MYOC_UPDATE_PUBLIC_KEY` 为 32 字节公钥的小写十六进制，`MYOC_UPDATE_PRIVATE_KEY` 为 Base64 编码的 PKCS#8，仅传给 `sign`。`MYOC-Windows-x64.json` 是任务 3 的输入。

- [ ] 核对原工作流只能生成 ZIP，运行 `cargo build --locked -p update-delta --features cli --release`，确认 `update-delta.exe` 可用。
- [ ] `package` 从 `<目录>/MYOC` 生成 `myoc-package.json`，包含 `app`、`arch`、`channel`、`version` 和按相对路径排列的 `files`，每项含 `path`、`size`、`sha256`。使用系统 tar 生成含该目录的 ZIP 和以程序文件为根的 `.tar.zst`。
- [ ] `delta` 接收至多三个更早稳定版的已签名清单及完整归档。校验后用 `update-delta diff`、`apply` 和逐文件对照生成直达 `.ocpatch`，剔除无效或过大补丁。缺少旧版本允许仅有完整包。
- [ ] `sign` 和 `verify` 使用 `node:crypto` 和 Rune 的标准签名消息。清单带 `from_version`、`from_sha256`，签署完整归档、补丁和 `windows-x64-files` 文件清单摘要。发布序号以三段版本各六位十进制编码，超界或无法精确表示时拒绝发布。版本化 URL 使用实际 `v` 或 `V` 标签。
- [ ] 在两个隔离目录运行上述命令，比较还原文件和下载字节，检查首次无基线、错误公钥、坏补丁与损坏完整包的结果。提交 `feat(desktop): build signed MYOC update archives and deltas`。

### Task 2 — 保护安装和便携目录

**Files** `crates/win-install/{Cargo.toml,src/lib.rs,src/win/location.rs}`，新建 `crates/win-install/src/myoc.rs`，按需更新 `Cargo.lock`。

**Interfaces** `win_install::myoc::check_root(product: &Product, root: &Path, version: &str) -> Result<(), String>` 校验当前目录。`verify_stage(root: &Path, version: &str, catalog_sha256: &str) -> Result<(), String>` 核对任务 1 的文件清单及文件内容。

- [ ] 核对 `InstallLocation` 已有的路径保护和接管行为，记录 v0.0.3 的收据、已核实的 DLL 指纹与正式文件布局。
- [ ] 仅为 MYOC 正式 Setup 限制安装归属，拒绝接管未知旧程序或注册项。复用原路径检查，在关闭程序和替换之前均核对。对无新清单的 v0.0.3 只开放设计中的手动升级例外。
- [ ] 校验产品、版本和精确的文件集合，禁止链接、父路径和目录混用。安装收据仅适用于已确认的安装版。交接验证覆盖目录新增文件和被更改的 CLI。
- [ ] 在隔离目录对比空目录、旧版、其他产品、混入个人文件、被改动的暂存目录，核对拒绝后文件未变。提交 `fix(desktop): restrict MYOC replacements to owned program directories`。

### Task 3 — 接通客户端内更新

**Files** `features/updater/{Cargo.toml,src/lib.rs,src/config_os.rs,src/config.rs,src/windows.rs}`，新建 `features/updater/src/{myoc,release,transport}.rs`，必要时更新 `Cargo.lock`。沿用 `apps/desktop/src/surfaces/updater.rs` 和 `plugins/updater` 现有入口。

**Interfaces** `myoc::build_platform() -> Option<Arc<dyn Platform>>`、`ReleaseFeed: Feed`、`ReleaseTransport: Transport`，使用任务 1 的清单、任务 2 的目录检查和 `OpenCodeUpdateStore`。

- [ ] 对照旧 `github.rs` 的 `Target::External`，确认现有 Windows 服务接上 `Target::Restart` 后可复用下载、就绪和安装交接。
- [ ] 在 `net-trust` 上实现逐跳校验和流式读取，固定 `newbieQQ/opencode/releases/latest/download/MYOC-Windows-x64.json`，仅接受匹配版本的资产及 GitHub 下载跳转。调试回环源严格同源，隔离环境无显式源时不联网。
- [ ] 用 `StaticJsonFeed::parse_body` 和 Rune `SignatureMode::Required`、单调序号机制验证任务 1 的目标。筛除源摘要冲突、错误版本或不受信任的补丁。无正式公钥不启用正式内更新。
- [ ] 限定 Windows x64 路由，开启 `ed25519`。在 MYOC 适配层包裹 `WindowsPlatform`，检查安装归属及暂存目录，再交给原生辅助进程。保留安装失败记录、取消、退出安装和已有偏好，禁用外部下载回退和未经确认的自动重启。
- [ ] 用隔离源运行桌面程序，查看进度、就绪和两种安装入口。核对错误产品、降级、坏签名、不同来源、无摘要、有摘要冲突、坏补丁回退及「稍后」期间暂存变更。提交 `feat(desktop): apply verified Windows updates in MYOC`。

### Task 4 — 正式打包和发布流程

**Files** 仓库根 `.github/workflows/myoc-windows.yml`、`docs/mobile.md`、新建 `docs/myoc-windows-updates.md` 和桌面 `scripts/myoc-windows.ps1`。

**Interfaces** `pwsh scripts/myoc-windows.ps1 -Version <X.Y.Z> -Cli <路径> -Out <目录>` 创建任务 1 的程序目录、压缩包和 Setup。构建任务向受保护发布任务传递固定附件集合和摘要。

- [ ] 将正式构建和预览构建分开。正式版构建 `opencode-desktop-thin`、`opencode-desktop-library`、随包 CLI、语言、图标和许可。校验版本，使用 `OPENCODE_RUNE_SETUP_PAYLOAD` 原样嵌入任务 1 的归档。
- [ ] 在无签名私钥的构建阶段生成候选补丁。在 `myoc-release` 内签名、复核、上传全部文件并核对草稿摘要。保留版本和提交保护，遇到其他产品的 `Latest` 停止，确保重跑不更换已发布字节。
- [ ] 用隔离本地输入演练签名、发布附件核对和冲突处理，核对 YAML 和 PowerShell 语法。记录密钥配置、首发、重跑和手动修复流程。提交 `feat(ci): publish signed incremental Windows releases for MYOC`。

### Task 5 — 隔离升级演练和独立审查

**Files** 复用前四项成果，临时数据只留在隔离构建目录。

- [ ] 运行两版桌面程序及实际辅助进程，对比增量与完整下载量。核对取消退出、稍后、安装并重启、退出时安装、启动失败恢复及保留的会话与设置。
- [ ] 检查便携版的注册行为、预览版隔离、损坏文件和网络异常后的重试。记录未覆盖环境，不碰用户的真实安装。
- [ ] 收尾时在桌面工作区运行 `pwsh scripts/guardrails.ps1` 或其 `bun scripts/guardrails/run.mjs` 入口，要求 14 项通过。运行 `git diff --check 4b2d394022..HEAD` 并核对工作树。
- [ ] 独立审查实现和发布边界，修复已确认问题并复验。汇报本地提交、实际升级证据、未验证部分和首次正式发布条件。
