export * as Worktree from "./worktree.js"

import { Context, Effect, Layer, Schema } from "effect"
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm"
import path from "path"
import { AbsolutePath } from "./schema.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "./git.js"
import { Node } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Slug } from "./util/slug.js"
import { Bus } from "./bus.js"
import { Database } from "./database/database.js"
import { Location } from "./location.js"
import type { FileSystem } from "./filesystem.js"
import { LocationServiceMap } from "./location-service-map.js"
import { Project } from "./project.js"
import { Worktree } from "@opencode/schema/worktree"
import { WorktreeRelationTable, WorktreeTable } from "./worktree/sql.js"
import { canonical, checkOrSetIdentity, DirectoryUnavailableError, identity } from "./worktree/directory.js"
import type { EffectDrizzleSqlite } from "./database/drizzle.js"
import { ProjectTable } from "./project/sql.js"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { EnvironmentHost } from "./environment/host.js"
import { WorktreeStrategies } from "./worktree/strategies.js"

export type { Strategy, Editor } from "./worktree/strategies.js"

export { DirectoryUnavailableError } from "./worktree/directory.js"
export { Graph, OperationError, RecordMergeInput } from "@opencode/schema/worktree"

export const StrategyID = Worktree.StrategyID
export type StrategyID = typeof StrategyID.Type

export const CreateInput = Worktree.CreateInput
export type CreateInput = typeof CreateInput.Type

export const RemoveInput = Worktree.RemoveInput
export type RemoveInput = typeof RemoveInput.Type

export const Info = Worktree.Info
export type Info = typeof Info.Type

export const List = Worktree.List
export type List = typeof List.Type

export const ListEntry = Worktree.ListEntry
export type ListEntry = typeof ListEntry.Type

export class SourceDirectoryNotFoundError extends Schema.TaggedError<SourceDirectoryNotFoundError>()(
  "Worktree.SourceDirectoryNotFoundError",
  { projectID: Project.ID, directory: Schema.optional(AbsolutePath) },
) {}

export class DestinationExistsError extends Schema.TaggedError<DestinationExistsError>()(
  "Worktree.DestinationExistsError",
  { directory: AbsolutePath },
) {}

export class InvalidDirectoryError extends Schema.TaggedError<InvalidDirectoryError>()(
  "Worktree.InvalidDirectoryError",
  { directory: AbsolutePath },
) {}

export class StrategyUnavailableError extends Schema.TaggedError<StrategyUnavailableError>()(
  "Worktree.StrategyUnavailableError",
  { strategy: StrategyID },
) {}

export type Error =
  | FileSystem.DirectoryNotFoundError
  | Project.NotFoundError
  | SourceDirectoryNotFoundError
  | DestinationExistsError
  | DirectoryUnavailableError
  | InvalidDirectoryError
  | StrategyUnavailableError
  | Worktree.OperationError
  | AppProcess.AppProcessError
  | Git.WorktreeError

export const Event = Worktree.Event

interface StoredInput {
  readonly directory: AbsolutePath
  readonly strategy?: StrategyID
  readonly identity?: string
}

type DatabaseClient = EffectDrizzleSqlite.EffectSQLiteDatabase
type Transaction = Parameters<Parameters<DatabaseClient["transaction"]>[0]>[0]

export interface Interface {
  readonly list: (input: { projectID: Project.ID }) => Effect.Effect<List, Project.NotFoundError>
  readonly graph: (input: { projectID: Project.ID }) => Effect.Effect<Worktree.Graph, Project.NotFoundError>
  readonly recordMerge: (input: Worktree.RecordMergeInput) => Effect.Effect<void, Error>
  // The plugin bridge supplies its registry so canonical-project setup can use registrations made so far.
  readonly create: (input: CreateInput, current?: WorktreeStrategies.Interface) => Effect.Effect<Info, Error>
  readonly remove: (input: RemoveInput, current?: WorktreeStrategies.Interface) => Effect.Effect<void, Error>
  readonly refresh: (
    input: { projectID: Project.ID },
    current?: WorktreeStrategies.Interface,
  ) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Worktree") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const database = yield* Database.Service
    const db = database.db
    const projects = yield* Project.Service
    const bus = yield* Bus.Service
    const processService = yield* AppProcess.Service
    const host = yield* EnvironmentHost.Service
    const local = host.available
    const locations = yield* LocationServiceMap.Service
    const unavailable = () => new Worktree.OperationError({ message: "Worktrees require a local environment" })
    const project = Effect.fnUntraced(function* (projectID: Project.ID) {
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, projectID)).get().pipe(Effect.orDie)
      if (!row) return yield* new Project.NotFoundError({ projectID })
      return row
    })

    const load = Effect.fnUntraced(function* (directory: AbsolutePath, current?: WorktreeStrategies.Interface) {
      if (!local) return yield* unavailable()
      if (!(yield* fs.isDir(directory))) return yield* new DirectoryUnavailableError({ directory })
      if (current?.directory === directory) return current.get()
      const { Plugin } = yield* Effect.promise(() => import("./plugin.js"))
      const context = yield* locations.contextEffect(Location.Ref.make({ directory }))
      yield* Context.get(context, Plugin.Service).awaitActivation
      return Context.get(context, WorktreeStrategies.Service).get()
    })

    const changed = Effect.fnUntraced(function* (projectID: Project.ID, update: boolean) {
      if (update) yield* bus.publish(Event.Updated, { projectID })
    })

    const ops = {
      list: Effect.fnUntraced(function* (projectID: Project.ID) {
        return yield* db
          .select()
          .from(WorktreeTable)
          .where(eq(WorktreeTable.project_id, projectID))
          .orderBy(desc(WorktreeTable.time_created), asc(WorktreeTable.directory))
          .all()
          .pipe(Effect.orDie)
      }),
      find: Effect.fnUntraced(function* (projectID: Project.ID, directory: AbsolutePath) {
        return yield* db
          .select()
          .from(WorktreeTable)
          .where(and(eq(WorktreeTable.project_id, projectID), eq(WorktreeTable.directory, directory)))
          .get()
          .pipe(Effect.orDie)
      }),
      create: (projectID: Project.ID, input: StoredInput, tx?: Transaction) =>
        (tx ?? db)
          .insert(WorktreeTable)
          .values({
            project_id: projectID,
            directory: input.directory,
            strategy: input.strategy,
            identity: input.identity,
          })
          .onConflictDoUpdate({
            target: [WorktreeTable.project_id, WorktreeTable.directory],
            set: {
              strategy: input.strategy ?? null,
            },
            // Discovery may claim an unowned row, but never replace another strategy's ownership.
            setWhere: input.strategy ? isNull(WorktreeTable.strategy) : sql`false`,
          })
          .returning({ directory: WorktreeTable.directory })
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => row !== undefined),
          ),
      remove: (projectID: Project.ID, directory: AbsolutePath, tx?: Transaction) =>
        (tx ?? db)
          .delete(WorktreeTable)
          .where(and(eq(WorktreeTable.project_id, projectID), eq(WorktreeTable.directory, directory)))
          .returning({ directory: WorktreeTable.directory })
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => row !== undefined),
          ),
    }

    const belongs = Effect.fnUntraced(function* (row: typeof ProjectTable.$inferSelect, directory: AbsolutePath) {
      if (!row.vcs) return true
      const actual = yield* projects.resolve(directory, { persist: false })
      return actual.id === row.id && actual.directory === directory
    })

    const source = Effect.fnUntraced(function* (row: typeof ProjectTable.$inferSelect, sourceDirectory: AbsolutePath) {
      const resolved = yield* canonical(fs, sourceDirectory)
      const stored = yield* ops.find(row.id, resolved)
      if (!stored) return yield* new SourceDirectoryNotFoundError({ projectID: row.id, directory: resolved })
      if ((!stored.strategy || stored.strategy === "git") && !(yield* belongs(row, resolved)))
        return yield* new InvalidDirectoryError({ directory: resolved })
      const marker = yield* identity(fs, resolved)
      if (!(yield* checkOrSetIdentity(db, stored, marker)))
        return yield* new InvalidDirectoryError({ directory: resolved })
      return resolved
    })

    const getStrategy = Effect.fnUntraced(function* (
      id: StrategyID,
      strategies: ReadonlyMap<StrategyID, WorktreeStrategies.Strategy>,
    ) {
      const found = strategies.get(id)
      if (!found) return yield* new StrategyUnavailableError({ strategy: id })
      return found
    })

    const create = Effect.fn("Worktree.create")(function* (input: CreateInput, current?: WorktreeStrategies.Interface) {
      const row = yield* project(input.projectID)
      const settings = yield* load(row.worktree, current)
      const selected = yield* getStrategy(settings.selected, settings.strategies)
      const directory = input.directory ?? settings.directory
      const sourceDirectory = yield* source(row, input.from ?? row.worktree)
      yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)
      const name = input.name ?? Slug.create()
      let suffix = 1
      let worktreeDirectory = AbsolutePath.make(path.join(directory, name))
      while (yield* fs.existsSafe(worktreeDirectory)) {
        suffix++
        if (suffix > 10) return yield* new DestinationExistsError({ directory: worktreeDirectory })
        worktreeDirectory = AbsolutePath.make(path.join(directory, `${name}-${suffix}`))
      }

      const created = yield* selected
        .create({
          directory: worktreeDirectory,
          sourceDirectory,
          branch: input.branch,
        })
        .pipe(Effect.mapError((error) => operationError(selected.id, "create", error)))
      const result = { directory: yield* canonical(fs, created.directory) }
      if (result.directory === sourceDirectory) return yield* new InvalidDirectoryError(result)
      const checkout = yield* identity(fs, result.directory)
      yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            // A checkout recreated at a stale path starts with a new registration and no old edges.
            yield* ops.remove(input.projectID, result.directory, tx)
            yield* ops.create(
              input.projectID,
              { directory: result.directory, strategy: selected.id, identity: checkout },
              tx,
            )
            yield* tx
              .insert(WorktreeRelationTable)
              .values({
                project_id: input.projectID,
                source: result.directory,
                target: sourceDirectory,
                kind: "created-from",
              })
              .run()
          }),
        )
        .pipe(Effect.orDie)
      yield* changed(input.projectID, true)
      const command = row.commands?.start?.trim()
      if (command) {
        const windows = process.platform === "win32"
        yield* processService
          .run(
            ChildProcess.make(windows ? command : "bash", windows ? [] : ["-lc", command], {
              cwd: result.directory,
              env: {
                OPENCODE_WORKTREE_BASE: sourceDirectory,
                OPENCODE_WORKTREE_PATH: result.directory,
              },
              extendEnv: true,
              stdin: "ignore",
              shell: windows,
            }),
          )
          .pipe(
            Effect.flatMap(AppProcess.requireSuccess),
            Effect.tapError(() =>
              Effect.gen(function* () {
                yield* selected.remove({ directory: result.directory, force: true }).pipe(Effect.ignore)
                yield* changed(input.projectID, yield* ops.remove(input.projectID, result.directory))
              }),
            ),
          )
      }
      return result
    }, Effect.scoped)

    const remove = Effect.fn("Worktree.remove")(function* (input: RemoveInput, current?: WorktreeStrategies.Interface) {
      const row = yield* project(input.projectID)
      if (!local) return yield* unavailable()
      const worktreeDirectory = yield* canonical(fs, input.directory)
      const stored = yield* ops.find(input.projectID, worktreeDirectory)
      if (!stored?.strategy) return yield* new InvalidDirectoryError({ directory: worktreeDirectory })
      if (stored.identity && stored.identity !== (yield* identity(fs, worktreeDirectory)))
        return yield* new InvalidDirectoryError({ directory: worktreeDirectory })
      // Without the project checkout, or a repository the strategy can still find, git can neither check the worktree
      // for changes nor remove it: like a dirty worktree, only a forced removal deletes the folder and its row.
      const discard = Effect.fnUntraced(function* () {
        if (!input.force)
          return yield* new Worktree.OperationError({
            message: `Cannot check ${worktreeDirectory} for changes because its repository is missing`,
            forceRequired: true,
          })
        yield* fs
          .remove(worktreeDirectory, { recursive: true, force: true })
          .pipe(Effect.mapError((error) => new Worktree.OperationError({ message: error.message })))
        yield* changed(input.projectID, yield* ops.remove(input.projectID, worktreeDirectory))
      })
      if (!(yield* fs.isDir(row.worktree))) return yield* discard()
      const settings = yield* load(row.worktree, current)
      const strategy = yield* getStrategy(stored.strategy, settings.strategies)
      const removed = yield* strategy
        .remove({
          directory: worktreeDirectory,
          force: input.force,
        })
        .pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) => error instanceof DirectoryUnavailableError,
            () => Effect.succeed(false),
          ),
          Effect.mapError((error) => operationError(strategy.id, "remove", error)),
        )
      if (!removed) return yield* discard()
      yield* changed(input.projectID, yield* ops.remove(input.projectID, worktreeDirectory))
    }, Effect.scoped)

    const refresh = Effect.fn("Worktree.refresh")(function* (
      input: { projectID: Project.ID },
      current?: WorktreeStrategies.Interface,
    ) {
      const row = yield* project(input.projectID)
      if (!local) return yield* unavailable()
      const stored = yield* ops.list(input.projectID)
      const checked = yield* Effect.forEach(
        stored,
        Effect.fnUntraced(function* (item) {
          const exists = yield* fs.isDir(item.directory)
          const marker = exists ? yield* identity(fs, item.directory) : undefined
          const replaced = !!item.identity && item.identity !== marker
          const valid = exists && (item.strategy !== null || (yield* belongs(row, item.directory)))
          return { ...item, valid, replaced, marker }
        }),
        { concurrency: "unbounded" },
      )
      const known = new Map(checked.map((item) => [item.directory, item]))
      // A previous refresh may already have removed the row for a replaced root.
      const available =
        known.get(row.worktree)?.valid ?? ((yield* fs.isDir(row.worktree)) && (yield* belongs(row, row.worktree)))
      const settings = available ? yield* load(row.worktree, current) : undefined
      const strategies = settings ? Array.from(settings.strategies.values()).toReversed() : []
      const discovered = new Map<AbsolutePath, StoredInput>()
      // Unowned rows are checkout/discovery roots. Managed children are enumerated by their backend.
      const roots = new Set([
        row.worktree,
        ...checked.filter((item) => item.valid && !item.strategy).map((item) => item.directory),
      ])
      for (const directory of roots) {
        if (!(yield* fs.isDir(directory))) continue
        for (const strategy of strategies) {
          const entries = yield* strategy.list(directory).pipe(
            Effect.mapError((error) => operationError(strategy.id, "list", error)),
            Effect.catch((error) =>
              Effect.logWarning("worktree discovery failed", { directory, strategy: strategy.id, error }).pipe(
                Effect.as([]),
              ),
            ),
          )
          for (const entry of entries) {
            const directory = yield* canonical(fs, entry.directory).pipe(
              Effect.catchTag("Worktree.DirectoryUnavailableError", () => Effect.undefined),
            )
            if (!directory || discovered.has(directory)) continue
            const previous = known.get(directory)
            // Git can still list a removed checkout even after another repository has taken its path.
            if (
              strategy.id === "git" &&
              (!previous?.identity || previous.replaced) &&
              !(yield* belongs(row, directory))
            )
              continue
            const marker = previous?.marker ?? (yield* identity(fs, directory))
            if (previous && !previous.identity) yield* checkOrSetIdentity(db, previous, marker)
            discovered.set(directory, {
              directory,
              strategy: entry.type === "worktree" ? strategy.id : undefined,
              identity: marker,
            })
          }
        }
      }
      const removed = checked.filter((item) => !item.valid || item.replaced).map((item) => item.directory)
      const changes = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            // Drop old edges before rediscovery can re-register the same path.
            const deleted = yield* Effect.filter(removed, (directory) => ops.remove(input.projectID, directory, tx))
            const updated = yield* Effect.filter(Array.from(discovered.values()), (item) =>
              ops.create(input.projectID, item, tx),
            )
            return deleted.length > 0 || updated.length > 0
          }),
        )
        .pipe(Effect.orDie)
      yield* changed(input.projectID, changes)
    }, Effect.scoped)

    const graph = Effect.fn("Worktree.graph")(function* (input: { projectID: Project.ID }) {
      yield* project(input.projectID)
      const rows = yield* db
        .select({ tree: WorktreeTable, relation: WorktreeRelationTable })
        .from(WorktreeTable)
        .leftJoin(
          WorktreeRelationTable,
          and(
            eq(WorktreeTable.project_id, WorktreeRelationTable.project_id),
            eq(WorktreeTable.directory, WorktreeRelationTable.source),
          ),
        )
        .where(eq(WorktreeTable.project_id, input.projectID))
        .orderBy(
          desc(WorktreeTable.time_created),
          asc(WorktreeTable.directory),
          asc(WorktreeRelationTable.time_created),
          asc(WorktreeRelationTable.target),
        )
        .all()
        .pipe(Effect.orDie)
      return Array.from(
        Map.groupBy(rows, (row) => row.tree.directory),
        ([directory, entries]) => ({
          directory,
          strategy: entries[0]!.tree.strategy ?? undefined,
          created: entries[0]!.tree.time_created,
          source: entries.find((entry) => entry.relation?.kind === "created-from")?.relation?.target,
          merges: entries.flatMap(({ relation }) =>
            relation?.kind === "merged-into" ? [{ target: relation.target, created: relation.time_created }] : [],
          ),
        }),
      )
    })

    const recordMerge = Effect.fn("Worktree.recordMerge")(function* (input: Worktree.RecordMergeInput) {
      if (!local) return yield* unavailable()
      const row = yield* project(input.projectID)
      const directory = yield* source(row, input.source)
      const target = yield* source(row, input.target)
      if (directory === target) return yield* new InvalidDirectoryError({ directory })
      const inserted = yield* db
        .insert(WorktreeRelationTable)
        .values({ project_id: input.projectID, source: directory, target, kind: "merged-into" })
        .onConflictDoNothing()
        .returning({ source: WorktreeRelationTable.source })
        .get()
        .pipe(Effect.orDie)
      yield* changed(input.projectID, inserted !== undefined)
    })

    return Service.of({
      list: Effect.fn("Worktree.list")(function* (input) {
        yield* project(input.projectID)
        const rows = yield* ops.list(input.projectID)
        return rows.map((row) => ({ directory: row.directory, strategy: row.strategy ?? undefined }))
      }),
      graph,
      recordMerge,
      create,
      remove,
      refresh,
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [
    FSUtil.node,
    Bus.node,
    Database.node,
    AppProcess.node,
    EnvironmentHost.node,
    LocationServiceMap.node,
    Project.node,
  ],
})

function operationError(strategy: StrategyID, operation: string, error: unknown) {
  if (
    error instanceof Git.WorktreeError ||
    error instanceof DirectoryUnavailableError ||
    error instanceof Worktree.OperationError
  )
    return error
  return new Worktree.OperationError({
    message: `Worktree strategy ${strategy} failed to ${operation}: ${error instanceof globalThis.Error ? error.message : String(error)}`,
  })
}
