export * as SessionFiles from "./files.js"

import path from "node:path"
import { and, eq, gt, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Location } from "@opencode/schema/location"
import type { Database } from "../database/database.js"
import { RelativePath } from "../schema.js"
import type { SessionSchema } from "./schema.js"
import { SessionFileBoundaryTable, SessionMessageTable, SessionPartTable } from "./sql.js"

const previous = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      location: Location.Ref,
      subpath: Schema.optional(RelativePath),
    }),
  ),
)

type Row = { kind: "move" | "boundary" | "snapshot" | "tool"; value: string | null; cwd: string | null }

// A saved boundary is immediately after its last retained message. Imported moves
// can omit previous, in which case only an earlier destination can locate the files.
const boundaries = (sessionID: SessionSchema.ID) => sql`
  SELECT seq, 'move' AS kind, coalesce(json_extract(data, '$.previous'), lag(data) OVER (ORDER BY seq)) AS value
  FROM ${SessionMessageTable} WHERE session_id = ${sessionID} AND type = 'location-switched'
  UNION ALL
  SELECT seq, 'boundary', previous FROM ${SessionFileBoundaryTable} WHERE session_id = ${sessionID}
`

// The session keeps its current location when history is cut. Keep the first
// omitted move's origin in the projection without adding a message or event.
export const retain = Effect.fn("SessionFiles.retain")(function* (
  db: Database.Interface["db"],
  source: SessionSchema.ID,
  target: SessionSchema.ID,
  through: number,
) {
  const table = SessionFileBoundaryTable
  if (source !== target)
    yield* db
      .run(
        sql`
      INSERT INTO ${table} (session_id, seq, previous)
      SELECT ${target}, seq, previous FROM ${table} WHERE session_id = ${source} AND seq <= ${through}
    `,
      )
      .pipe(Effect.orDie)
  yield* db
    .run(
      sql`
    INSERT INTO ${table} (session_id, seq, previous)
    SELECT ${target}, ${through}, value FROM (${boundaries(source)})
    WHERE seq > ${through} ORDER BY seq, kind = 'boundary' LIMIT 1
    ON CONFLICT (session_id, seq) DO NOTHING
  `,
    )
    .pipe(Effect.orDie)
  if (source === target)
    yield* db
      .delete(table)
      .where(and(eq(table.session_id, source), gt(table.seq, through)))
      .run()
      .pipe(Effect.orDie)
})

export const read = Effect.fn("SessionFiles.read")(function* (
  db: Database.Interface["db"],
  session: SessionSchema.Info,
) {
  // Older projections store tools inline. Extract paths in SQLite so messages and patches stay in storage.
  const rows = yield* db
    .all<Row>(
      sql`
    WITH tools AS (
      SELECT m.seq, p.data AS data FROM ${SessionPartTable} p
      JOIN ${SessionMessageTable} m ON m.id = p.message_id
      WHERE p.session_id = ${session.id} AND p.type = 'tool'
      UNION ALL
      SELECT m.seq, part.value FROM ${SessionMessageTable} m, json_each(m.data, '$.content') part
      WHERE m.session_id = ${session.id} AND m.type = 'assistant' AND json_extract(part.value, '$.type') = 'tool'
    )
    SELECT kind, value, cwd FROM (
      SELECT seq, kind, value, NULL AS cwd FROM (${boundaries(session.id)})
      UNION ALL
      SELECT m.seq, 'snapshot', f.value, NULL FROM ${SessionMessageTable} m, json_each(m.data, '$.snapshot.files') f
      WHERE m.session_id = ${session.id} AND m.type = 'assistant' AND f.type = 'text'
      UNION ALL
      SELECT t.seq, 'tool', json_extract(f.value, '$.file'), json_extract(t.data, '$.state.metadata.fileCwd')
      FROM tools t, json_each(t.data, '$.state.metadata.files') f
      WHERE json_extract(t.data, '$.name') IN ('edit', 'write', 'patch', 'execute')
        AND json_extract(t.data, '$.state.status') = 'completed'
        AND coalesce(json_type(t.data, '$.state.metadata.fileCwd'), 'text') = 'text'
        AND f.type = 'object' AND json_type(f.value, '$.file') = 'text'
    ) ORDER BY seq DESC, kind = 'boundary' DESC
  `,
    )
    .pipe(Effect.orDie)

  let placement: Pick<SessionSchema.Info, "location" | "subpath"> = session
  const files = new Map<string, SessionSchema.Files[number]>()
  for (const row of rows) {
    if (row.kind === "move" || row.kind === "boundary") {
      if (row.value === null) break
      placement = previous(row.value)
      continue
    }
    if (placement.location.workspaceID !== undefined || !row.value || row.value.includes("\0")) continue
    const directory = placement.location.directory
    // Snapshot paths are checkout-relative, tool resources are relative to the working directory.
    const base =
      row.kind === "snapshot" && placement.subpath
        ? path.resolve(directory, ...placement.subpath.split("/").map(() => ".."))
        : (row.cwd ?? directory)
    if (!path.isAbsolute(row.value) && (/^[^/\\]+:/.test(row.value) || path.win32.isAbsolute(row.value))) continue
    const relative = path.relative(directory, path.resolve(base, row.value))
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue
    const file = RelativePath.make(relative.split(path.sep).join("/"))
    const key = `${directory}\0${file}`
    if (row.kind === "tool" || !files.has(key)) files.set(key, { directory, file, evidence: row.kind })
  }
  return Array.from(files.values())
})
