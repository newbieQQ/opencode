# Legacy Worktree Session Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ensure `Project.persist` migrates sessions, automations, and snapshots in linked worktrees when migrating from a legacy project ID, including self-healing databases where `Worktree.refresh` already populated `WorktreeTable` and archived the legacy project.

**Architecture:** Extend `Project.persist` in `packages/core/src/project.ts` to inspect `WorktreeTable` rows for both the legacy and normalized project IDs whenever a legacy project exists and still owns sessions or automations, emitting `Worktree.Event.Resolved` for each directory without skipping on pre-existing `WorktreeTable` entries. `SessionProjector` already consumes `Worktree.Event.Resolved` idempotently without bumping `time_updated`.

**Tech Stack:** TypeScript, Bun, Effect v4, Drizzle ORM (SQLite 3.39.4 compatible).

**Spec:** `docs/superpowers/specs/2026-12-28-legacy-worktree-migration-design.md`

## Global Constraints

- Follow root `AGENTS.md` style rules: no `try`/`catch`, no `any`, no aliased or star imports, prefer `const` and early returns.
- Follow `packages/core/AGENTS.md` SQLite rules: no SQL newer than SQLite 3.39.4.
- Do not change `Worktree.Event.Resolved` wire/durable schema.
- Run tests from `packages/core` via `bun run script/test.ts`, never from repo root.

## Review Focus

- A linked worktree directory stored in `WorktreeTable` for `legacyRow.id` was deleted on disk before migration: `persist` must still migrate its sessions without crashing on missing filesystem paths.
- `legacyRow` is already archived AND `WorktreeTable` already contains `(normalizedID, linkedWorktree)` from `Worktree.refresh`: resolving `canonical` alone (without opening the linked worktree first) must still migrate the stranded sessions and automations.
- Once all legacy sessions and automations are migrated, repeating `project.resolve` must not re-publish `Worktree.Event.Resolved` events.
- Sessions in nested subdirectories of a linked worktree must preserve their relative `subpath` after adoption.
- Subagent child sessions (`parent_id` set) in a linked worktree must also be migrated alongside their root session.

---

### Task 1: Migrate linked worktree sessions and automations during legacy project adoption

**Files:**
- Modify: `packages/core/src/project.ts`
- Test: `packages/core/test/project.test.ts`

**Interfaces:**
- Consumes: `AutomationTable` from `./automation/sql.js`, `SessionTable` from `./session/sql.js`, `WorktreeTable` from `./worktree/sql.js`, `Worktree.Event.Resolved` from `@opencode/schema/worktree`
- Produces: unchanged `Project.Service` interface; `Project.persist` emits `Worktree.Event.Resolved` for linked worktrees of `legacyRow` (and `project.id` while legacy rows remain) and migrates their snapshots

- [ ] **Step 1: Write failing tests in `packages/core/test/project.test.ts`**

Add two `testEffect(Layer.empty).live(...)` tests right after `"adopts sessions and metadata from legacy mixed-case remote ids without duplicating projects"`:

1. `"adopts linked worktree sessions, child sessions, and snapshots during legacy remote migration"`:
   - Init a Git repo with mixed-case remote `git@github.com:Acme/App.git`, add a linked worktree outside `tmp.path` (using `git worktree add ${linked} -b wt-legacy`), create a nested dir inside `${linked}/packages/sub`, and register `(legacyID, linkedRoot, "git")` in `WorktreeTable` plus a legacy snapshot at `snapshot/<legacyID>/<Hash.fast(linkedRoot)>/HEAD`.
   - Create root, subdirectory, and child sessions in `linkedRoot` / `linkedSub`, point their `project_id` to `legacyID`, delete the `normalizedID` project row so `project.resolve(root)` performs a fresh migration from `canonical` only.
   - Assert after `project.resolve(root)`:
     - Root session, subdirectory session (keeping `subpath: "packages/sub"`), and child session all have `projectID === normalizedID`.
     - `WorktreeTable` contains `(normalizedID, linkedRoot)`.
     - Snapshot moved from `snapshot/<legacyID>/<key>/HEAD` to `snapshot/<normalizedID>/<key>/HEAD`.

2. `"self-heals stranded legacy worktree sessions and automations when archived and worktree already registered"`:
   - Init a Git repo with mixed-case remote `git@github.com:Acme/App.git` and a linked worktree outside `tmp.path` (plus a second recorded deleted worktree directory that no longer exists on disk).
   - Seed `legacyID` as ALREADY archived (`time_archived: 100`), `normalizedID` already present in `ProjectTable`, and `(normalizedID, linkedRoot, "git")` + `(legacyID, deletedWorktree, "git")` already present in `WorktreeTable` (simulating prior `Worktree.refresh`).
   - Seed a session in `linkedRoot`, a session in `deletedWorktree`, and an automation in `linkedRoot` all still referencing `project_id = legacyID`.
   - Call `project.resolve(root)` while subscribing to `Worktree.Event.Resolved`.
   - Assert:
     - Both sessions and the automation now have `project_id === normalizedID`.
     - Calling `project.resolve(root)` a second time emits zero additional `Worktree.Event.Resolved` events.

- [ ] **Step 2: Run the new tests to verify they fail**

Run from `C:\Users\qyh15\.local\share\opencode\worktree\a1f5ac\stellar-otter\packages\core`:
```powershell
C:\Users\qyh15\.cache\magpie\bun\1.4.5\bun.exe run script/test.ts test/project.test.ts
```
Expected: Both new tests FAIL because linked worktree sessions remain on `legacyID`.

- [ ] **Step 3: Implement legacy worktree adoption and self-healing in `packages/core/src/project.ts`**

1. Import `AutomationTable` from `./automation/sql.js`.
2. In `persist(...)`, right after computing `directories` for `project.canonical` and `project.directory`:
   - Compute `legacyPending`: when `legacyRow` is defined, check if either `SessionTable` or `AutomationTable` has any row with `project_id = legacyRow.id` (`limit(1)`).
   - When `legacyRow` is defined and (`!existing` or `legacyPending`), select `{ directory, strategy }` from `WorktreeTable` where `project_id` is in `[legacyRow.id, project.id]`, and append any directory not already in `directories` (preserving `row.strategy`, or defaulting to `Worktree.StrategyID.make("git")` when `project.vcs.type === "git"` and `row.directory !== project.canonical`).
   - Inside the `for (const item of directories)` loop, change `if (stored) return` to `if (stored && !legacyPending) return`.
   - Keep `migrateSnapshot(legacy, item.projectID, item.directory)` and the `onConflictDoNothing()` `WorktreeTable` insert intact.

- [ ] **Step 4: Run `project.test.ts` and `worktree.test.ts` to verify green**

Run from `C:\Users\qyh15\.local\share\opencode\worktree\a1f5ac\stellar-otter\packages\core`:
```powershell
C:\Users\qyh15\.cache\magpie\bun\1.4.5\bun.exe run script/test.ts test/project.test.ts test/worktree.test.ts test/session-projector.test.ts
```
Expected: All tests PASS.

- [ ] **Step 5: Run repeat check (`--rerun-each 5`) and typecheck on `packages/core`**

Run from `C:\Users\qyh15\.local\share\opencode\worktree\a1f5ac\stellar-otter\packages\core`:
```powershell
C:\Users\qyh15\.cache\magpie\bun\1.4.5\bun.exe run script/test.ts test/project.test.ts --rerun-each 3
C:\Users\qyh15\.cache\magpie\bun\1.4.5\bun.exe run typecheck
```
Expected: All tests pass every iteration, zero typecheck errors.
