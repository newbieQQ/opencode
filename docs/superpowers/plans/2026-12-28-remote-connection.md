# MYOC Remote Connection Implementation Plan

> **For agentic workers** — Use `superpowers:executing-plans` in the current session. Steps use checkboxes.

**Goal** 统一官方和自建连接的设置、配对和标题栏入口，保留可撤回的本地提交。

**Architecture** 本机服务保存单一中继选择。原生 pairing 统一调度远程服务和二维码，DSH 插件只处理账号、管理和限时注册。

**Tech Stack** Bun、Effect v4、OpenTunnel、Rune、Psychoscript。

**Spec** [远程连接设计](../specs/2026-12-28-remote-connection-design.md)

## Global Constraints

保留 `66f480728e` 回退点。仅用隔离配置与本地服务。桌面按 `packages/desktop/AGENTS.md` 构建并运行场景。

## Review Focus

1. 新用户无需登录 DSH 即可使用官方配对，旧自建环境不被静默迁移。
2. 选用自建时检查隧道来源，拒绝其他服务的地址，切换后旧二维码失效。
3. 已开启远程访问时取消切换保留原状态，确认后只保留新的选择。
4. 自建不可用时不自动回退，失败或取消后及时关闭临时注册。
5. 停用 DSH 后官方入口仍能使用，无第二套配对页面，休眠和 Web 范围不变。

---

### Task 1 — 服务选择与隔离

**Files** `packages/cli/src/services/{remote-tunnel,service-config}.ts`、`src/server-process.ts`、`src/commands/handlers/pair.ts`、`test/service.test.ts`。

**Interfaces** `service get relay` 返回 `{api,enabled,hostname}`，不输出私有路由。`service set relay official|<https-origin>` 切换时关闭原远程访问。`service set remote true [expected-api]` 核对选择。

- [x] 运行 `bun test --timeout 30000 test/service.test.ts -t relay`，观察新键缺失，覆盖默认、旧环境、无效地址、旧路由失效和隔离。
- [x] 统一创建、连接与查询所用的 SDK profile 和 API，复跑上述检查及服务测试。
- [x] 核对差异并提交 `feat(cli): select one remote relay and isolate tunnel profiles`。

### Task 2 — 统一配对入口

**Files** `packages/desktop/plugins/{pairing,dsh-remote-manager}/`、`apps/desktop/src/plugin_host/{ui/slots/pills.rs,runtime/dormant/adapter.rs,runtime/prebaked_en.json}` 和 `README.md`。

**Interfaces** 配对插件通过任务一的 CLI 调度远程服务。DSH 通过桌面命令处理自建设置、服务器选择和注册，保留原商定的 ID 和存储。

- [x] 对比改动前的桌面场景，确认存在两个入口及缺失连接方式。
- [x] 改造原生设置、标题栏和配对弹窗，DSH 只保留配对所需的自建能力和管理对话框。
- [x] 从 `packages/desktop` 运行隔离桌面，检查两种选择、关闭与恢复、错误提示、二维码来源和窄屏。重建清单和英文启动记录。
- [x] 构建内嵌版，运行 `scripts/guardrails/run.mjs`，期望 14 项通过。提交 `feat(desktop): unify official and self-hosted remote connections`。

### 审查后复核

- [x] 解压 Windows 便携包，在没有系统 CLI 的环境验证随包服务启动、切换后重启以及远程访问保持关闭。
- [x] 验证切换使手动地址配对码失效。删除服务器端隧道后，只有关闭远程访问并确认当前主机名才能重置本机身份。
- [x] 用延迟响应验证首次配对、取消、停用插件和退出应用时的限时注册清理，并核对关闭失败提示。

Windows 验证采用精简原生内嵌构建和隔离本机服务。桌面 14 项检查及 6 项中继相关测试通过。扩大到服务测试时，Windows 进程名查询和子进程退出检查各有一项因系统查询超时未通过。真实设备扫码和公网隧道不在本轮验证范围内。
