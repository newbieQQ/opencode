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

- [ ] 运行 `bun test --timeout 30000 test/service.test.ts -t relay`，观察新键缺失，覆盖默认、旧环境、无效地址、旧路由失效和隔离。
- [ ] 统一创建、连接与查询所用的 SDK profile 和 API，复跑上述检查及服务测试。
- [ ] 核对差异并提交 `feat(cli): select one remote relay and isolate tunnel profiles`。

### Task 2 — 统一配对入口

**Files** `packages/desktop/plugins/{pairing,dsh-remote-manager}/`、`apps/desktop/src/plugin_host/{ui/slots/pills.rs,runtime/dormant/adapter.rs,runtime/prebaked_en.json}` 和 `README.md`。

**Interfaces** 配对插件通过任务一的 CLI 调度远程服务。DSH 通过桌面命令处理自建设置、服务器选择和注册，保留原商定的 ID 和存储。

- [ ] 对比改动前的桌面场景，确认存在两个入口及缺失连接方式。
- [ ] 改造原生设置、标题栏和配对弹窗，DSH 只保留配对所需的自建能力和管理对话框。
- [ ] 从 `packages/desktop` 运行隔离桌面，检查两种选择、关闭与恢复、错误提示、二维码来源和窄屏。重建清单和英文启动记录。
- [ ] 构建内嵌版，运行 `scripts/guardrails/run.mjs`，期望 14 项通过。提交 `feat(desktop): unify official and self-hosted remote connections`。
