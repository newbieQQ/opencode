import { describe, expect, test } from "bun:test"
import type { AnyRequest, CreateElicitationResponse, RequestPermissionResponse } from "@agentclientprotocol/sdk"
import type { OpenCodeEventEncoded } from "@opencode/protocol/groups/event"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"
import {
  childCreated,
  delivered,
  durableEvent,
  fileDiff,
  ephemeralEvent,
  interrupted,
  makeSession,
  permissionAsked,
  startSession,
  startWire,
  succeeded,
  textDelta,
  toolCalled,
  toolStarted,
  toolSucceeded,
  turn,
  type Wire,
} from "./wire-fixture"

const allowOnce = () => ({ outcome: { outcome: "selected", optionId: "once" } }) as const

describe("acp permissions over the wire", () => {
  test("forwards allow-once and allow-always selections to the server", async () => {
    const selections: Record<string, () => RequestPermissionResponse> = {
      call_once: allowOnce,
      call_always: () => ({ outcome: { outcome: "selected", optionId: "always" } }),
      perm_selected_reject: () => ({ outcome: { outcome: "selected", optionId: "reject" } }),
      perm_cancelled: () => ({ outcome: { outcome: "cancelled" } }),
      perm_failed: () => {
        throw new Error("client permission UI failed")
      },
    }
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) =>
        turn(
          sessionID,
          id,
          toolStarted(sessionID, "call_once", "shell"),
          toolCalled(sessionID, "call_once", { command: "printf hello" }),
          toolStarted(sessionID, "call_always", "read"),
          toolCalled(sessionID, "call_always", { path: "/workspace/file.ts" }),
          permissionAsked(sessionID, "perm_once", {
            action: "shell",
            save: ["printf *"],
            metadata: { command: "printf hello" },
            source: { type: "tool", messageID: "msg_allow", id: "call_once" },
          }),
          permissionAsked(sessionID, "perm_always", {
            action: "read",
            save: ["*"],
            metadata: { path: "/workspace/file.ts" },
            source: { type: "tool", messageID: "msg_allow", id: "call_always" },
          }),
          permissionAsked(sessionID, "perm_selected_reject"),
          permissionAsked(sessionID, "perm_cancelled"),
          permissionAsked(sessionID, "perm_failed"),
        ),
      permission: (request) => selections[request.toolCall.toolCallId](),
    })

    expect(await acp.prompt(acp.sessionId, "hello")).toMatchObject({ stopReason: "end_turn" })

    expect(acp.permissions[0]).toMatchObject({
      sessionId: acp.sessionId,
      toolCall: {
        toolCallId: "call_once",
        status: "pending",
        title: "printf hello",
        kind: "execute",
        locations: [{ path: "/workspace" }],
        rawInput: { command: "printf hello", cwd: "/workspace" },
      },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "always", kind: "allow_always", name: "Always allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    })
    expect(acp.permissions[1]).toMatchObject({
      sessionId: acp.sessionId,
      toolCall: {
        toolCallId: "call_always",
        status: "pending",
        title: "/workspace/file.ts",
        kind: "read",
        locations: [{ path: "/workspace/file.ts" }],
        rawInput: { path: "/workspace/file.ts" },
      },
    })
    expect(decisions(acp)).toEqual([
      ["perm_once", "once"],
      ["perm_always", "always"],
      ["perm_selected_reject", "reject"],
      ["perm_cancelled", "reject"],
      ["perm_failed", "reject"],
    ])
  })

  test("omits Always allow when a permission request has no save patterns", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) =>
        turn(sessionID, id, permissionAsked(sessionID, "perm_nosave", { action: "shell" })),
      permission: allowOnce,
    })

    expect(await acp.prompt(acp.sessionId, "hello")).toMatchObject({ stopReason: "end_turn" })
    expect(acp.permissions[0]?.options).toEqual([
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject", kind: "reject_once", name: "Reject" },
    ])
  })

  test("shows the reason a permission hook gives for asking", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) =>
        turn(
          sessionID,
          id,
          permissionAsked(sessionID, "perm_reason", { action: "shell", message: "Flagged by policy" }),
          permissionAsked(sessionID, "perm_plain", { action: "shell" }),
        ),
      permission: allowOnce,
    })

    expect(await acp.prompt(acp.sessionId, "hello")).toMatchObject({ stopReason: "end_turn" })
    expect(acp.permissions.map((request) => request.toolCall.content)).toEqual([
      [{ type: "content", content: { type: "text", text: "Flagged by policy" } }],
      undefined,
    ])
  })

  test.each<[string, string, string, (sessionID: string, id: string) => OpenCodeEventEncoded]>([
    ["session/request_permission", "perm", "reject", (sessionID, id) => permissionAsked(sessionID, id)],
    ["elicitation/create", "frm", "cancelled", (sessionID, id) => question(sessionID, id)],
  ])(
    "cancelling the turn cancels its pending %s and settles queued asks without sending them",
    async (method, prefix, outcome, ask) => {
      const pendingUntilAborted =
        <Response>(cancelled: Response) =>
        (_request: unknown, signal: AbortSignal) =>
          new Promise<Response>((resolve) => signal.addEventListener("abort", () => resolve(cancelled), { once: true }))
      await using acp = await startSession({
        capabilities: { elicitation: true },
        onPrompt: ({ sessionID, id }) => [
          delivered(sessionID, id),
          ask(sessionID, `${prefix}_pending`),
          ask(sessionID, `${prefix}_queued`),
        ],
        onInterrupt: ({ sessionID }) => [interrupted(sessionID)],
        permission: pendingUntilAborted<RequestPermissionResponse>({ outcome: { outcome: "cancelled" } }),
        elicitation: pendingUntilAborted<CreateElicitationResponse>({ action: "cancel" }),
      })

      const prompt = acp.prompt(acp.sessionId, "hello")
      await acp.until(() => acp.permissions.length + acp.elicitations.length === 1, "the pending ask")
      await acp.notify("session/cancel", { sessionId: acp.sessionId })

      expect(await prompt).toMatchObject({ stopReason: "cancelled" })
      const settled = () => [
        ...acp.server.replies.map((reply) => [reply.requestID, reply.decision]),
        ...acp.server.cancelledForms.map((form) => [form.formID, "cancelled"]),
      ]
      await acp.until(() => settled().length === 2, "both asks settled")
      expect(settled()).toEqual([
        [`${prefix}_pending`, outcome],
        [`${prefix}_queued`, outcome],
      ])
      expect(acp.server.repliedForms).toEqual([])
      const asked = acp.received.filter(
        (message): message is AnyRequest => "method" in message && "id" in message && message.method === method,
      )
      expect(asked).toHaveLength(1)
      expect(acp.received).toContainEqual({
        jsonrpc: "2.0",
        method: "$/cancel_request",
        params: { requestId: asked[0]?.id },
      })
    },
  )

  test("withdraws a child's permission settled elsewhere after a sibling wakes the parent", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) =>
        turn(
          sessionID,
          id,
          childCreated("ses_first", sessionID, "First"),
          childCreated("ses_second", sessionID, "Second"),
        ),
      permission: untilWithdrawn,
    })
    const sessionID = acp.sessionId
    await acp.prompt(sessionID, "launch")
    acp.server.send(permissionAsked("ses_first", "perm_first"))
    await acp.until(() => acp.permissions.length === 1, "child permission")
    acp.server.send(
      succeeded("ses_second"),
      ...turn(sessionID, "msg_second"),
      ephemeralEvent("permission.replied", { sessionID: "ses_first", requestID: "perm_first", reply: "once" }),
      succeeded("ses_first"),
      ...turn(sessionID, "msg_first", textDelta(sessionID, "msg_reply", "first finished")),
    )

    await acp.waitForUpdate(
      ({ update }) => update.sessionUpdate === "agent_message_chunk" && update.messageId === "msg_reply",
    )
    await acp.until(() => acp.received.some((message) => "method" in message && message.method === "$/cancel_request"))
    expect(acp.server.replies).toEqual([])
  })

  test("keeps a wake's outstanding child permissions across a new prompt", async () => {
    const first = Promise.withResolvers<RequestPermissionResponse>()
    await using acp = await startSession({
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id) : turn(sessionID, id, textDelta(sessionID, "msg_next", "next")),
      permission: (request) => (request.toolCall.toolCallId === "ses_first:perm_first" ? first.promise : allowOnce()),
    })
    const sessionID = acp.sessionId
    await acp.prompt(sessionID, "launch")
    acp.server.send(
      ...turn(
        sessionID,
        "msg_wake",
        childCreated("ses_first", sessionID, "First"),
        childCreated("ses_second", sessionID, "Second"),
        permissionAsked("ses_first", "perm_first"),
        permissionAsked("ses_second", "perm_second"),
      ),
    )
    await acp.until(() => acp.permissions.length === 1, "first child permission")
    expect((await acp.prompt(sessionID, "next")).stopReason).toBe("end_turn")
    expect(acp.received.some((message) => "method" in message && message.method === "$/cancel_request")).toBe(false)
    expect(acp.server.replies).toEqual([])
    first.resolve(allowOnce())
    await acp.until(() => acp.server.replies.length === 2, "both children answered")
    expect(decisions(acp)).toEqual([
      ["perm_first", "once"],
      ["perm_second", "once"],
    ])
  })

  test("keeps a wake's pending permission until another client answers it during prompt admission", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id) : [textDelta(sessionID, "msg_wake_reply", "waiting")],
      permission: untilWithdrawn,
    })
    const sessionID = acp.sessionId
    await acp.prompt(sessionID, "launch")
    acp.server.send(delivered(sessionID, "msg_wake"), permissionAsked(sessionID, "perm_wake"))
    await acp.until(() => acp.permissions.length === 1, "wake permission")
    const prompt = acp.prompt(sessionID, "next")
    await acp.waitForUpdate(({ update }) => update.sessionUpdate === "agent_message_chunk")
    const cancelled = () => acp.received.some((message) => "method" in message && message.method === "$/cancel_request")
    expect(cancelled()).toBe(false)
    acp.server.send(
      ephemeralEvent("permission.replied", { sessionID, requestID: "perm_wake", reply: "once" }),
      ...turn(sessionID, acp.server.prompts[1].id),
    )
    expect((await prompt).stopReason).toBe("end_turn")
    await acp.until(cancelled)
    expect(acp.server.replies).toEqual([])
  })

  test("a child's permission during a later prompt does not hold up end_turn or its wake", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch"
          ? turn(sessionID, id, childCreated("ses_child", sessionID, "First"))
          : turn(sessionID, id, permissionAsked("ses_child", "perm_child")),
      permission: untilWithdrawn,
    })
    const sessionID = acp.sessionId
    await acp.prompt(sessionID, "launch")
    const next = acp.prompt(sessionID, "next")
    await acp.until(() => acp.permissions.length === 1)
    expect((await next).stopReason).toBe("end_turn")
    acp.server.send(
      ephemeralEvent("permission.replied", { sessionID: "ses_child", requestID: "perm_child", reply: "once" }),
      succeeded("ses_child"),
      ...turn(sessionID, "msg_notice", textDelta(sessionID, "msg_reply", "finished")),
    )
    await acp.waitForUpdate(({ update }) => update.sessionUpdate === "agent_message_chunk")
    await acp.until(() => acp.received.some((message) => "method" in message && message.method === "$/cancel_request"))
    expect(decisions(acp)).toEqual([])
  })

  test("settles a queued prompt permission answered elsewhere while a child waits", async () => {
    const child = Promise.withResolvers<RequestPermissionResponse>()
    await using acp = await startSession({
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch"
          ? turn(sessionID, id, childCreated("ses_child", sessionID, "First"))
          : [
              ...turn(sessionID, id, permissionAsked(sessionID, "perm_parent")),
              ephemeralEvent("permission.replied", { sessionID, requestID: "perm_parent", reply: "once" }),
            ],
      permission: () => child.promise,
    })
    const sessionID = acp.sessionId
    await acp.prompt(sessionID, "launch")
    acp.server.send(permissionAsked("ses_child", "perm_child"))
    await acp.until(() => acp.permissions.length === 1)
    expect((await acp.prompt(sessionID, "next")).stopReason).toBe("end_turn")
    child.resolve(allowOnce())
    acp.server.send(permissionAsked("ses_child", "perm_later"))
    await acp.until(() => acp.server.replies.some((reply) => reply.requestID === "perm_later"))
    expect(decisions(acp)).toEqual([
      ["perm_child", "once"],
      ["perm_later", "once"],
    ])
  })

  test("cancelling the next prompt leaves older child permissions and forms open", async () => {
    const child = Promise.withResolvers<RequestPermissionResponse>()
    await using acp = await startSession({
      capabilities: { elicitation: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch"
          ? turn(sessionID, id, childCreated("ses_child", sessionID, "First"))
          : [delivered(sessionID, id), textDelta(sessionID, "msg_next", "next")],
      onInterrupt: ({ sessionID }) => [interrupted(sessionID)],
      permission: () => child.promise,
      elicitation: () => ({ action: "accept", content: { q0: "Bun" } }),
    })
    const sessionID = acp.sessionId
    await acp.prompt(sessionID, "launch")
    acp.server.send(
      permissionAsked("ses_child", "perm_child", {
        source: { type: "tool", messageID: "msg_child", id: "call_child" },
      }),
      question("ses_child", "frm_child"),
    )
    await acp.until(() => acp.permissions.length === 1)
    const next = acp.prompt(sessionID, "next")
    await acp.waitForUpdate(({ update }) => update.sessionUpdate === "agent_message_chunk")
    await acp.notify("session/cancel", { sessionId: sessionID })
    expect((await next).stopReason).toBe("cancelled")
    expect(acp.received.some((message) => "method" in message && message.method === "$/cancel_request")).toBe(false)
    child.resolve(allowOnce())
    await acp.until(() => acp.server.repliedForms.length === 1)
    expect(decisions(acp)).toEqual([["perm_child", "once"]])
    expect(acp.server.cancelledForms).toEqual([])
  })

  test.each([
    ["before", "cancelled"],
    ["during", "cancelled"],
    ["during", "end_turn"],
  ] as const)("keeps an image job's permission raised %s a later prompt (%s)", async (when, reason) => {
    const overwrite = Promise.withResolvers<RequestPermissionResponse>()
    await using acp = await startSession({
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch"
          ? turn(
              sessionID,
              id,
              toolStarted(sessionID, "call_image", "generate_image"),
              toolCalled(sessionID, "call_image", { path: "art.png" }),
              toolSucceeded(sessionID, "call_image", { jobID: "img_1" }, "started"),
            )
          : [delivered(sessionID, id), textDelta(sessionID, "msg_next", "next")],
      onInterrupt: ({ sessionID }) => [interrupted(sessionID)],
      permission: () => overwrite.promise,
    })
    const sessionID = acp.sessionId
    await acp.prompt(sessionID, "launch")
    const ask = async () => {
      acp.server.send(
        permissionAsked(sessionID, "perm_overwrite", {
          action: "edit",
          resources: ["art.png"],
          source: { type: "tool", messageID: "msg_tools", id: "call_image" },
        }),
      )
      await acp.until(() => acp.permissions.length === 1)
    }
    if (when === "before") await ask()
    const next = acp.prompt(sessionID, "next")
    await acp.waitForUpdate(({ update }) => update.sessionUpdate === "agent_message_chunk")
    if (when === "during") await ask()
    if (reason === "cancelled") await acp.notify("session/cancel", { sessionId: sessionID })
    if (reason === "end_turn") acp.server.send(succeeded(sessionID))
    expect((await next).stopReason).toBe(reason)
    expect(decisions(acp)).toEqual([])
    expect(acp.received.some((message) => "method" in message && message.method === "$/cancel_request")).toBe(false)
    overwrite.resolve(allowOnce())
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_overwrite", "once"]])
  })

  test("a script moving to the background keeps its permission open without delaying end_turn", async () => {
    const pending = Promise.withResolvers<RequestPermissionResponse>()
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) => [
        delivered(sessionID, id),
        toolStarted(sessionID, "call_script", "execute"),
        toolCalled(sessionID, "call_script", { code: "return await tools.read({ path: 'file' })" }),
        permissionAsked(sessionID, "perm_read", {
          action: "read",
          source: { type: "tool", messageID: "msg_tools", id: "call_script" },
        }),
      ],
      permission: () => pending.promise,
    })
    const sessionID = acp.sessionId
    const prompt = acp.prompt(sessionID, "launch")
    await acp.until(() => acp.permissions.length === 1)
    acp.server.send(toolSucceeded(sessionID, "call_script", { jobID: "cm_1" }, "backgrounded"), succeeded(sessionID))
    expect((await prompt).stopReason).toBe("end_turn")
    pending.resolve(allowOnce())
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_read", "once"]])
  })

  test("withdraws an interrupted wake's tool permission before the next prompt asks", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id) : turn(sessionID, id, permissionAsked(sessionID, "perm_next")),
      permission: (request, signal) =>
        request.toolCall.toolCallId === "call_wake" ? untilWithdrawn(request, signal) : allowOnce(),
    })
    const sessionID = acp.sessionId
    await acp.prompt(sessionID, "launch")
    acp.server.send(
      delivered(sessionID, "msg_wake"),
      toolStarted(sessionID, "call_wake", "shell"),
      toolCalled(sessionID, "call_queued", { command: "pwd" }),
      permissionAsked(sessionID, "perm_wake", {
        source: { type: "tool", messageID: "msg_wake", id: "call_wake" },
      }),
      permissionAsked(sessionID, "perm_queued", {
        source: { type: "tool", messageID: "msg_wake", id: "call_queued" },
      }),
    )
    await acp.until(() => acp.permissions.length === 1)
    acp.server.send(interrupted(sessionID))
    expect((await acp.prompt(sessionID, "next")).stopReason).toBe("end_turn")
    expect(acp.received.filter((message) => "method" in message && message.method === "$/cancel_request")).toHaveLength(
      1,
    )
    expect(decisions(acp)).toEqual([["perm_next", "once"]])
  })

  test("lets a directly prompted child handle its own permissions and forms until closed", async () => {
    const child = "ses_child"
    const started = durableEvent("session.execution.started", { sessionID: child })
    await using acp = await startSession({
      capabilities: { elicitation: true },
      onPrompt: ({ sessionID, id }) =>
        sessionID === child
          ? turn(
              child,
              id,
              started,
              permissionAsked(child, "perm_child"),
              question(child, "frm_child"),
              childCreated("ses_nested", child, "Nested"),
              toolStarted("ses_nested", "call_read", "read"),
              toolCalled("ses_nested", "call_read", { path: "notes.md" }),
              permissionAsked("ses_nested", "perm_nested", {
                source: { type: "tool", messageID: "msg_tools", id: "call_read" },
              }),
              question("ses_nested", "frm_nested"),
              succeeded("ses_nested"),
            )
          : turn(sessionID, id, childCreated(child, sessionID, "Child"), succeeded(child)),
      permission: allowOnce,
      elicitation: () => ({ action: "accept", content: { q0: "Bun" } }),
    })
    await acp.prompt(acp.sessionId, "launch")
    acp.server.sessions.set(child, makeSession(child, { parentID: acp.sessionId }))
    await acp.request("session/resume", { sessionId: child, cwd: "/workspace", mcpServers: [] })
    await acp.prompt(child, "ask")
    acp.server.send(started, ...turn(child, "msg_wake", permissionAsked(child, "perm_wake")))
    await acp.until(() => acp.server.replies.some((reply) => reply.requestID === "perm_wake"))

    // Both listeners also see new descendants without a listener of their own after the prompt ends.
    acp.server.send(childCreated("ses_late", child, "Late"), permissionAsked("ses_late", "perm_late"))
    await acp.until(() => acp.server.replies.some((reply) => reply.requestID === "perm_late"))
    await acp.request("session/close", { sessionId: child })
    acp.server.send(started, permissionAsked(child, "perm_parent"))
    await acp.until(() => acp.server.replies.some((reply) => reply.requestID === "perm_parent"))
    expect(acp.permissions).toMatchObject([
      { sessionId: child },
      { sessionId: child, toolCall: { toolCallId: "ses_nested:call_read" } },
      { sessionId: child },
      { sessionId: child, toolCall: { toolCallId: "ses_late:perm_late" } },
      { sessionId: acp.sessionId },
    ])
    expect(decisions(acp)).toEqual([
      ["perm_child", "once"],
      ["perm_nested", "once"],
      ["perm_wake", "once"],
      ["perm_late", "once"],
      ["perm_parent", "once"],
    ])
    expect(acp.elicitations).toMatchObject([{ sessionId: child }, { sessionId: child }])
    expect(acp.server.repliedForms.map((reply) => reply.formID)).toEqual(["frm_child", "frm_nested"])
  })

  test("withdraws permission requests settled elsewhere and still asks the remaining one", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) => [
        delivered(sessionID, id),
        permissionAsked(sessionID, "perm_elsewhere"),
        permissionAsked(sessionID, "perm_queued"),
        permissionAsked(sessionID, "perm_remaining"),
      ],
      fetch: (request) => {
        if (request.path.endsWith("/permission/perm_remaining/reply")) acp.server.send(succeeded(acp.sessionId))
        return undefined
      },
      permission: (_request, signal) =>
        acp.permissions.length === 1
          ? new Promise((resolve) => {
              signal.addEventListener("abort", () => resolve({ outcome: { outcome: "cancelled" } }), { once: true })
            })
          : allowOnce(),
    })

    const prompt = acp.prompt(acp.sessionId, "hello")
    await acp.until(() => acp.permissions.length === 1, "permission request")
    acp.server.send(
      ephemeralEvent("permission.replied", { sessionID: acp.sessionId, requestID: "perm_queued", reply: "always" }),
      ephemeralEvent("permission.replied", { sessionID: acp.sessionId, requestID: "perm_elsewhere", reply: "always" }),
    )

    expect(await prompt).toMatchObject({ stopReason: "end_turn" })
    expect(acp.permissions.map((request) => request.toolCall.toolCallId)).toEqual(["perm_elsewhere", "perm_remaining"])
    expect(decisions(acp)).toEqual([["perm_remaining", "once"]])
    const cancels = acp.received.filter((message) => "method" in message && message.method === "$/cancel_request")
    expect(cancels).toHaveLength(1)
    expect(acp.logs).toEqual([])
  })
})

describe("acp nested permission handoff over the wire", () => {
  const child = "ses_child"

  test("parent root handles a child ask before that child root is opened", async () => {
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    await acp.prompt(acp.sessionId, "launch")
    acp.server.send(permissionAsked(child, "perm_early"))
    await within(acp.until(() => acp.permissions.length === 1, "parent popup"))
    expect(acp.permissions).toHaveLength(1)
    expect(acp.permissions[0]).toMatchObject({
      sessionId: acp.sessionId,
      toolCall: {
        toolCallId: `${child}:perm_early`,
        _meta: {
          "opencode/child-session": { id: child, parentID: acp.sessionId, depth: 1, title: "Child" },
        },
      },
    })
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_early", "once"]])
  })

  test("hands a parent-received ask to a late child root that becomes ready before the parent interprets it", async () => {
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    const rootPause = acp.pauseSubscription(acp.eventSubscriptions() - 1)
    acp.server.send(permissionAsked(child, "perm_handoff"))
    await rootPause.entered
    await openChild(acp, child, root)
    await acp.prompt(child, "ready")
    rootPause.release()
    await marker(acp, root, "ses_marker_handoff")
    expect(acp.permissions).toHaveLength(1)
    expect(acp.permissions[0]?.sessionId).toBe(child)
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_handoff", "once"]])
  })

  test("dedupes a child ask that enters from both the target broadcast and the parent relay before it is answered", async () => {
    const answered = Promise.withResolvers<RequestPermissionResponse>()
    const answeredForm = Promise.withResolvers<CreateElicitationResponse>()
    const calls = { permission: 0, elicitation: 0 }
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: () => {
        calls.permission++
        return answered.promise
      },
      elicitation: () => {
        calls.elicitation++
        return answeredForm.promise
      },
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    const rootGate = acp.eventSubscriptions() - 1
    await openChild(acp, child, root)
    await acp.prompt(child, "ready")
    acp.server.send(executionStarted(child))
    await within(
      acp.until(
        () =>
          acp.childUpdates.some(
            (update) => update.childSessionId === child && update.type === "status" && update.status === "running",
          ),
        "child open in parent state",
      ),
    )

    // The ask worker handles one ask at a time, so permission and form competition are verified in separate phases.
    const rootPause = acp.pauseSubscription(rootGate)
    acp.server.send(permissionAsked(child, "perm_dup"))
    await rootPause.entered
    await within(acp.until(() => acp.permissions.length === 1, "child permission shown"))
    expect(calls.permission).toBe(1)
    expect(acp.server.replies).toEqual([])
    rootPause.release()
    await marker(acp, root, "ses_marker_dup_permission")
    expect(acp.permissions).toHaveLength(1)
    expect(calls.permission).toBe(1)
    expect(acp.server.replies).toEqual([])
    answered.resolve(allowOnce())
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_dup", "once"]])

    const rootPauseForm = acp.pauseSubscription(rootGate)
    acp.server.send(question(child, "frm_dup"))
    await rootPauseForm.entered
    await within(acp.until(() => acp.elicitations.length === 1, "child form shown"))
    expect(calls.elicitation).toBe(1)
    expect(acp.server.repliedForms).toEqual([])
    rootPauseForm.release()
    await marker(acp, root, "ses_marker_dup_form")
    expect(acp.elicitations).toHaveLength(1)
    expect(calls.elicitation).toBe(1)
    expect(acp.server.repliedForms).toEqual([])
    answeredForm.resolve({ action: "accept", content: { q0: "Bun" } })
    await acp.until(() => acp.server.repliedForms.length === 1)
    expect(acp.server.repliedForms.map((form) => form.formID)).toEqual(["frm_dup"])
  })

  const settledCases = [
    {
      name: "permission.replied",
      ask: (id: string) => permissionAsked(child, id),
      settle: (id: string) =>
        ephemeralEvent("permission.replied", { sessionID: child, requestID: id, reply: "once" as const }),
      shown: (wire: Wire) => wire.permissions.length,
      settled: (wire: Wire) => wire.server.replies.length,
    },
    {
      name: "form.replied",
      ask: (id: string) => question(child, id),
      settle: (id: string) => ephemeralEvent("form.replied", { sessionID: child, id, answer: {} }),
      shown: (wire: Wire) => wire.elicitations.length,
      settled: (wire: Wire) => wire.server.repliedForms.length,
    },
    {
      name: "form.cancelled",
      ask: (id: string) => question(child, id),
      settle: (id: string) => ephemeralEvent("form.cancelled", { sessionID: child, id }),
      shown: (wire: Wire) => wire.elicitations.length,
      settled: (wire: Wire) => wire.server.repliedForms.length + wire.server.cancelledForms.length,
    },
  ] satisfies ReadonlyArray<{
    readonly name: string
    readonly ask: (id: string) => OpenCodeEventEncoded
    readonly settle: (id: string) => OpenCodeEventEncoded
    readonly shown: (wire: Wire) => number
    readonly settled: (wire: Wire) => number
  }>

  for (const item of settledCases) {
    test(`does not show a stale ask settled by a late child root (${item.name})`, async () => {
      await using acp = await startSession({
        capabilities: { elicitation: true, childSessionUpdates: true },
        onPrompt: ({ sessionID, id, text }) =>
          text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
        permission: allowOnce,
        elicitation: () => ({ action: "accept", content: { q0: "Bun" } }),
      })
      const root = acp.sessionId
      const askID = item.name.startsWith("permission") ? "perm_stale" : "frm_stale"
      await acp.prompt(root, "launch")
      const rootPause = acp.pauseSubscription(acp.eventSubscriptions() - 1)
      acp.server.send(item.ask(askID))
      await rootPause.entered
      await openChild(acp, child, root)
      await acp.prompt(child, "ready")
      acp.server.send(item.settle(askID))
      await marker(acp, child, "ses_marker_settle_seen")
      rootPause.release()
      await marker(acp, root, "ses_marker_stale")
      expect(item.shown(acp)).toBe(0)
      expect(item.settled(acp)).toBe(0)
    })
  }

  test("keeps parent handling when the handoff target closes before claiming the ask", async () => {
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    const rootPause = acp.pauseSubscription(acp.eventSubscriptions() - 1)
    acp.server.send(permissionAsked(child, "perm_close"))
    await rootPause.entered
    await openChild(acp, child, root)
    const childPause = acp.pauseNextSubscription()
    const pending = acp.prompt(child, "ready").catch(() => undefined)
    await childPause.entered
    // catalog, sessions, the root's live background subscription, and the child's paused subscription.
    expect(acp.eventSubscriptions()).toBe(4)
    await acp.request("session/close", { sessionId: child })
    childPause.release()
    await pending
    rootPause.release()
    await marker(acp, root, "ses_marker_close")
    expect(acp.permissions).toHaveLength(1)
    expect(acp.permissions[0]?.sessionId).toBe(root)
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_close", "once"]])
  })

  test("rejects a closing child root that is still ready and falls back to the parent", async () => {
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    await openChild(acp, child, root)
    const closeEntered = Promise.withResolvers<void>()
    const releaseClose = Promise.withResolvers<void>()
    acp.holdNextSubscriptionClose(async () => {
      closeEntered.resolve()
      await releaseClose.promise
    })
    await acp.prompt(child, "ready")
    const closing = acp.request("session/close", { sessionId: child })
    try {
      await closeEntered.promise
      acp.server.send(executionStarted(child), permissionAsked(child, "perm_closing"))
      await within(acp.until(() => acp.permissions.length === 1, "parent fallback permission"))
      expect(acp.permissions[0]?.sessionId).toBe(root)
      await acp.until(() => acp.server.replies.length === 1)
      expect(decisions(acp)).toEqual([["perm_closing", "once"]])
    } finally {
      releaseClose.resolve()
      await closing
    }
  })

  test("returns only unstarted grandchild permissions and forms to the parent when a late child root closes", async () => {
    const first = "ses_first"
    const second = "ses_second"
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch"
          ? turn(
              sessionID,
              id,
              childCreated(child, sessionID, "Child"),
              childCreated(first, child, "First"),
              childCreated(second, child, "Second"),
            )
          : turn(sessionID, id),
      permission: (request, signal) => (request.sessionId === child ? untilWithdrawn(request, signal) : allowOnce()),
      elicitation: () => ({ action: "accept", content: { q0: "Bun" } }),
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    const pause = acp.pauseSubscription(acp.eventSubscriptions() - 1)
    acp.server.send(
      permissionAsked(first, "perm_pending"),
      question(second, "frm_queued"),
      permissionAsked(second, "perm_elsewhere"),
      permissionAsked(second, "perm_queued"),
    )
    await pause.entered
    await openChild(acp, child, root)
    await acp.prompt(child, "ready")
    pause.release()
    await marker(acp, root, "ses_marker_queued")
    await acp.until(() => acp.permissions.length === 1)
    expect(acp.permissions[0]).toMatchObject({ sessionId: child, toolCall: { toolCallId: `${first}:perm_pending` } })
    expect(acp.elicitations).toEqual([])
    acp.server.send(
      ephemeralEvent("permission.replied", { sessionID: second, requestID: "perm_elsewhere", reply: "once" }),
    )
    await marker(acp, child, "ses_marker_settled", 2)

    await acp.request("session/close", { sessionId: child })
    acp.server.send(permissionAsked(second, "perm_after"))
    await acp.until(() => acp.server.replies.some((reply) => reply.requestID === "perm_after"))
    expect(cancelRequests(acp)).toHaveLength(1)
    expect(acp.server.requests.filter((request) => request.path.endsWith("/reply"))).toMatchObject([
      { path: `/api/session/${first}/permission/perm_pending/reply`, body: { decision: "reject" } },
      { path: `/api/session/${second}/form/frm_queued/reply`, body: { answer: { q0: "Bun" } } },
      { path: `/api/session/${second}/permission/perm_queued/reply`, body: { decision: "once" } },
      { path: `/api/session/${second}/permission/perm_after/reply`, body: { decision: "once" } },
    ])
    expect(acp.permissions.slice(1)).toMatchObject([
      { sessionId: root, toolCall: { toolCallId: `${second}:perm_queued` } },
      { sessionId: root, toolCall: { toolCallId: `${second}:perm_after` } },
    ])
    expect(acp.elicitations).toMatchObject([{ sessionId: root, message: "Second: Questions" }])
    expect(acp.server.cancelledForms).toEqual([])
  })

  test("hands child-root asks across a reused background subscription and withdraws them from another client", async () => {
    const grand = "ses_grand_reuse"
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) => {
        if (text === "launch") return turn(sessionID, id, childCreated(child, sessionID, "Child"))
        if (sessionID === child && text === "first") return turn(sessionID, id, childCreated(grand, sessionID, "Grand"))
        if (sessionID === child && text === "handoff")
          return turn(
            sessionID,
            id,
            executionStarted(grand),
            toolStarted(grand, "call_g", "read"),
            toolCalled(grand, "call_g", { path: "/workspace/file.ts" }),
            permissionAsked(grand, "perm_g", {
              action: "read",
              source: { type: "tool", messageID: "msg_tools", id: "call_g" },
            }),
            question(grand, "frm_g", {
              title: "Grand questions",
              metadata: { kind: "question", tool: { id: "call_g" } },
            }),
            permissionAsked(sessionID, "perm_self", { action: "shell" }),
          )
        return turn(sessionID, id)
      },
      permission: (request, signal) =>
        request.toolCall.toolCallId === `${grand}:call_g` ? untilWithdrawn(request, signal) : allowOnce(),
      elicitation: (_request, signal) =>
        new Promise<CreateElicitationResponse>((resolve) =>
          signal.addEventListener("abort", () => resolve({ action: "cancel" }), { once: true }),
        ),
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    await openChild(acp, child, root)
    await acp.prompt(child, "first")
    expect(acp.eventSubscriptions()).toBe(4)
    const prompt = acp.prompt(child, "handoff")
    await within(acp.until(() => acp.permissions.length === 1, "grandchild permission ask"))
    const grandAsk = acp.permissions[0]
    expect(grandAsk).toMatchObject({
      sessionId: child,
      toolCall: {
        toolCallId: `${grand}:call_g`,
        status: "pending",
        _meta: { "opencode/child-session": { id: grand, parentID: child, depth: 1, title: "Grand" } },
      },
    })
    acp.server.send(ephemeralEvent("permission.replied", { sessionID: grand, requestID: "perm_g", reply: "once" }))
    await within(acp.until(() => cancelRequests(acp).length === 1, "withdrawn permission"))
    await within(acp.until(() => acp.elicitations.length === 1, "grandchild form ask"))
    expect(acp.elicitations[0]).toMatchObject({
      sessionId: child,
      message: "Grand: Grand questions",
    })
    expect(acp.elicitations[0]).not.toHaveProperty("toolCallId")
    acp.server.send(ephemeralEvent("form.cancelled", { sessionID: grand, id: "frm_g" }))
    await within(acp.until(() => cancelRequests(acp).length === 2, "withdrawn form"))
    await prompt
    await acp.until(() => acp.server.replies.length === 1)
    expect(acp.permissions).toHaveLength(2)
    const selfAsk = acp.permissions.find((request) => request.toolCall.toolCallId === "perm_self")
    expect(selfAsk).toMatchObject({ sessionId: child, toolCall: { toolCallId: "perm_self", status: "pending" } })
    expect(selfAsk?.toolCall).not.toHaveProperty("_meta")
    expect(acp.eventSubscriptions()).toBe(4)
    expect(decisions(acp)).toEqual([["perm_self", "once"]])
    expect(acp.server.repliedForms).toEqual([])
    expect(acp.server.cancelledForms).toEqual([])
  })

  test("does not revive a grandchild that ended before its child root opened", async () => {
    const grand = "ses_grand_ended"
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    acp.server.send(childCreated(grand, child, "Grand"), executionStarted(grand), succeeded(grand))
    await openChild(acp, child, root)
    await acp.prompt(child, "ready")
    await marker(acp, root, "ses_marker_before_opened")
    acp.server.send(permissionAsked(grand, "perm_ended"))
    await marker(acp, child, "ses_marker_ended", 2)
    expect(acp.permissions).toHaveLength(0)
    acp.server.send(executionStarted(grand), permissionAsked(grand, "perm_revived"))
    await within(acp.until(() => acp.permissions.length === 1, "revived grandchild ask"))
    expect(acp.permissions[0]).toMatchObject({
      sessionId: child,
      toolCall: { toolCallId: `${grand}:perm_revived` },
    })
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_revived", "once"]])
  })

  test("does not revive a grandchild that ends after its child root opened but before it connected", async () => {
    const grand = "ses_grand_connecting"
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    await openChild(acp, child, root)
    const childPause = acp.pauseNextSubscription()
    const pending = acp.prompt(child, "ready")
    await childPause.entered
    // catalog, sessions, the root's live background subscription, and the child's paused subscription.
    expect(acp.eventSubscriptions()).toBe(4)
    acp.server.send(childCreated(grand, child, "Grand"), executionStarted(grand), succeeded(grand))
    childPause.release()
    await pending
    acp.server.send(permissionAsked(grand, "perm_gone"))
    await marker(acp, child, "ses_marker_connecting", 2)
    expect(acp.permissions).toHaveLength(0)
    acp.server.send(executionStarted(grand), permissionAsked(grand, "perm_back"))
    await within(acp.until(() => acp.permissions.length === 1, "recovered grandchild ask"))
    expect(acp.permissions[0]).toMatchObject({ sessionId: child, toolCall: { toolCallId: `${grand}:perm_back` } })
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_back", "once"]])
  })

  test("records a grandchild terminal observed before its creation", async () => {
    const grand = "ses_grand_terminal_first"
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    await openChild(acp, child, root)
    await acp.prompt(child, "ready")
    const ended = succeeded(grand)
    const created = childCreated(grand, child, "Grand")
    acp.server.send(
      { ...ended, durable: { ...ended.durable, seq: 50 } },
      { ...created, durable: { ...created.durable, seq: 10 } },
    )
    acp.server.send(permissionAsked(grand, "perm_no_revive"))
    await marker(acp, child, "ses_marker_terminal_first", 2)
    expect(acp.permissions).toHaveLength(0)
    const restarted = executionStarted(grand)
    acp.server.send(
      { ...restarted, durable: { ...restarted.durable, seq: 60 } },
      permissionAsked(grand, "perm_after_restart"),
    )
    await within(acp.until(() => acp.permissions.length === 1, "grandchild after explicit restart"))
    expect(acp.permissions[0]).toMatchObject({ sessionId: child })
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_after_restart", "once"]])
  })

  for (const kind of ["permission", "form"] as const) {
    test(`does not revive a late grandchild ${kind} ask when the parent consumed its terminal before the child root opened`, async () => {
      const grand = `ses_grand_consumed_${kind}`
      const askID = kind === "permission" ? "perm_consumed" : "frm_consumed"
      const revivedID = kind === "permission" ? "perm_revived_late" : "frm_revived_late"
      await using acp = await startSession({
        capabilities: { elicitation: true, childSessionUpdates: true },
        onPrompt: ({ sessionID, id, text }) =>
          text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
        permission: allowOnce,
        elicitation: () => ({ action: "accept", content: { q0: "Bun" } }),
      })
      const root = acp.sessionId
      await acp.prompt(root, "launch")
      const ended = succeeded(grand)
      acp.server.send({ ...ended, durable: { ...ended.durable, seq: 50 } })
      await marker(acp, root, "ses_marker_parent_consumed")
      await openChild(acp, child, root)
      await acp.prompt(child, "ready")
      const late = childCreated(grand, child, "Grand")
      const ask =
        kind === "permission"
          ? permissionAsked(grand, askID)
          : question(grand, askID, { metadata: { kind: "question", tool: { id: "call_g" } } })
      acp.server.send({ ...late, durable: { ...late.durable, seq: 10 } }, ask)
      await marker(acp, child, "ses_marker_late_created", 2)
      expect(kind === "permission" ? acp.permissions : acp.elicitations).toHaveLength(0)
      const restarted = executionStarted(grand)
      const revived =
        kind === "permission"
          ? permissionAsked(grand, revivedID)
          : question(grand, revivedID, { metadata: { kind: "question", tool: { id: "call_g" } } })
      acp.server.send({ ...restarted, durable: { ...restarted.durable, seq: 60 } }, revived)
      await within(
        acp.until(
          () => (kind === "permission" ? acp.permissions.length : acp.elicitations.length) === 1,
          "revived grandchild ask",
        ),
      )
      if (kind === "permission") {
        expect(acp.permissions[0]).toMatchObject({
          sessionId: child,
          toolCall: { toolCallId: `${grand}:${revivedID}` },
        })
        await acp.until(() => acp.server.replies.length === 1)
        expect(decisions(acp)).toEqual([[revivedID, "once"]])
      }
      if (kind === "form") {
        expect(acp.elicitations[0]).toMatchObject({ sessionId: child, message: "Grand: Questions" })
        await acp.until(() => acp.server.repliedForms.length === 1)
        expect(acp.server.repliedForms.map((reply) => reply.formID)).toEqual([revivedID])
      }
    })
  }

  for (const kind of ["permission", "form"] as const) {
    test(`does not revive a late grandchild ${kind} ask when the child root opened before the parent consumed the terminal`, async () => {
      const grand = `ses_grand_child_opened_${kind}`
      const askID = kind === "permission" ? "perm_probe_consumed" : "frm_probe_consumed"
      const revivedID = kind === "permission" ? "perm_revived_after_restart" : "frm_revived_after_restart"
      await using acp = await startSession({
        capabilities: { elicitation: true, childSessionUpdates: true },
        onPrompt: ({ sessionID, id, text }) =>
          text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
        permission: allowOnce,
        elicitation: () => ({ action: "accept", content: { q0: "Bun" } }),
      })
      const root = acp.sessionId
      await acp.prompt(root, "launch")
      const rootPause = acp.pauseSubscription(acp.eventSubscriptions() - 1)
      const ended = succeeded(grand)
      acp.server.send({ ...ended, durable: { ...ended.durable, seq: 50 } })
      await rootPause.entered
      await openChild(acp, child, root)
      await acp.prompt(child, "ready")
      rootPause.release()
      await marker(acp, root, "ses_marker_parent_consumed_after_child")
      const late = childCreated(grand, child, "Grand")
      const probe =
        kind === "permission"
          ? permissionAsked(grand, askID)
          : question(grand, askID, { metadata: { kind: "question", tool: { id: "call_g" } } })
      acp.server.send({ ...late, durable: { ...late.durable, seq: 10 } }, probe)
      await marker(acp, child, "ses_marker_late_created_after_child", 2)
      expect(kind === "permission" ? acp.permissions : acp.elicitations).toHaveLength(0)
      expect(kind === "permission" ? acp.server.replies : acp.server.repliedForms).toHaveLength(0)
      const restarted = executionStarted(grand)
      const revived =
        kind === "permission"
          ? permissionAsked(grand, revivedID)
          : question(grand, revivedID, { metadata: { kind: "question", tool: { id: "call_g" } } })
      acp.server.send({ ...restarted, durable: { ...restarted.durable, seq: 60 } }, revived)
      await within(
        acp.until(
          () => (kind === "permission" ? acp.permissions.length : acp.elicitations.length) === 1,
          "revived grandchild ask",
        ),
      )
      if (kind === "permission") {
        expect(acp.permissions[0]).toMatchObject({
          sessionId: child,
          toolCall: { toolCallId: `${grand}:${revivedID}` },
        })
        await acp.until(() => acp.server.replies.length === 1)
        expect(decisions(acp)).toEqual([[revivedID, "once"]])
      }
      if (kind === "form") {
        expect(acp.elicitations[0]).toMatchObject({ sessionId: child, message: "Grand: Questions" })
        await acp.until(() => acp.server.repliedForms.length === 1)
        expect(acp.server.repliedForms.map((reply) => reply.formID)).toEqual([revivedID])
      }
    })
  }

  test("keeps a grandchild active across a shutdown interruption consumed before the child root opened", async () => {
    const grand = "ses_grand_shutdown"
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    const created = childCreated(grand, child, "Grand")
    const started = executionStarted(grand)
    const shutdown = durableEvent("session.execution.interrupted", { sessionID: grand, reason: "shutdown" })
    acp.server.send(
      { ...created, durable: { ...created.durable, seq: 10 } },
      { ...started, durable: { ...started.durable, seq: 20 } },
      { ...shutdown, durable: { ...shutdown.durable, seq: 30 } },
    )
    await marker(acp, root, "ses_marker_shutdown_seen")
    await openChild(acp, child, root)
    await acp.prompt(child, "ready")
    acp.server.send(permissionAsked(grand, "perm_shutdown"))
    await within(acp.until(() => acp.permissions.length === 1, "grandchild kept active across shutdown"))
    expect(acp.permissions[0]).toMatchObject({
      sessionId: child,
      toolCall: { toolCallId: `${grand}:perm_shutdown` },
    })
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_shutdown", "once"]])
  })

  for (const kind of ["permission", "form"] as const) {
    test(`hands off a late grandchild ${kind} ask to the child root across the parent close`, async () => {
      const grand = `ses_grand_handoff_${kind}`
      const askID = kind === "permission" ? "perm_grand_handoff" : "frm_grand_handoff"
      await using acp = await startSession({
        capabilities: { elicitation: true, childSessionUpdates: true },
        onPrompt: ({ sessionID, id, text }) =>
          text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
        permission: allowOnce,
        elicitation: () => ({ action: "accept", content: { q0: "Bun" } }),
      })
      const root = acp.sessionId
      await acp.prompt(root, "launch")
      const rootPause = acp.pauseSubscription(acp.eventSubscriptions() - 1)
      acp.server.send(childCreated(grand, child, "Grand"), executionStarted(grand))
      await rootPause.entered
      await openChild(acp, child, root)
      await acp.prompt(child, "ready")
      rootPause.release()
      await marker(acp, root, "ses_marker_parent_tap")
      acp.server.send(
        kind === "permission"
          ? permissionAsked(grand, askID)
          : question(grand, askID, { title: "Grand", metadata: { kind: "question", tool: { id: "call_g" } } }),
      )
      await within(
        acp.until(
          () => (kind === "permission" ? acp.permissions.length : acp.elicitations.length) === 1,
          "handoff grandchild ask",
        ),
      )
      if (kind === "permission") {
        expect(acp.permissions[0]?.sessionId).toBe(child)
        await acp.until(() => acp.server.replies.length === 1)
        expect(acp.server.replies[0]).toMatchObject({ sessionID: grand, requestID: askID })
        expect(decisions(acp)).toEqual([[askID, "once"]])
      }
      if (kind === "form") {
        await acp.until(() => acp.server.repliedForms.length === 1)
        expect(acp.server.repliedForms[0]).toMatchObject({ sessionID: grand, formID: askID })
      }
      await acp.request("session/close", { sessionId: root })
      await marker(acp, child, "ses_marker_after_parent_close")
      expect(kind === "permission" ? acp.permissions : acp.elicitations).toHaveLength(1)
      expect(kind === "permission" ? acp.server.replies : acp.server.repliedForms).toHaveLength(1)
      const secondID = `${askID}_next`
      acp.server.send(
        kind === "permission"
          ? permissionAsked(grand, secondID)
          : question(grand, secondID, { title: "Grand", metadata: { kind: "question", tool: { id: "call_g" } } }),
      )
      await within(
        acp.until(
          () => (kind === "permission" ? acp.permissions.length : acp.elicitations.length) === 2,
          "second handoff grandchild ask after parent close",
        ),
      )
      if (kind === "permission") {
        expect(acp.permissions[1]?.sessionId).toBe(child)
        await acp.until(() => acp.server.replies.length === 2)
        expect(acp.server.replies[1]).toMatchObject({ sessionID: grand, requestID: secondID })
        expect(decisions(acp)).toEqual([
          [askID, "once"],
          [secondID, "once"],
        ])
      }
      if (kind === "form") {
        await acp.until(() => acp.server.repliedForms.length === 2)
        expect(acp.server.repliedForms[1]).toMatchObject({ sessionID: grand, formID: secondID })
        expect(acp.server.repliedForms.map((reply) => reply.formID)).toEqual([askID, secondID])
      }
    })
  }

  test("keeps ask and terminal order when a child consumer is paused", async () => {
    const grand = "ses_grand_order"
    await using acp = await startSession({
      capabilities: { elicitation: true, childSessionUpdates: true },
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, childCreated(child, sessionID, "Child")) : turn(sessionID, id),
      permission: allowOnce,
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    await openChild(acp, child, root)
    await acp.prompt(child, "ready")
    await acp.request("session/close", { sessionId: root })
    await marker(acp, child, "ses_marker_order_pre")
    const childPause = acp.pauseSubscription(acp.eventSubscriptions() - 1)
    acp.server.send(
      childCreated(grand, child, "Grand"),
      executionStarted(grand),
      permissionAsked(grand, "perm_order"),
      succeeded(grand),
    )
    await childPause.entered
    childPause.release()
    await within(acp.until(() => acp.permissions.length === 1, "ordered ask"))
    await within(
      acp.until(
        () =>
          acp.childUpdates.some(
            (update) => update.childSessionId === grand && update.type === "status" && update.status === "completed",
          ),
        "completed grandchild",
      ),
    )
    expect(
      acp.childUpdates
        .filter((update) => update.childSessionId === grand)
        .map((update) => (update.type === "status" ? update.status : update.update.sessionUpdate)),
    ).toEqual(["created", "running", "completed"])
    await acp.until(() => acp.server.replies.length === 1)
    expect(decisions(acp)).toEqual([["perm_order", "once"]])
  })

  test("keeps toolCallSent semantics for pre-existing and current-turn grandchildren", async () => {
    const previous = "ses_grand_previous"
    const fresh = "ses_grand_fresh"
    await using acp = await startSession({
      capabilities: { elicitation: true },
      onPrompt: ({ sessionID, id, text }) => {
        if (text === "launch") return turn(sessionID, id, childCreated(child, sessionID, "Child"))
        if (sessionID === child && text === "first")
          return turn(sessionID, id, childCreated(previous, sessionID, "PreviousGrand"))
        if (sessionID === child && text === "ask")
          return turn(
            sessionID,
            id,
            childCreated(fresh, sessionID, "FreshGrand"),
            question(previous, "frm_previous", {
              metadata: { kind: "question", tool: { id: "call_previous" } },
            }),
            question(fresh, "frm_fresh", {
              metadata: { kind: "question", tool: { id: "call_fresh" } },
            }),
          )
        return turn(sessionID, id)
      },
      elicitation: () => ({ action: "accept", content: { q0: "Bun" } }),
    })
    const root = acp.sessionId
    await acp.prompt(root, "launch")
    await openChild(acp, child, root)
    await acp.prompt(child, "first")
    await acp.request("session/close", { sessionId: root })
    await acp.prompt(child, "ask")
    await within(acp.until(() => acp.elicitations.length === 2, "grandchild forms"))
    const previousForm = acp.elicitations.find((request) => request.message === "PreviousGrand: Questions")
    const freshForm = acp.elicitations.find((request) => request.message === "FreshGrand: Questions")
    expect(previousForm).toBeDefined()
    expect(freshForm).toBeDefined()
    expect(previousForm).not.toHaveProperty("toolCallId")
    expect(freshForm).toMatchObject({ toolCallId: `${fresh}:call_fresh` })
  })
})

describe("acp edit previews over the wire", () => {
  test("previews added files as new and deleted files as empty", async () => {
    await using dir = await tmpdir()
    await Promise.all(
      Object.entries({
        "file.ts": "one\r\ntwo\r\n",
        "first.ts": "one\n",
        "second.ts": "alpha\n",
        "gone.ts": "gone\n",
        "stale.ts": "changed\n",
        "unpatched.ts": "changed\n",
      }).map(([name, content]) => fs.writeFile(path.join(dir.path, name), content)),
    )
    await fs.mkdir(path.join(dir.path, "folder"))
    const file = (name: string) => path.join(dir.path, name)
    const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")
    const edit = (sessionID: string, call: string, tool: string, input: Record<string, unknown>, metadata = {}) => [
      toolStarted(sessionID, call, tool),
      toolCalled(sessionID, call, input),
      permissionAsked(sessionID, `perm_${call}`, {
        action: "edit",
        metadata,
        source: { type: "tool", messageID: "msg_edit", id: call },
      }),
    ]
    await using acp = await startWire({
      onPrompt: ({ sessionID, id }) =>
        turn(
          sessionID,
          id,
          ...edit(
            sessionID,
            "call_edit",
            "edit",
            { path: "file.ts", oldString: "one\ntwo", newString: "one\nthree" },
            { files: [fileDiff("file.ts", "one\r\ntwo\r\n", "one\r\nthree\r\n")] },
          ),
          ...edit(sessionID, "call_patch", "patch", {
            patchText: patch(
              "*** Update File: first.ts",
              "@@",
              "-one",
              "+two",
              "*** Update File: second.ts",
              "@@",
              "-alpha",
              "+beta",
            ),
          }),
          ...edit(
            sessionID,
            "call_write",
            "write",
            { path: "written.ts", content: "two\n" },
            { files: [fileDiff("written.ts", "", "two\n", "added")] },
          ),
          ...edit(sessionID, "call_add", "patch", { patchText: patch("*** Add File: added.ts", "+one") }),
          permissionAsked(sessionID, "perm_delete", {
            action: "edit",
            metadata: { files: [fileDiff("gone.ts", "gone\n", "", "deleted")] },
          }),
          permissionAsked(sessionID, "perm_stale", {
            action: "edit",
            resources: ["stale.ts"],
            metadata: { files: [fileDiff("stale.ts", "one\n", "two\n")] },
          }),
          permissionAsked(sessionID, "perm_folder", {
            action: "edit",
            resources: ["folder"],
            metadata: { files: [fileDiff("folder", "one\n", "two\n")] },
          }),
          ...edit(sessionID, "call_unpatched", "patch", {
            patchText: patch("*** Update File: unpatched.ts", "@@", "-one", "+two"),
          }),
        ),
      permission: allowOnce,
    })
    await acp.initialize()
    const session = await acp.newSession(dir.path)

    await acp.prompt(session.sessionId, "hello")

    expect(acp.permissions.map((request) => request.toolCall.content)).toEqual([
      [{ type: "diff", path: file("file.ts"), oldText: "one\r\ntwo\r\n", newText: "one\r\nthree\r\n" }],
      [
        { type: "diff", path: file("first.ts"), oldText: "one\n", newText: "two\n" },
        { type: "diff", path: file("second.ts"), oldText: "alpha\n", newText: "beta\n" },
      ],
      [{ type: "diff", path: file("written.ts"), oldText: null, newText: "two\n" }],
      [{ type: "diff", path: file("added.ts"), oldText: null, newText: "one\n" }],
      [{ type: "diff", path: file("gone.ts"), oldText: "gone\n", newText: "" }],
      undefined,
      undefined,
      undefined,
    ])
    expect(acp.permissions.slice(0, 2).map((request) => request.toolCall)).toMatchObject([
      { title: "file.ts", kind: "edit", locations: [{ path: file("file.ts") }] },
      { title: "2 files", kind: "edit", locations: [{ path: file("first.ts") }, { path: file("second.ts") }] },
    ])
    expect(acp.permissions.slice(5).map((request) => request.toolCall.locations)).toEqual([
      [{ path: file("stale.ts") }],
      [{ path: file("folder") }],
      [{ path: file("unpatched.ts") }],
    ])
    expect(acp.permissions[0]?.toolCall.name).toBe("edit")
    expect(acp.permissions[4]?.toolCall).not.toHaveProperty("name")
    expect(decisions(acp)).toHaveLength(8)
  })
})

function untilWithdrawn(_request: unknown, signal: AbortSignal) {
  return new Promise<RequestPermissionResponse>((resolve) => {
    signal.addEventListener("abort", () => resolve({ outcome: { outcome: "cancelled" } }), { once: true })
  })
}

function question(
  sessionID: string,
  id: string,
  input: { readonly title?: string; readonly metadata?: Record<string, unknown> } = {},
) {
  return ephemeralEvent("form.created", {
    form: {
      id,
      sessionID,
      title: input.title ?? "Questions",
      metadata: input.metadata ?? { kind: "question" },
      fields: [{ key: "q0", title: "Runtime", type: "string", options: [{ value: "Bun", label: "Bun" }] }],
    },
  })
}

function decisions(acp: Wire) {
  return acp.server.replies.map((reply) => [reply.requestID, reply.decision])
}

function executionStarted(sessionID: string) {
  return durableEvent("session.execution.started", { sessionID })
}

async function openChild(acp: Wire, child: string, parentID: string) {
  acp.server.sessions.set(child, makeSession(child, { parentID }))
  await acp.request("session/resume", { sessionId: child, cwd: "/workspace", mcpServers: [] })
}

async function drain() {
  for (let index = 0; index < 10; index++) await Bun.sleep(0)
}

async function marker(acp: Wire, parentID: string, id: string, count = 1) {
  acp.server.send(childCreated(id, parentID, "Marker"))
  await acp.until(() => acp.childUpdates.filter((update) => update.childSessionId === id).length >= count)
  await drain()
}

function cancelRequests(acp: Wire) {
  return acp.received.filter((message) => "method" in message && message.method === "$/cancel_request")
}

function within<T>(promise: Promise<T>, ms = 3000) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`condition not met within ${ms}ms`)), ms)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}
