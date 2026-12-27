import type { CancelNotification, PromptRequest, PromptResponse, RequestError } from "@agentclientprotocol/sdk"
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client/effect"
import type { Session } from "@opencode/schema/session"
import { TokenUsage } from "@opencode/schema/token-usage"
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  Option,
  Queue,
  Ref,
  Scope,
  Stream,
} from "effect"
import type { Capabilities } from "./capabilities"
import { findModel, type ACPCatalog } from "./catalog"
import { ACPChild } from "./child"
import { ACPClient } from "./client"
import { currentModel } from "./config-option"
import { ACPConnection } from "./connection"
import { ACPElicitation } from "./elicitation"
import { ACPError } from "./error"
import { ACPPermission } from "./permission"
import { ACPPrompt } from "./prompt"
import type { ACPSessions, Attached } from "./sessions"
import { ACPTranslate } from "./translate"

export type SteeringRequest = { readonly sessionId: string; readonly prompt: PromptRequest["prompt"] }
export type SteeringResponse =
  | { readonly outcome: "injected" }
  | { readonly outcome: "promptRequired"; readonly reason: "noRunningTurn" }

export interface Interface {
  readonly prompt: (input: PromptRequest, signal: AbortSignal) => Effect.Effect<PromptResponse, ACPError.Failure>
  /** Redirects a running turn; an idle session is left alone so a steer never starts a turn. */
  readonly steer: (input: SteeringRequest) => Effect.Effect<SteeringResponse, ACPError.Failure>
  readonly cancel: (input: CancelNotification) => Effect.Effect<void>
  /** Unlike `cancel`, interrupts an idle session too, since server work can outlive its turn. */
  readonly close: (sessionID: string) => Effect.Effect<void, ACPError.Error | RequestError>
}

/** Core acknowledges an interrupt before its cleanup settles, and its shell tool waits 3s before SIGKILL. */
export const CancelDrainTimeout = Context.Reference<Duration.Input>("@opencode/cli/acp/Turn/CancelDrainTimeout", {
  defaultValue: () => "5 seconds",
})

type Ask = {
  readonly sessionID: string
  readonly request: AskRequest
  tool?: string
  promptID?: string
  readonly settled: Deferred.Deferred<void>
}

type Event = OpenCodeEvent | "prompt" | "replied"

type PermissionAskOutput = Extract<ACPTranslate.Output, { readonly _tag: "PermissionAsk" }>
type FormAskOutput = Extract<ACPTranslate.Output, { readonly _tag: "FormAsk" }>
type AskRequest =
  | {
      readonly kind: "permission"
      readonly event: PermissionAskOutput["event"]
      readonly tool?: PermissionAskOutput["tool"]
    }
  | {
      readonly kind: "form"
      readonly form: FormAskOutput["form"]
      readonly requestedSchema: NonNullable<ReturnType<typeof ACPElicitation.requestedSchema>>
    }
type ClaimResult = "claimed" | "rejected" | "settled"
type ConsumedState = { readonly seq: number; readonly active: boolean }
type Listener = {
  readonly id: string
  readonly depth: Map<string, number>
  readonly consumed: Map<string, ConsumedState>
  ready: boolean
  closed: boolean
  adoptedVersion: number
  activeTurn?: Turn
  readonly claimAsk: (ask: AskRequest) => Effect.Effect<ClaimResult>
}
type KnownSession = {
  parentID?: string
  title?: string
  active: boolean
  lastSeq: number
}

type Subscription = {
  readonly scope: Scope.Closeable
  readonly events: Queue.Queue<Event, unknown>
  readonly askQueue: Queue.Queue<Effect.Effect<void, ACPError.Error | RequestError>>
  readonly asks: Map<string, Ask>
  readonly listener: Listener
}

type Turn = {
  readonly ctx: ACPTranslate.TurnContext
  readonly state: Ref.Ref<ACPTranslate.TurnState>
  readonly subscription: Subscription
  readonly cancelled: Deferred.Deferred<void>
}

type Prompt = Turn & {
  // Before delivery and after the terminal event the subscription belongs to the background.
  background?: Turn
}

type Background = {
  readonly state: Ref.Ref<ACPTranslate.TurnState>
  readonly active?: { readonly fiber: Fiber.Fiber<unknown, unknown>; readonly turn: Turn }
}

export const make = Effect.fnUntraced(function* (input: {
  readonly client: OpenCodeClient
  readonly connection: ACPConnection.Interface
  readonly sessions: ACPSessions.Interface
  readonly catalog: ACPCatalog.Interface
  readonly capabilities: Ref.Ref<Capabilities>
}) {
  const scope = yield* Effect.scope
  const drainTimeout = yield* CancelDrainTimeout
  const turns = yield* FiberMap.make<string, PromptResponse, ACPError.Failure>()
  const backgrounds = new WeakMap<Attached, Background>()
  const listeners = new Set<Listener>()
  const seen = new Set<string>()
  const settledAsks = new Set<string>()
  const registry = new Map<string, KnownSession>()
  const consumed = new Map<string, ConsumedState>()
  const createdDecisions = new Map<string, "valid" | "stale">()
  let lineageVersion = 0
  const SETTLED_ASK_LIMIT = 2048
  const REGISTRY_LIMIT = 2048
  const SEEN_ASK_LIMIT = 4096
  const CREATED_DECISION_LIMIT = 4096
  let nextPruneAt = REGISTRY_LIMIT

  const rememberBounded = (set: Set<string>, value: string, limit: number) => {
    if (set.has(value)) return
    set.add(value)
    while (set.size > limit) {
      const oldest = set.values().next().value
      if (oldest === undefined) return
      set.delete(oldest)
    }
  }

  const rememberSettled = (value: string) => rememberBounded(settledAsks, value, SETTLED_ASK_LIMIT)
  const rememberSeen = (value: string) => rememberBounded(seen, value, SEEN_ASK_LIMIT)
  const decideCreated = (key: string, decision: "valid" | "stale") => {
    createdDecisions.set(key, decision)
    while (createdDecisions.size > CREATED_DECISION_LIMIT) {
      const oldest = createdDecisions.keys().next().value
      if (oldest === undefined) return
      createdDecisions.delete(oldest)
    }
  }

  const eventSessionID = (event: OpenCodeEvent) => {
    if (event.type === "form.created") return event.data.form.sessionID
    if (event.type === "form.replied" || event.type === "form.cancelled") return event.data.sessionID
    return "sessionID" in event.data && typeof event.data.sessionID === "string" ? event.data.sessionID : undefined
  }

  const durableSeq = (event: OpenCodeEvent) => {
    if (!("durable" in event) || !event.durable) return undefined
    return event.durable.seq
  }

  const recordSettled = (event: OpenCodeEvent) => {
    if (event.type === "permission.replied") return rememberSettled(`${event.data.sessionID}:${event.data.requestID}`)
    if (event.type === "form.replied" || event.type === "form.cancelled")
      return rememberSettled(`${event.data.sessionID}:${event.data.id}`)
  }

  const pruneRegistry = () => {
    if (listeners.size !== 0 && registry.size <= nextPruneAt) return
    const protectedIDs = new Set<string>()
    const protect = (start: string | undefined) => {
      let cursor = start
      const visited = new Set<string>()
      while (cursor !== undefined && !visited.has(cursor)) {
        visited.add(cursor)
        protectedIDs.add(cursor)
        cursor = registry.get(cursor)?.parentID
      }
    }
    for (const listener of listeners) for (const id of listener.depth.keys()) protect(id)
    for (const [id, node] of registry) if (node.active) protect(id)
    const pruneAll = listeners.size === 0
    let removed = 0
    for (const [id, node] of registry) {
      if (!pruneAll && registry.size <= REGISTRY_LIMIT) break
      if (!node.active && !protectedIDs.has(id)) {
        registry.delete(id)
        consumed.delete(id)
        removed++
      }
    }
    if (!pruneAll && removed === 0 && registry.size > REGISTRY_LIMIT) nextPruneAt = registry.size + 64
  }

  const updateRegistry = (event: OpenCodeEvent) => {
    if (event.type === "session.deleted") {
      registry.delete(event.data.sessionID)
      consumed.delete(event.data.sessionID)
      for (const key of createdDecisions.keys()) {
        if (key.startsWith(`${event.data.sessionID}:`)) createdDecisions.delete(key)
      }
      nextPruneAt = REGISTRY_LIMIT
      pruneRegistry()
      return
    }
    if (event.type === "session.created") {
      if (!event.data.parentID) {
        pruneRegistry()
        return
      }
      const seq = durableSeq(event) ?? 0
      const existing = registry.get(event.data.sessionID)
      if (seq > 0) {
        const key = `${event.data.sessionID}:${seq}`
        if (!createdDecisions.has(key)) {
          const prior = consumed.get(event.data.sessionID)
          const stale =
            (prior !== undefined && !prior.active && seq <= prior.seq) ||
            (existing !== undefined && !existing.active && seq <= existing.lastSeq)
          decideCreated(key, stale ? "stale" : "valid")
        }
      }
      if (existing && seq <= existing.lastSeq) {
        if (existing.parentID === undefined) {
          existing.parentID = event.data.parentID
          lineageVersion++
        }
        if (existing.title === undefined && event.data.title !== undefined) existing.title = event.data.title
        pruneRegistry()
        return
      }
      registry.set(event.data.sessionID, {
        parentID: event.data.parentID,
        ...(event.data.title !== undefined ? { title: event.data.title } : {}),
        active: true,
        lastSeq: seq,
      })
      lineageVersion++
      pruneRegistry()
      return
    }
    if (
      event.type !== "session.execution.started" &&
      event.type !== "session.execution.succeeded" &&
      event.type !== "session.execution.failed" &&
      event.type !== "session.execution.interrupted"
    ) {
      pruneRegistry()
      return
    }
    const seq = durableSeq(event) ?? 0
    const shutdown = event.type === "session.execution.interrupted" && event.data.reason === "shutdown"
    const active = event.type === "session.execution.started"
    const existing = registry.get(event.data.sessionID)
    if (!existing) {
      registry.set(event.data.sessionID, { active: shutdown ? true : active, lastSeq: seq })
      lineageVersion++
      pruneRegistry()
      return
    }
    if (seq <= existing.lastSeq) {
      pruneRegistry()
      return
    }
    existing.lastSeq = seq
    if (!shutdown) existing.active = active
    pruneRegistry()
  }

  const lifecycleActive = (event: OpenCodeEvent) => {
    if (event.type === "session.created" || event.type === "session.execution.started") return true
    if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") return false
    if (event.type === "session.execution.interrupted") return event.data.reason === "shutdown" ? undefined : false
    return undefined
  }

  const recordConsumed = (sessionID: string, state: ConsumedState, listener: Listener) => {
    const shared = consumed.get(sessionID)
    if (shared === undefined || state.seq > shared.seq) consumed.set(sessionID, state)
    const local = listener.consumed.get(sessionID)
    if (local === undefined || state.seq > local.seq) listener.consumed.set(sessionID, state)
  }

  const collectKnownDescendants = (rootID: string, baseDepth: number) => {
    const found = new Map<
      string,
      {
        readonly id: string
        readonly parentID: string
        readonly depth: number
        readonly active: boolean
        readonly title?: string
      }
    >()
    let progress = true
    while (progress) {
      progress = false
      for (const [id, node] of registry) {
        if (id === rootID || found.has(id) || node.parentID === undefined) continue
        const parentDepth = node.parentID === rootID ? baseDepth : found.get(node.parentID)?.depth
        if (parentDepth === undefined) continue
        found.set(id, {
          id,
          parentID: node.parentID,
          depth: parentDepth + 1,
          active: node.active,
          ...(node.title !== undefined ? { title: node.title } : {}),
        })
        progress = true
      }
    }
    return [...found.values()].toSorted((left, right) => left.depth - right.depth)
  }

  const adoptKnownDescendants = (state: Ref.Ref<ACPTranslate.TurnState>, listener: Listener) => {
    const version = lineageVersion
    return Ref.update(state, (current) => {
      const baseDepth = listener.depth.get(listener.id) ?? 0
      const descendants = collectKnownDescendants(listener.id, baseDepth)
      let children: Map<string, ACPChild.Session & { readonly turnID?: string }> | undefined
      let openChildren: Set<string> | undefined
      const nextDepths: Array<readonly [string, number]> = []
      for (const descendant of descendants) {
        if (!listener.depth.has(descendant.id)) nextDepths.push([descendant.id, descendant.depth])
        if (current.children.has(descendant.id)) continue
        children ??= new Map(current.children)
        children.set(descendant.id, {
          id: descendant.id,
          parentID: descendant.parentID,
          depth: descendant.depth,
          ...(descendant.title !== undefined ? { title: descendant.title } : {}),
          turnID: undefined,
        })
        if (!descendant.active) continue
        openChildren ??= new Set(current.openChildren)
        openChildren.add(descendant.id)
      }
      for (const [id, depth] of nextDepths) listener.depth.set(id, depth)
      if (!children) return current
      return { ...current, children, openChildren: openChildren ?? current.openChildren }
    }).pipe(
      Effect.flatMap(() =>
        Effect.sync(() => {
          listener.adoptedVersion = version
        }),
      ),
    )
  }

  const resolveRelativeChild = (
    listener: Listener,
    state: ACPTranslate.TurnState | undefined,
    sessionID: string,
  ): (ACPChild.Session & { readonly turnID?: string }) | null | undefined => {
    if (sessionID === listener.id) return undefined
    const existing = state?.children.get(sessionID)
    if (existing) return existing
    const chain: Array<{ readonly id: string; readonly title?: string }> = []
    const visited = new Set<string>()
    let cursor: string | undefined = sessionID
    while (cursor !== undefined && cursor !== listener.id && !visited.has(cursor)) {
      visited.add(cursor)
      const node = registry.get(cursor)
      if (!node) return null
      chain.unshift({ id: cursor, ...(node.title !== undefined ? { title: node.title } : {}) })
      cursor = node.parentID
    }
    if (cursor !== listener.id) return null
    const last = chain[chain.length - 1]!
    const parentID = chain.length === 1 ? listener.id : chain[chain.length - 2]!.id
    return {
      id: sessionID,
      parentID,
      depth: (listener.depth.get(listener.id) ?? 0) + chain.length,
      ...(last.title !== undefined ? { title: last.title } : {}),
    }
  }

  const askWorker = <A>(
    turn: Turn,
    request: { readonly id: string },
    pending: Ask,
    ask: Effect.Effect<A, unknown>,
    fallback: A,
    respond: (outcome: A) => Effect.Effect<void, ACPError.Error | RequestError>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      restore(
        Deferred.await(pending.settled).pipe(
          Effect.as("settled" as const),
          Effect.raceFirst(
            Deferred.await(turn.cancelled).pipe(
              Effect.flatMap(() => (pending.promptID ? Effect.succeed(fallback) : Effect.never)),
            ),
          ),
          Effect.raceFirst(ask),
        ),
      ).pipe(
        Effect.tapCauseIf(Cause.hasDies, (cause) => Effect.logWarning("ACP ask failed", cause)),
        Effect.catchCause(() => Effect.succeed(fallback)),
        Effect.flatMap((outcome) => (outcome === "settled" ? Effect.void : respond(outcome))),
      ),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (turn.subscription.asks.delete(request.id) && pending.promptID)
            Queue.offerUnsafe(turn.subscription.events, "replied")
        }),
      ),
      Effect.withSpan("cli.acp.turn.ask"),
    )

  const buildAskWorker = (
    turn: Turn,
    ask: AskRequest,
    request: { readonly id: string; readonly sessionID: string },
    pending: Ask,
    child: ACPChild.Session | undefined,
  ) => {
    if (ask.kind === "permission") {
      const permission = {
        client: input.client,
        connection: input.connection,
        event: ask.event,
        sessionID: ask.event.data.sessionID,
        clientSessionID: turn.ctx.sessionID,
        cwd: turn.ctx.cwd,
        tool: ask.tool,
        child,
      }
      return askWorker(
        turn,
        request,
        pending,
        ACPPermission.ask(permission),
        "reject" as const,
        (decision: Parameters<typeof ACPPermission.respond>[1]) => ACPPermission.respond(permission, decision),
      )
    }
    const elicitation = {
      client: input.client,
      connection: input.connection,
      form: ask.form,
      requestedSchema: ask.requestedSchema,
      clientSessionID: turn.ctx.sessionID,
      child,
      toolCallSent: !child || ACPTranslate.projectChild(turn.ctx, child),
    }
    return askWorker(
      turn,
      request,
      pending,
      ACPElicitation.ask(elicitation),
      "cancel" as const,
      (outcome: Parameters<typeof ACPElicitation.respond>[1]) => ACPElicitation.respond(elicitation, outcome),
    )
  }

  const claimForListener = (listener: Listener, ask: AskRequest) =>
    Effect.gen(function* () {
      const request = ask.kind === "permission" ? ask.event.data : ask.form
      const sessionID = request.sessionID
      const id = request.id
      const dedupKey = `${sessionID}:${id}`
      const settled = yield* Deferred.make<void>()
      if (seen.has(dedupKey) || settledAsks.has(dedupKey)) return "settled" as const
      const captured = listener.activeTurn
      if (listener.closed || !listener.ready || !captured) return "rejected" as const
      const snapshot = yield* Ref.get(captured.state)
      // Single synchronous claim segment: no yields between checks, queue offer, and seen.
      if (seen.has(dedupKey) || settledAsks.has(dedupKey)) return "settled" as const
      const turn = listener.activeTurn
      if (listener.closed || !listener.ready || !turn || turn !== captured) return "rejected" as const
      if (turn.subscription.scope.state._tag === "Closed") return "rejected" as const
      const child = resolveRelativeChild(listener, snapshot, sessionID)
      if (child === null) return "rejected" as const
      const source = ask.kind === "permission" ? ask.event.data.source : undefined
      const tool = ask.kind === "permission" ? ask.tool?.id : undefined
      const root = sessionID === turn.ctx.sessionID && (!source || tool !== undefined)
      const pending: Ask = {
        sessionID,
        request: ask,
        tool,
        promptID: root ? turn.ctx.start?.id : undefined,
        settled,
      }
      const subscription = turn.subscription
      const worker = buildAskWorker(turn, ask, request, pending, child ?? undefined)
      subscription.asks.set(id, pending)
      if (!Queue.offerUnsafe(subscription.askQueue, worker)) {
        subscription.asks.delete(id)
        return "rejected" as const
      }
      rememberSeen(dedupKey)
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* adoptKnownDescendants(turn.state, listener)
          yield* Ref.update(turn.state, (state) =>
            state.asks.has(id) ? state : { ...state, asks: new Set(state.asks).add(id) },
          )
          if (!settledAsks.has(dedupKey)) return
          yield* withdraw(subscription, id)
          yield* Ref.update(turn.state, (state) => {
            if (!state.asks.has(id)) return state
            const asks = new Set(state.asks)
            asks.delete(id)
            return { ...state, asks }
          })
        }),
      )
      return "claimed" as const
    })

  const open = Effect.fnUntraced(function* (
    attached: Attached,
    ctx: ACPTranslate.TurnContext,
    state: Ref.Ref<ACPTranslate.TurnState>,
  ) {
    const previous = backgrounds.get(attached)
    if (previous) {
      backgrounds.delete(attached)
      // Let the background consumer finish its current update and drain to the marker.
      // The subscription, its queued events and its ask worker stay alive across prompts.
      if (previous.active) {
        const turn = previous.active.turn
        yield* Queue.offer(turn.subscription.events, "prompt")
        yield* Fiber.await(previous.active.fiber)
        if (turn.subscription.scope.state._tag !== "Closed") {
          turn.subscription.listener.activeTurn = turn
          return {
            ctx,
            state,
            subscription: turn.subscription,
            cancelled: yield* Deferred.make<void>(),
            background: turn,
          }
        }
      }
      yield* Ref.set(state, inherit(yield* Ref.get(previous.state)))
    }
    // Parented to the service scope; the session scope may already be closed.
    const subscriptionScope = yield* Scope.fork(scope)
    const depth = new Map<string, number>([[attached.id, 0]])
    for (const child of (yield* Ref.get(state)).children.values()) depth.set(child.id, child.depth)
    const listener: Listener = {
      id: attached.id,
      depth,
      consumed: new Map(consumed),
      ready: false,
      closed: false,
      adoptedVersion: -1,
      claimAsk: (ask) => claimForListener(listener, ask),
    }
    listeners.add(listener)
    yield* Scope.addFinalizer(
      subscriptionScope,
      Effect.gen(function* () {
        const turn = listener.activeTurn
        listener.closed = true
        listener.activeTurn = undefined
        listeners.delete(listener)
        nextPruneAt = REGISTRY_LIMIT
        if (!turn || scope.state._tag === "Closed") return
        // The worker finalizes first and removes its current ask. Withdrawals also remove their entries.
        // Offer the remaining queue to the closest live listener, including more distant ancestors.
        for (const [id, pending] of turn.subscription.asks) {
          if (pending.sessionID === listener.id || !registry.get(pending.sessionID)?.active) continue
          seen.delete(`${pending.sessionID}:${id}`)
          yield* routeAsk(turn, pending.request, Infinity)
        }
      }),
    )
    const events = yield* Queue.unbounded<Event, unknown>()
    yield* input.client.event.subscribe().pipe(
      // All listeners receive the same event object. Index it once before any consumer can
      // handle a descendant ask, even if the closer listener is still sending tool updates.
      Stream.tap((event) => {
        recordSettled(event)
        updateRegistry(event)
        if (event.type !== "session.created" || !event.data.parentID) return Effect.void
        for (const listener of listeners) {
          const parent = listener.depth.get(event.data.parentID)
          if (parent !== undefined && !listener.depth.has(event.data.sessionID))
            listener.depth.set(event.data.sessionID, parent + 1)
        }
        return Effect.void
      }),
      Stream.runIntoQueue(events),
      Effect.forkIn(subscriptionScope),
    )
    const subscription: Subscription = {
      scope: subscriptionScope,
      events,
      askQueue: yield* Queue.unbounded<Effect.Effect<void, ACPError.Error | RequestError>>(),
      asks: new Map(),
      listener,
    }
    yield* Queue.take(subscription.askQueue).pipe(
      Effect.flatten,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("ACP ask reply failed", cause),
      ),
      Effect.forever,
      Effect.forkIn(subscriptionScope),
    )
    const turn: Turn = { ctx, state, subscription, cancelled: yield* Deferred.make<void>() }
    yield* adoptKnownDescendants(state, listener)
    listener.activeTurn = turn
    return { ...turn, background: undefined }
  })

  const take = (subscription: Subscription) =>
    Queue.take(subscription.events).pipe(
      Effect.catch((error) =>
        Cause.isDone(error) ? Effect.fail(new ACPError.ServerUnavailableError()) : ACPClient.classify(error),
      ),
    )

  const routeAsk = (turn: Turn, ask: AskRequest, sourceDepth: number) =>
    Effect.gen(function* () {
      const source = turn.subscription.listener
      const request = ask.kind === "permission" ? ask.event.data : ask.form
      const sessionID = request.sessionID
      const candidates = [...listeners]
        .filter((listener) => listener !== source && !listener.closed)
        .flatMap((listener) => {
          const depth = listener.depth.get(sessionID)
          return depth !== undefined && depth < sourceDepth ? [{ listener, depth }] : []
        })
        .toSorted((left, right) => left.depth - right.depth)
      for (const candidate of candidates) {
        const result = yield* candidate.listener.claimAsk(ask)
        if (result !== "rejected") return
      }
      if (!source.closed) yield* source.claimAsk(ask)
    })

  const interpret = (turn: Turn, output: ACPTranslate.Output) => {
    switch (output._tag) {
      case "SessionUpdate":
        return ACPPermission.withCompletedDiffs(output.update, output.diff, turn.ctx.cwd).pipe(
          Effect.flatMap((update) => input.connection.sessionUpdate({ sessionId: turn.ctx.sessionID, update })),
        )
      case "ChildUpdate":
        return Effect.gen(function* () {
          if (output.update.type !== "update")
            return yield* input.connection.extNotification(ACPChild.UpdateMethod, output.update)
          const update = yield* ACPPermission.withCompletedDiffs(output.update.update, output.diff, turn.ctx.cwd)
          return yield* input.connection.extNotification(ACPChild.UpdateMethod, { ...output.update, update })
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("ACP child session update failed", cause),
          ),
        )
      case "PermissionAsk":
        return routeAsk(
          turn,
          { kind: "permission", event: output.event, ...(output.tool ? { tool: output.tool } : {}) },
          output.child?.depth ?? 0,
        )
      case "FormAsk":
        return Effect.gen(function* () {
          const capabilities = yield* Ref.get(input.capabilities)
          const requestedSchema = ACPElicitation.requestedSchema(output.form, capabilities)
          if (!requestedSchema) {
            const key = `${output.form.sessionID}:${output.form.id}`
            if (seen.has(key) || settledAsks.has(key)) return
            rememberSeen(key)
            return yield* ACPElicitation.cancelUnshown(input.client, output.form)
          }
          yield* routeAsk(turn, { kind: "form", form: output.form, requestedSchema }, output.child?.depth ?? 0)
        })
      case "AskSettled":
        return withdraw(turn.subscription, output.id)
    }
  }

  const withdraw = Effect.fnUntraced(function* (subscription: Subscription, id: string) {
    const ask = subscription.asks.get(id)
    if (!ask) return
    subscription.asks.delete(id)
    yield* Deferred.succeed(ask.settled, undefined)
  })

  const advance = Effect.fnUntraced(function* (turn: Turn, event: OpenCodeEvent) {
    // A script can move to the background while one of its permissions is still pending.
    if (event.type === "session.tool.success" && typeof event.data.metadata?.jobID === "string") {
      for (const ask of turn.subscription.asks.values()) {
        if (ask.sessionID !== event.data.sessionID || ask.tool !== event.data.id) continue
        ask.tool = undefined
        ask.promptID = undefined
      }
    }
    // Permission.assert silently removes interrupted tool requests. Other sessions can still be running.
    if (event.type === "session.execution.interrupted") {
      for (const [id, ask] of turn.subscription.asks) {
        if (!ask.tool || ask.sessionID !== event.data.sessionID) continue
        yield* withdraw(turn.subscription, id)
        yield* Ref.update(turn.state, (state) => {
          const asks = new Set(state.asks)
          asks.delete(id)
          return { ...state, asks }
        })
      }
    }
    const listener = turn.subscription.listener
    const sourceSession = eventSessionID(event)
    if (listener.adoptedVersion !== lineageVersion) yield* adoptKnownDescendants(turn.state, listener)
    const seq = durableSeq(event)
    const seen = event.type === "session.created" ? listener.consumed.get(event.data.sessionID) : undefined
    const staleCreated =
      event.type === "session.created" &&
      event.data.parentID !== undefined &&
      seq !== undefined &&
      ((seq > 0 && createdDecisions.get(`${event.data.sessionID}:${seq}`) === "stale") ||
        (seen !== undefined && !seen.active && seq <= seen.seq))
    if (staleCreated) {
      const state = yield* Ref.get(turn.state)
      return { state, outputs: [] }
    }
    const active = lifecycleActive(event)
    if (sourceSession !== undefined && seq !== undefined && active !== undefined) {
      const known = listener.consumed.get(sourceSession)
      if (known === undefined || seq > known.seq) {
        recordConsumed(sourceSession, { seq, active }, listener)
      }
    }
    const folded = yield* Ref.modify(turn.state, (current) => {
      const next = ACPTranslate.fold(current, event, turn.ctx)
      return [next, next.state]
    })
    yield* Effect.forEach(folded.outputs, (output) => interpret(turn, output), { discard: true })
    return folded
  })

  const backgroundTurn = Effect.fnUntraced(function* (turn: Turn) {
    const next: Turn = {
      ctx: { ...turn.ctx, start: undefined },
      state: yield* Ref.make({ ...(yield* Ref.get(turn.state)), started: false }),
      subscription: turn.subscription,
      cancelled: yield* Deferred.make<void>(),
    }
    turn.subscription.listener.activeTurn = next
    return next
  })

  const consume = Effect.fnUntraced(function* (turn: Prompt) {
    while (true) {
      const event = yield* take(turn.subscription)
      if (typeof event === "string") continue
      // An idle session can wake even after we submit a prompt, up to its matching delivery.
      if (turn.background) {
        if (
          event.type !== "session.inbox.delivered" ||
          event.data.sessionID !== turn.ctx.sessionID ||
          event.data.inboxID !== turn.ctx.start?.id
        ) {
          yield* advance(turn.background, event)
          continue
        }
        yield* Ref.set(turn.state, inherit(yield* Ref.get(turn.background.state)))
        turn.background = undefined
        turn.subscription.listener.activeTurn = turn
      }
      const folded = yield* advance(turn, event)
      if (!folded.terminal) continue
      // Keep reading settlements even when a foreground reply is queued behind a child's dialog.
      turn.background = yield* backgroundTurn(turn)
      while ([...turn.subscription.asks.values()].some((ask) => ask.promptID === turn.ctx.start?.id)) {
        const next = yield* take(turn.subscription)
        if (typeof next !== "string") yield* advance(turn.background, next)
      }
      return folded.terminal
    }
  })

  const followBackground = Effect.fnUntraced(function* (turn: Turn) {
    // Keep consuming replies that settle outstanding child asks, even when the parent goes idle.
    while (true) {
      const event = yield* take(turn.subscription)
      if (event === "prompt") return
      if (event !== "replied") yield* advance(turn, event)
    }
  })

  const submitSynthetic = Effect.fnUntraced(function* (attached: Attached, prompt: ACPPrompt.Prepared) {
    const sessionID = attached.id
    if (prompt.synthetic.length > 0) {
      yield* input.client.session
        .synthetic({
          sessionID,
          text: prompt.synthetic.join("\n\n"),
          description: "ACP embedded context",
          delivery: "steer",
          resume: false,
        })
        .pipe(Effect.catch(ACPClient.classify))
    }
  })

  const submit = Effect.fnUntraced(function* (attached: Attached, prompt: ACPPrompt.Prepared) {
    const sessionID = attached.id
    yield* submitSynthetic(attached, prompt)
    if (prompt.start.type === "compaction") {
      yield* input.client.session.compact({ sessionID, id: prompt.start.id }).pipe(Effect.catch(ACPClient.classify))
      return
    }
    const command = prompt.command
    if (command) {
      yield* input.client.session
        .command({
          sessionID,
          name: command.name,
          text: prompt.slash?.args ?? "",
          files: prompt.files,
          delivery: "steer",
        })
        .pipe(Effect.catch(ACPClient.classify))
      return
    }
    yield* input.client.session
      .prompt({
        sessionID,
        id: prompt.start.id,
        text: prompt.text,
        files: prompt.files,
        ...(prompt.skills.length > 0 ? { skills: prompt.skills } : {}),
        delivery: "steer",
      })
      .pipe(Effect.catch(ACPClient.classify))
  })

  const interrupt = (sessionID: Session.ID) =>
    input.client.session
      .interrupt({ sessionID })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("ACP server interrupt failed", cause),
        ),
      )

  const windDown = Effect.fnUntraced(function* (
    turn: Turn,
    events: Fiber.Fiber<ACPTranslate.Terminal, ACPError.Failure>,
  ) {
    yield* Deferred.succeed(turn.cancelled, undefined)
    yield* interrupt(turn.ctx.sessionID)
    if (!(yield* Ref.get(turn.state)).started) return
    if (Option.exists(yield* Fiber.await(events).pipe(Effect.timeoutOption(drainTimeout)), Exit.isSuccess)) return
    yield* Fiber.interrupt(events)
    const abandoned = ACPTranslate.abandon(yield* Ref.get(turn.state), turn.ctx)
    yield* Ref.set(turn.state, abandoned.state)
    yield* Effect.forEach(abandoned.outputs, (output) => interpret(turn, output), { discard: true }).pipe(Effect.ignore)
  })

  const execute = (attached: Attached, prompt: ACPPrompt.Prepared, turn: Prompt) =>
    Effect.gen(function* () {
      // The feed opens with `server.connected`, so every event the submission causes comes after it.
      if (!turn.background) {
        const connected = yield* take(turn.subscription)
        if (typeof connected === "string" || connected.type !== "server.connected")
          return yield* Effect.die(new Error("expected server.connected"))
        yield* adoptKnownDescendants(turn.state, turn.subscription.listener)
        turn.subscription.listener.ready = true
      }
      const events = yield* consume(turn).pipe(Effect.forkScoped)
      return yield* Effect.gen(function* () {
        yield* submit(attached, prompt)
        if (prompt.command) return "succeeded" as const
        return yield* Fiber.join(events)
      }).pipe(Effect.onInterrupt(() => windDown(turn, events)))
    }).pipe(Effect.scoped)

  const handoff = Effect.fnUntraced(function* (
    attached: Attached,
    turn: Prompt,
    exit: Exit.Exit<ACPTranslate.Terminal, ACPError.Failure>,
  ) {
    const close = Scope.close(turn.subscription.scope, Exit.void)
    if (!turn.background && Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) return yield* close
    const state = yield* Ref.get(turn.state)
    // A cancelled prompt may already have scheduled work that will wake this session.
    if (!turn.background && Exit.isFailure(exit) && !state.started && !ACPTranslate.pending(state)) {
      if (state.children.size > 0) backgrounds.set(attached, { state: turn.state })
      return yield* close
    }
    const responded = yield* ACPConnection.Responded
    const next = turn.background ?? (yield* backgroundTurn(turn))
    // MCP events and job completions can wake an idle session repeatedly without a known child or shell.
    // Returning normally transfers the subscription to open(); errors and session teardown close it.
    const background = Effect.withFiber((fiber) => {
      backgrounds.set(attached, { state: next.state, active: { turn: next, fiber } })
      return Effect.exit(responded).pipe(Effect.andThen(followBackground(next)), Effect.interruptible)
    }).pipe(
      Effect.onError(() => {
        backgrounds.delete(attached)
        return close
      }),
      Effect.ignore,
      Effect.withSpan("cli.acp.turn.background"),
    )
    yield* input.sessions.fork(attached, background).pipe(Effect.catchTag("ACPSessionNotFoundError", () => close))
  })

  const settle = Effect.fnUntraced(function* (
    attached: Attached,
    current: ACPTranslate.TurnState,
    exit: Exit.Exit<ACPTranslate.Terminal, ACPError.Failure>,
  ) {
    if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) return yield* Effect.failCause(exit.cause)
    const terminal = Exit.isSuccess(exit) ? exit.value : "interrupted"
    const failure = terminal === "interrupted" ? undefined : ACPTranslate.failure(current)
    if (failure) return yield* failure
    yield* sendUsageUpdate(attached, current)
    const cancelledWhileSettling = Exit.isFailure(yield* Effect.exit(Effect.interruptible(Effect.void)))
    return ACPTranslate.response(current, attached.id, cancelledWhileSettling ? "interrupted" : terminal)
  })

  const sendUsageUpdate = Effect.fn("cli.acp.turn.usage")(
    function* (attached: Attached, state: ACPTranslate.TurnState) {
      const used = state.usage ? TokenUsage.total(state.usage.last) : 0
      if (!used) return
      const catalog = yield* input.catalog.get(attached.cwd)
      const model = findModel(catalog.models, currentModel(catalog, yield* Ref.get(attached.selection)))
      if (!model?.limit.context) return
      const [info, subagents] = yield* Effect.all(
        [
          input.client.session.get({ sessionID: attached.id }).pipe(Effect.catch(ACPClient.classify)),
          subagentCost(input.client, attached.id),
        ],
        { concurrency: "unbounded" },
      )
      yield* input.connection.sessionUpdate({
        sessionId: attached.id,
        update: {
          sessionUpdate: "usage_update",
          used,
          size: model.limit.context,
          // Subagents record their spend on their own sessions; the session's cost includes them, as the TUI's does.
          cost: { amount: info.cost + subagents, currency: "USD" },
        },
      })
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("ACP usage update failed", cause),
    ),
  )

  // Only command submission, prompt execution and the last check in settle are interruptible, so a response follows.
  const run = Effect.fn("cli.acp.turn.run")(function* (params: PromptRequest) {
    const attached = yield* input.sessions.require(params.sessionId)
    yield* input.sessions.restoreMcp(attached)
    const prompt = yield* ACPPrompt.prepare(yield* input.catalog.get(attached.cwd), params.prompt)
    // Commands don't have a matching inbox delivery. Leave the existing consumer running.
    if (prompt.command && backgrounds.get(attached)?.active) {
      const exit = yield* submit(attached, prompt).pipe(
        Effect.as("succeeded" as const),
        Effect.onInterrupt(() => interrupt(attached.id)),
        Effect.interruptible,
        Effect.exit,
      )
      return yield* settle(attached, ACPTranslate.initial, exit)
    }
    const capabilities = yield* Ref.get(input.capabilities)
    const state = yield* Ref.make(ACPTranslate.initial)
    const exit = yield* Effect.acquireUseRelease(
      open(
        attached,
        {
          sessionID: attached.id,
          cwd: attached.cwd,
          start: prompt.start,
          childUpdates: capabilities.childSessionUpdates,
          compaction: capabilities.compaction,
        },
        state,
      ),
      (turn) => execute(attached, prompt, turn),
      (turn, exit) => handoff(attached, turn, exit),
    ).pipe(Effect.interruptible, Effect.exit)
    return yield* settle(attached, yield* Ref.get(state), exit)
  })

  return {
    prompt: Effect.fnUntraced(function* (params, signal) {
      // Synchronous and before setup, so concurrent prompts cannot both register and an early cancel still applies.
      const turn = yield* Effect.withFiber((fiber) => {
        if (FiberMap.hasUnsafe(turns, params.sessionId)) {
          return Effect.fail(
            new ACPError.ServiceFailureError({
              safeMessage: `Session already has an active ACP prompt: ${params.sessionId}`,
              service: "session",
            }),
          )
        }
        const forked = Effect.runForkWith(fiber.context)(run(params), { uninterruptible: true })
        FiberMap.setUnsafe(turns, params.sessionId, forked)
        return Effect.succeed(forked)
      })
      // A `$/cancel_request` for this prompt cancels its turn like `session/cancel`, rather than failing the request.
      yield* aborted(signal).pipe(Effect.andThen(Fiber.interrupt(turn)), Effect.forkChild)
      return yield* Fiber.join(turn)
    }),
    steer: Effect.fn("cli.acp.turn.steer")(function* (params) {
      const attached = yield* input.sessions.require(params.sessionId)
      const active = yield* input.client.session.active().pipe(Effect.catch(ACPClient.classify))
      if (!(attached.id in active)) return { outcome: "promptRequired", reason: "noRunningTurn" } as const
      const prompt = yield* ACPPrompt.prepare(yield* input.catalog.get(attached.cwd), params.prompt)
      yield* submitSynthetic(attached, prompt)
      // Without resume, a session that went idle after the check keeps the steer queued instead of starting a turn.
      yield* input.client.session
        .prompt({
          sessionID: attached.id,
          id: prompt.start.id,
          text: prompt.text,
          files: prompt.files,
          ...(prompt.skills.length > 0 ? { skills: prompt.skills } : {}),
          delivery: "steer",
          resume: false,
        })
        .pipe(Effect.catch(ACPClient.classify))
      return { outcome: "injected" } as const
    }),
    cancel: Effect.fnUntraced(function* (params) {
      yield* FiberMap.remove(turns, params.sessionId)
    }),
    close: Effect.fn("cli.acp.turn.close")(function* (sessionID) {
      if (FiberMap.hasUnsafe(turns, sessionID)) return yield* FiberMap.remove(turns, sessionID)
      yield* ACPClient.decodeSessionID(sessionID).pipe(
        Effect.flatMap((id) => input.client.session.interrupt({ sessionID: id })),
        Effect.catchTag(["ACPInvalidRequestError", "SessionNotFoundError"], () => Effect.void),
        Effect.catch(ACPClient.classify),
      )
    }),
  } satisfies Interface
})

function inherit(state: ACPTranslate.TurnState): ACPTranslate.TurnState {
  return {
    ...ACPTranslate.initial,
    children: state.children,
    openChildren: state.openChildren,
    shells: state.shells,
    asks: state.asks,
    streamed: state.streamed,
    tools: state.tools,
  }
}

function subagentCost(client: OpenCodeClient, sessionID: Session.ID): Effect.Effect<number, ACPError.Error> {
  return Stream.paginate(undefined, (cursor: Session.ListCursor | undefined) =>
    client.session.list(cursor ? { cursor, limit: 100 } : { parentID: sessionID, limit: 100 }).pipe(
      Effect.catch(ACPClient.classify),
      Effect.map((page) => [page.data, Option.fromNullishOr(page.cursor.next)] as const),
    ),
  ).pipe(
    Stream.mapEffect((child) => subagentCost(client, child.id).pipe(Effect.map((cost) => child.cost + cost)), {
      concurrency: 4,
    }),
    Stream.runFold(
      () => 0,
      (total, cost) => total + cost,
    ),
  )
}

function aborted(signal: AbortSignal) {
  return Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void)
    const abort = () => resume(Effect.void)
    signal.addEventListener("abort", abort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", abort))
  })
}

export * as ACPTurn from "./turn"
