# MYOC Git Graph Official Plugin Design

- **Date:** 2026-12-31
- **Status:** Ready for Approval
- **Interactive Reference Prototype:** `tmp/git-graph-preview.html` (v5, Proposal A refined)

---

## 1. Intent & Why

MYOC already supports Git worktree isolation, multi-subagent parallel execution, and a side-panel Review workflow, but has no visual Git commit graph. In a multi-agent workflow, developers need a clear, low-noise observability board to see how branches and **live Worktrees** diverge from commit history, how many **subagents** are working on each worktree, **what each worktree is currently doing (or accomplished once finished)**, and jump straight into a subagent's session or file diff without cluttering the commit graph.

## 2. Goals, Non-Goals & Anti-Goals

### Goals (v1 — Read-Only Observability & Navigation Board)
1. **Official Built-in Side-Panel Plugin (`git-graph`)**: Ship as an official built-in plugin under `packages/desktop/plugins/git-graph/`, toggleable in Settings → Plugins, openable from the session side panel `+` menu, Islands `panel_tools` (`"git-graph.open"`), and Command Palette, rendered as a side-panel tab (`git-graph:main`) alongside Review and Files.
2. **Pure Single-Line Git Graph (Proposal A)**: Render a clean, continuous multi-lane commit DAG where every graph row is strictly one commit (smooth Bezier curves and circular nodes — never stretched or interrupted by non-commit rows).
3. **Clear Branch vs. Worktree Distinction**:
   - Plain Git branches/tags render as lightweight outlined/muted pills.
   - Commits that are the HEAD of an active Worktree render with a subtle ring on the circle node, a lane-tinted Worktree pill, and a compact agent status chip (e.g., `2/3 运行中` or `已完成 · 1 代理`).
4. **Worktree Summary ("What it's doing / What it did") + Expandable Subagents**:
   - **Hover Popover** on a Worktree's agent chip shows a quick glance: Worktree name, status, 1-line summary of what it's doing/did, and its subagent list.
   - **Bottom Inspector** (on commit/worktree selection) displays:
     - **Worktree Summary Card** (when a Worktree is attached): status badge (`进行中` / `已完成` / `当前会话`), dirty stats, what the worktree is doing or accomplished once finished, and read-only navigation (`在 Review 查看改动` when a session exists on that worktree).
     - **Collapsible Subagents Section**: lists all subagents attached to that worktree; clicking an individual subagent expands its detailed description, touched files, elapsed time, and a `查看会话 →` button to open that subagent's session tab.
     - **Collapsible Changed Files Section**: lists changed files with `+add / -del` stats; clicking a file opens its diff.
5. **Full MYOC Theme Adaptation**: Every surface, text, border, status, and lane color resolves through MYOC's semantic theme tokens (`SemanticToken` / `opencode-ui` palette), adapting automatically to MYOC light, dark, and custom themes with zero hardcoded UI chrome colors.
6. **Zero-LLM-Cost Summaries**: Derive what a worktree/subagent is doing or did automatically from existing session metadata, subagent messages/titles, and Git commit/diff stats — no extra LLM calls in v1.

### Non-Goals (Deferred to v2+)
- **All write / mutating operations are out of scope for v1**: no creating/deleting Worktrees, no dispatching subagents from the panel, and no Git write commands (`merge`, `squash`, `rebase`, `cherry-pick`, `reset`, `checkout`, `stash`). Write actions will be evaluated in v2 based on real usage.
- Full task-tree / parent-child execution graph for read-only subagents that do not attach to a separate worktree.
- AI-generated LLM summaries for worktrees.
- TUI Git Graph view (v1 targets MYOC Desktop / Rune).

### Anti-Goals (Must Avoid)
- **No boxy square nodes or top dashboard card strips** (rejected in prototyping as cluttered and task-dashboard-like).
- **No subagent rows inserted inline between Git graph rails** (rejected after visual review because stretching the graph rails across non-commit rows breaks line continuity and visual grammar).
- **No `contract.json` or Rust renderer additions** when existing `ui.canvas` already covers vector drawing.
- **No hardcoded hex colors for chrome/surfaces/text** that fail to follow light/dark/custom themes.

---

## 3. Constraints

- **Monorepo Layering**: `packages/schema` → `packages/core` & `packages/protocol` → `packages/server`; regenerate `packages/client` (and Rust client in `packages/cli-rs`) via `bun run generate` from `packages/client` after any `HttpApi` change.
- **Experimental API Convention**: New VCS history endpoints live under `/api/experimental/vcs/...` with OpenAPI identifier `experimental.vcs.<method>` and description noting `"Experimental: may change without compatibility guarantees."`
- **Desktop Architecture (`packages/desktop/ARCHITECTURE.md`)**:
  - Official built-in plugins live in `packages/desktop/plugins/<id>/` (CommonJS, `plugin.toml`, typed via `plugins/opencode.d.ts`).
  - Keep `plugins/git-graph` dormant until opened (zero startup wake cost, no background polling when the tab is hidden).
  - No automated tests in `packages/desktop` (verify by building and running the app).
  - Explicit state machines for loading, selection, hover popover, and expansion state.

---

## 4. Approaches Considered

### Approach 1: Backend Read-Only Experimental VCS Log API + Pure JS Official Plugin (`plugins/git-graph`) Reusing `ui.canvas` (Selected)
- **Backend**: Add two read-only experimental endpoints — `/api/experimental/vcs/log` and `/api/experimental/vcs/commit` — across `schema`, `protocol`, `core`, `server`, and regenerate `client`.
- **Desktop Plugin**:
  - Implement `packages/desktop/plugins/git-graph/` as a **100% pure JS official built-in plugin** (`plugin.toml`, `init.js`, `locales/`, `icons/`), wired into `plugins/islands/plugin.toml`'s `panel_tools` (`"git-graph.open"`) and Settings → Plugins.
  - **Builder/Agent Call**: Reuse the existing `ui.canvas` primitive (`contract 1.24`, which already supports `line`, `circle`, and SVG `path` cubic Beziers with `SemanticToken` colors) for rendering the graph column. Use an outlined ring / subtle semantic surface fill instead of per-shape `opacity` for the Worktree node halo, eliminating all Rust renderer and `contract.json` changes.
- **Trade-offs**: Zero Rust/Rune contract churn, instant `--plugin-hot` iteration, native GPU vector rendering via `ui.canvas`, and full automatic theme adaptation.

### Approach 2: Add a New `ui.vector` Primitive or Rust Feature Crate (`features/git-graph`)
- **Trade-offs**: Unnecessary once `ui.canvas` was verified to already support Bezier `path` + `circle` + `line` with `SemanticToken` colors.

### Approach 3: Pure JS Plugin Using Only `ui.box` / Unicode Glyphs
- **Trade-offs**: Cannot render smooth Bezier branch/merge curves cleanly.

**Why Approach 1 was selected**: Matches MYOC's exact official plugin architecture (`plugins/review`, `plugins/file`, `plugins/islands`), delivers Proposal A's smooth vector graph with full theme adaptation, and requires zero `contract.json` or Rust renderer edits.

---

## 5. Detailed Design

### 5.1 Backend API (`packages/schema`, `packages/protocol`, `packages/core`, `packages/server`)

1. **`GET /api/experimental/vcs/log`** (`experimental.vcs.log`)
   - **Query**: `LocationQuery` + `limit` (optional positive int, default 100), `cursor` (optional commit hash / skip offset for pagination), `search` (optional substring filter on subject/hash/author), `branches` (optional `"all" | "current" | "local"`, default `"all"`).
   - **Response** (`Location.response(Vcs.CommitLog)`):
     - `commits`: array of `{ hash, shortHash, parents: string[], subject, authorName, authorEmail, timestamp, refs: Array<{ name, kind: "head" | "local" | "remote" | "tag" }> }`
     - `worktrees`: array of `{ directory, branch?: string, head?: string, isMain: boolean, dirtyCount: number, additions: number, deletions: number }` (sourced from `git worktree list --porcelain` + lightweight status/numstat so the client can pin each worktree onto its exact commit node in the DAG).
     - `nextCursor?: string`
2. **`GET /api/experimental/vcs/commit`** (`experimental.vcs.commit`)
   - **Query**: `LocationQuery` + `hash` (commit SHA).
   - **Response** (`Location.response(Vcs.CommitDetail)`):
     - Full commit metadata (`hash`, `parents`, `subject`, `body`, `authorName`, `timestamp`).
     - `files`: array of `{ path, status: "A" | "M" | "D" | "R", additions, deletions, patch?: string }` — **Builder/Agent Call**: include unified `patch` per file capped by the existing `MAX_PATCH_BYTES` / `MAX_TOTAL_PATCH_BYTES` budgets from `packages/core/src/vcs/patch.ts`, so historical commit diffs render directly in `git-graph` via `Diff.FromPatch` + `ui.diffView` without modifying `DiffService` or `review`.

### 5.2 Worktree × Subagent Matching, Lazy Details & Summary Derivation

- **Matching**: Map each worktree's canonical `directory` against `Sessions.List()` (active and recent sessions for the project). Attach each worktree to the commit matching `worktree.head`, and attach all sessions/subagents whose `directory` matches `worktree.directory`.
- **Worktree Status**:
  - `running`: at least one attached session/subagent is `busy` / `waiting-permission` / `waiting-question`.
  - `done`: no attached session is active, and at least one completed subagent/session exists on this non-main worktree.
  - `current`: the main worktree / routed session.
- **Hover Popover & Collapsed Rows (Instant, Zero N+1 Fetches)** *(Builder/Agent Call)*:
  - Powered purely by `Sessions.List()` (`title`, `agent`, `status`, `busy`, `updated`) + worktree `dirtyCount`/`additions`/`deletions` + tip commit `subject`.
  - **While running**: shows primary session/subagent title + active status count (e.g., `2/3 运行中`).
  - **Once finished**: shows primary session/subagent title + concise outcome from latest commit subject and dirty/diff stats, preserved after the subagent goes idle.
- **Expanded Subagent Row (Lazy Fetch)** *(Builder/Agent Call)*:
  - Only when the user clicks to expand an individual subagent row, lazily fetch its recent message summary (`GET /api/session/:id/message`) and `Diff.Files(sid)` (cached per session/updated stamp) to show detailed activity/outcome and touched files, alongside a `查看会话 →` button (`Sessions.Open` / `Tabs.Open`).

### 5.3 Diff Viewing Navigation *(Builder/Agent Call)*

- **Historical Commit File Click**: Render the file's unified patch from `/api/experimental/vcs/commit` via `Diff.FromPatch` + `ui.diffView` inside an in-panel or modal diff viewer.
- **Worktree "在 Review 查看改动"**: If the worktree has an active or newest session, open `review.changes.open(sid)` for that session; if the worktree has zero sessions, disable the button with a tooltip (or fall back to showing its commit diff) rather than creating a session implicitly.

### 5.4 Live Updates While Visible *(Builder/Agent Call)*

- **Dormant when hidden**: Zero polling and zero active fetches while the `git-graph` tab is not visible.
- **Event-driven while visible**: Subscribe to existing host/server events (`Sessions.Changed`, `worktree.updated`, `vcs.*`) + provide a manual refresh button. Revalidations are debounced and preserve the current `selectedHash`, scroll position, and expanded subagent IDs.

### 5.5 Theme Adaptation & Plugin Registration

- **Theme Tokens**: All `ui.*` nodes and `ui.canvas` ops use `SemanticToken` colors (`surface-base`, `surface-raised`, `surface-hover`, `surface-selected`, `text-strong`, `text-base`, `text-weak`, `text-muted`, `border-weak`, `border-strong`, `accent`, `success`, `warning`, `danger`, `diff-add`, `diff-delete`) so light, dark, and custom themes apply automatically.
- **Registration**:
  - `packages/desktop/plugins/git-graph/plugin.toml` (`contract = "1.24"`, `id = "git-graph"`, `name = "Git Graph"`).
  - Side panel tab `git-graph:main` via `Layout`, Command Palette `Open Git Graph`, and `"git-graph.open"` added to `packages/desktop/plugins/islands/plugin.toml` `panel_tools`.
  - Explicit state machine for data lifecycle (`Idle` / `Loading` / `Ready` / `Error`) and UI state (`selectedHash`, `hoveredWorktreeId`, `inspectorOpen`, `agentsFoldOpen`, `filesFoldOpen`, `expandedAgentIds`).

---

## 6. Left to the Builder

- Exact lane-assignment algorithm for multi-parent merges and crossing minimization (every commit row must map 1:1 to one visual row with continuous Bezier connections).
- Default pagination size and infinite-scroll trigger threshold.
- Exact SVG icon artwork for the `git-graph` plugin tab and toolbar button.
- Internal file split under `packages/desktop/plugins/git-graph/` (e.g., `graph-layout.js`, `inspector.js`, `init.js`).
- Localization entries across `packages/desktop/plugins/git-graph/locales/` (matching repo locale guardrail checks).
