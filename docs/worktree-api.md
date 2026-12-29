# MYOC 工作树接口

## 让子会话在独立目录开始

以下示例使用已连接的 Promise 客户端或服务端插件上下文 `api`。`parent` 是本地父会话，`from` 是项目中已登记的工作树根目录。省略 `from` 时采用项目默认来源。先确认服务端支持 `experimental.worktree.graph`，再创建目录。旧服务端可能忽略新的会话字段，所以在发送提示前要核对返回的位置。

```ts
const projectID = parent.projectID
await api.experimental.worktree.graph({ projectID })
const tree = await api.worktree.create({ projectID, from })
const child = await api.session.create({
  parentID: parent.id,
  experimental: { worktree: tree.directory },
})
if (child.parentID !== parent.id || child.location.directory !== tree.directory) {
  throw new Error("子会话未绑定到指定工作树")
}
await api.session.prompt({ sessionID: child.id, text: "在这个目录中完成分配的任务" })
```

Effect 客户端和 Effect 插件上下文使用同名方法，在 `Effect.gen` 中用 `yield*` 执行。`session.prompt` 返回表示请求已入队。调用方可以订阅会话执行事件，在完成后查询文件。直接使用 `subagent` 工具时，给新任务传顶层 `worktree` 绝对路径，续派只传 `sessionID` 和任务参数。

未指定工作树的子会话照常继承父会话位置和工作目录。显式指定时，目录必须存在、已登记且属于父项目，子会话从工作树根开始。不能同时覆盖 `cwd`。已登记标识与当前目录不符时，新绑定会返回 `400`。在外部重建工作树后，先用 `worktree.refresh({ projectID })` 刷新登记，再核对目录并创建子会话。重用已有会话 ID 会返回原会话，变更位置请用 `session.move`。移除工作树后仍可查看历史和迁移会话。

## HTTP 与 Code Mode

带 `experimental` 的接口与字段可能在后续版本变化。Code Mode 在 `local`、`dev` 构建的本地会话中默认启用 `opencode_api`。启用时可用 `fetch("opencode:///api/...")` 调用下表中的接口，每次请求按对应的 `opencode api` 命令检查权限。发布版不提供这个 URL 通道。

| 方法与路径                                        | 参数                                            | 成功响应                                                                      |
| ------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------- |
| `POST /api/session`                               | JSON `{ parentID, experimental: { worktree } }` | `{ data: session }`，SDK 返回 `session`                                       |
| `GET /api/experimental/worktree/graph`            | 查询参数 `projectID`                            | `[{ directory, strategy?, created, source?, merges: [{ target, created }] }]` |
| `POST /api/experimental/worktree/record-merge`    | JSON `{ projectID, source, target }`            | `204`                                                                         |
| `GET /api/experimental/session/{sessionID}/files` | 路径参数 `sessionID`                            | `[{ directory, file, evidence }]`                                             |

无效绑定或合回目录返回 `400`，找不到项目或会话返回 `404`。图按登记时间从新到旧返回，时间单位为 Unix 毫秒。同一项目内按目录区分节点，即使两个目录指向同一提交。`source` 缺失表示没有创建记录。通过 `worktree.refresh` 扫描发现的目录不会凭分支名或提交推断来源。

在 Code Mode 中用当前会话的 `sessionID` 就能查看文件证据。

```js
const response = await fetch(`opencode:///api/experimental/session/${sessionID}/files`)
if (!response.ok) throw new Error(`读取文件记录失败 (HTTP ${response.status})`)
return await response.json()
```

```ts
// 仅在调用方已成功完成合并后报告，两个目录都须仍属于本项目。
await api.experimental.worktree.recordMerge({ projectID, source: tree.directory, target: from })
const graph = await api.experimental.worktree.graph({ projectID })
const files = await api.experimental.session.files({ sessionID: child.id })
```

`recordMerge` 只登记事实，不运行 Git。相同来源与目标的重复报告保留首次时间，不同目标分别保留。移除目录时清除涉及它的关系。图读取已登记的清单。刷新会根据本地文件系统中的工作树标识清理旧连线，重新发现的目录不继承创建来源。收到 `worktree.updated` 可重新读取图。原有 `worktree.list` 保持原返回结构。

升级前登记的目录没有历史标识。首次绑定、记录关系或刷新发现该目录时，MYOC 会补记当前标识，保留原登记时间。首次核验之前发生的同项目、同路径重建无法追溯。

`files` 只返回路径和证据。`directory` 为操作时的本地会话目录，`file` 为相对路径，分隔符为 `/`。`tool` 表示成功的 `write`、`edit`、`patch` 或 Code Mode 的 `execute` 报告了该文件。Code Mode 只计入工具结果中实际保留的更改，当前每次执行最多保留 50 条。`snapshot` 表示步骤快照观察到了变化。同一目录和文件优先保留 `tool`。文件历史可能包含已提交或已还原的更改，快照也可能包含其他任务的写入。

回退或分叉截断迁移消息时，保留的步骤仍按操作时的位置解析。旧工具记录缺少自定义工作目录时按历史会话位置解析。导入的迁移记录缺少原目录时，采用上次迁移的目标目录。无法确认位置的更早记录、外部路径和远程位置不计入结果。

## 可选的桌面窗口契约

MYOC 桌面契约从 `1.25` 起允许窗口插件订阅下列四个契约。**本版未附带工作树图和编排器插件**，因此这四个契约处于 `pending`，`Get()` 返回 `null`。创建工作树、绑定子会话、查询关系和文件记录可直接使用前面的通用接口，不依赖桌面插件。

如需在提供方可用时联动，第三方插件可在 `plugin.toml` 声明权限，由用户确认后在 `defineWindow` 中使用。面板入口应仅在契约为 `active` 时启用。

```toml
id = "project-navigation"
name = "项目导航"
version = "0.1.0"
contract = "1.25"
entry = "init.js"
capabilities = ["worktree-panels"]
```

```js
module.exports = require("@opencode/plugin").defineWindow((ctx) => {
  const contracts = ctx.GetService("Contracts")
  const graph = contracts.Use("git-graph.tools")
  const jobs = contracts.Use("orchestrator.tools")

  ctx.AddCommand({
    id: "show-checkout",
    title: "定位当前会话所在的工作树",
    requiresSession: true,
    enabled: () => graph.State() === "active",
    run() {
      const session = ctx.GetService("Sessions").Routed()
      return session ? graph.Get()?.reveal(session.directory) : false
    },
  })
  ctx.AddCommand({
    id: "show-tasks",
    title: "查看当前任务",
    requiresSession: true,
    enabled: () => jobs.State() === "active",
    run() {
      const panel = jobs.Get()
      const family = panel?.family()
      if (family?.status === "ready" && family.tasks.length === 1) return panel.reveal(family.tasks[0].id)
      panel?.open()
    },
  })
})
```

保存 `Use` 返回的 `Live` 句柄，调用前重新 `Get()`。提供方缺席时 `State()` 为 `pending`，`Get()` 返回 `null`。可订阅 `Changed` 更新界面。未获权限、在应用级插件调用或访问私有契约时，`Use` 会报错。来自服务器的插件只能控制当前活动服务器属于自己的窗口。只有对应内置窗口插件可发布这些契约，宽度、焦点和 `dock` 控制保持私有。通过 `Server.RequestAsync` 创建工作树、派发任务或报告合回仍需 `server-write`。

| 契约                     | 方法与返回值                                                                                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git-graph.tools`        | `open()`、`close()`、`shown()` 和 `reveal(directory)`。定位请求与当前会话和服务器绑定。返回 `true` 表示接受请求，目录清单加载后才定位。项目外的目录不会触发切换。             |
| `orchestrator.tools`     | 同样支持 `open()`、`close()` 和 `shown()`。`reveal(taskID)` 只接受当前任务族中已知的子会话 ID，找不到时返回 `false`。`family()` 返回主会话和子任务，无当前会话时返回 `null`。 |
| `git-graph.worktrees`    | `lanes(trees)` 按输入顺序返回每行的绘图信息。`parent` 指向来源行，`depth` 和 `lines` 表示创建连线，`returns` 保存各合回线的 `from`、`to`、`depth` 和 `track`。行号从 0 开始。 |
| `orchestrator.worktrees` | `plan(requests, active)` 依次为请求返回 `{ kind, reason, owner? }`。`owner` 是发生写入冲突的任务 ID。                                                                         |

`family()` 的结构为 `{ id, directory, status, tasks }`。`status` 为 `loading`、`ready` 或 `unavailable`。每个任务包含 `id`、`directory`、`name`、`agent` 和显示用的 `status`，嵌套任务还有 `parent`。读取未完成或失败时，任务列表可能不全。若要显示唯一写入者，应先收齐主会话和所有子任务的文件记录，并按目录和相对路径匹配当前更改。仅有快照或有多个工具写入者时，应省略唯一写入者标注。

### 在插件中计算连线和分配建议

以下代码在窗口插件中使用上例的 `contracts`。提供方缺席时，`rows` 和 `decisions` 均为 `undefined`。传给 `lanes` 的 `id` 应唯一，建议使用工作树目录。按新到旧排列，项目根放在最后。把图接口返回的 `merges` 转成目标 ID 列表。

```js
const draw = contracts.Use("git-graph.worktrees")
const placement = contracts.Use("orchestrator.worktrees")
const rows = draw
  .Get()
  ?.lanes([
    { id: "panel", source: "staging", merges: ["staging", "main"] },
    { id: "staging", source: "main" },
    { id: "main" },
  ])
const decisions = placement.Get()?.plan(
  [
    { id: "read", access: "read" },
    { id: "edit", files: ["src/panel.ts"] },
    { id: "follow", files: ["src/panel.ts"], mode: "shared" },
  ],
  [{ id: "running", files: ["src/panel.ts"] }],
)
// 顺序为 shared、isolated、queued，后两项的 owner 均为 running。
```

`active` 只传同一工作树中正在执行的任务。`files` 是调用方统一分隔符和大小写后的相对文件名，按字符串精确匹配。除 `access: "read"` 外均按写入处理，缺少文件列表或空列表表示范围未知，与其他写任务冲突。已安排共用的写任务也参与后续判断。`mode: "isolated"` 明确要求独立目录，`mode: "shared"` 遇到冲突时排队。两个计算方法都没有副作用。实际创建、派发和排队由调用方负责。
