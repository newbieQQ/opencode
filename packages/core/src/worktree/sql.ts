import { foreignKey, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Worktree } from "@opencode/schema/worktree"
import { absoluteColumn } from "../database/path.js"
import { ProjectSchema } from "../project/schema.js"
import { ProjectTable } from "../project/sql.js"

export const WorktreeTable = sqliteTable(
  "worktree",
  {
    project_id: text()
      .$type<ProjectSchema.ID>()
      .notNull()
      .references(() => ProjectTable.id, { onDelete: "cascade" }),
    directory: absoluteColumn().notNull(),
    strategy: text().$type<Worktree.StrategyID>(),
    identity: text(),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [primaryKey({ columns: [table.project_id, table.directory] })],
)

// Both kinds point from the displayed checkout to another registered checkout.
export const WorktreeRelationTable = sqliteTable(
  "worktree_relation",
  {
    project_id: text().$type<ProjectSchema.ID>().notNull(),
    source: absoluteColumn().notNull(),
    target: absoluteColumn().notNull(),
    kind: text({ enum: ["created-from", "merged-into"] }).notNull(),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.source, table.target, table.kind] }),
    ...[table.source, table.target].map((directory) =>
      foreignKey({
        columns: [table.project_id, directory],
        foreignColumns: [WorktreeTable.project_id, WorktreeTable.directory],
      }).onDelete("cascade"),
    ),
  ],
)
