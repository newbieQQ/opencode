export * as WorktreeDirectory from "./directory.js"

import path from "node:path"
import { and, eq, isNull } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import type { Database } from "../database/database.js"
import { AbsolutePath } from "../schema.js"
import { WorktreeTable } from "./sql.js"

export class DirectoryUnavailableError extends Schema.TaggedError<DirectoryUnavailableError>()(
  "Worktree.DirectoryUnavailableError",
  { directory: AbsolutePath },
) {}

export const canonical = Effect.fnUntraced(function* (fs: FSUtil.Interface, input: AbsolutePath) {
  const resolved = AbsolutePath.make(yield* fs.resolve(input))
  if (!(yield* fs.isDir(resolved))) return yield* new DirectoryUnavailableError({ directory: input })
  return resolved
})

// Git recreates a linked checkout's .git file even when the path, HEAD and
// gitdir are reused. Ordinary commits and branch switches leave it alone.
export const identity = Effect.fnUntraced(function* (fs: FSUtil.Interface, directory: AbsolutePath) {
  const marker = yield* fs.stat(path.join(directory, ".git")).pipe(Effect.option)
  const info = Option.isSome(marker)
    ? marker.value
    : yield* fs.stat(directory).pipe(Effect.orElseSucceed(() => undefined))
  if (!info) return
  return [
    Option.isSome(marker) ? "git" : "directory",
    info.dev,
    Option.getOrUndefined(info.ino),
    Option.getOrUndefined(info.birthtime)?.getTime(),
    info.type === "File" ? Option.getOrUndefined(info.mtime)?.getTime() : undefined,
  ].join(":")
})

// Older registrations have no marker. Remember the first verified checkout
// in place so the next use can detect replacement without resetting its age.
export const checkOrSetIdentity = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  row: typeof WorktreeTable.$inferSelect,
  current: string | undefined,
) {
  if (!current) return false
  if (row.identity !== null) return row.identity === current
  yield* db
    .update(WorktreeTable)
    .set({ identity: current })
    .where(
      and(
        eq(WorktreeTable.project_id, row.project_id),
        eq(WorktreeTable.directory, row.directory),
        isNull(WorktreeTable.identity),
      ),
    )
    .run()
    .pipe(Effect.orDie)
  return true
})
