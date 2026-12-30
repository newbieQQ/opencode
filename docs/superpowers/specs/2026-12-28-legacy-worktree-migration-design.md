# Legacy Worktree Session Migration Design

## Problem

When a Git repository's remote URL transitions from a legacy mixed-case project ID (e.g., `github.com/newbieQQ/opencode` → `a1f5ac8a...`) to a normalized lowercase ID (`github.com/newbieqq/opencode` → `cc68408a...`):

1. `Project.persist` only announces `Worktree.Event.Resolved` for `project.canonical` (and `project.directory` if different), then immediately archives `legacyRow`.
2. Existing linked worktrees stored outside the main checkout (e.g., `~/.local/share/opencode/worktree/<prefix>/<name>`) are not under `project.canonical`, so `SessionProjector` does not migrate their sessions.
3. If `Worktree.refresh` inserts those linked worktrees into `WorktreeTable` under the new `projectID` without emitting `Worktree.Event.Resolved`, subsequent `Project.resolve` calls hit `if (stored) return` and never migrate the stranded legacy sessions.

Clients that rely on `GET /api/project` (which hides archived projects) cannot resolve those stranded sessions' `projectID` and synthesize fake projects named after the worktree folder.

## Design

In `packages/core/src/project.ts` (`persist`):

1. When `legacyRow` exists (`legacy && legacy !== project.id`), check whether any rows remain in `SessionTable` or `AutomationTable` with `project_id = legacyRow.id` (cheap indexed `limit(1)` lookup).
2. Whenever `legacyRow` exists and either `!existing` or stranded legacy sessions/automations remain (`hasLegacyPending`):
   - Collect all saved `WorktreeTable` directories belonging to `legacyRow.id` and `project.id`, merge them into `directories` deduplicated by directory (preserving `strategy` or deriving `"git"` for non-canonical Git worktrees).
   - Do not short-circuit on `if (stored) return` while `hasLegacyPending` is true, so `Worktree.Event.Resolved` (with `previous: legacyRow.id`) is emitted for each known worktree even if `Worktree.refresh` already inserted the row (`onConflictDoNothing()` keeps the commit idempotent).
   - Migrate snapshots for each migrated worktree directory as well.
3. Once no rows reference `legacyRow.id`, `hasLegacyPending` is false and subsequent `Project.resolve` calls short-circuit on `if (stored) return` with zero extra work.

## Constraints

- Follow `packages/core/AGENTS.md` SQLite 3.39.4 compatibility rules (standard Drizzle queries only).
- Preserve existing `time_updated` on adopted sessions (handled by `SessionProjector`).
- Keep `Worktree.Event.Resolved` payload schema unchanged.

## Verification

Add unit tests in `packages/core/test/project.test.ts` covering:
1. Fresh migration from a legacy mixed-case remote ID adopts sessions in linked worktrees outside `canonical` (including subdirectories and child sessions) and migrates worktree snapshots.
2. Self-healing when `legacyRow` is already archived and `WorktreeTable` already contains the linked worktree under `normalizedID` (simulating prior `Worktree.refresh`): resolving `canonical` or the worktree still migrates the stranded sessions and automations, and a repeat resolve does not re-emit events.
