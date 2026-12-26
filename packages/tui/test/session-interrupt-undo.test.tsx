import { expect, test } from "bun:test"
import path from "node:path"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { waitForHighlightedFrame } from "./fixture/frame"

const session = {
  id: "ses_interrupt_undo",
  title: "Interrupt undo",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const ask = { type: "user", id: "msg_ask", text: "Reword this prompt", time: { created: 1 } }

const INTERRUPT = `POST /api/session/${session.id}/interrupt`
const WAIT = `POST /api/experimental/session/${session.id}/wait`
const TAKE_BACK = `POST /api/experimental/session/${session.id}/take-back`

type Respond = () => Response | Promise<Response>

/** Opens a running session whose last prompt got `content` back so far, and interrupts it. `calls` logs what that sent. */
async function interrupt(input: {
  content: unknown[]
  draft?: string
  state?: string
  respond?: Record<string, Respond>
}) {
  // Drafts are stashed per tab for the whole process, so an earlier test or test file would prefill the composer.
  for (const id of [undefined, session.id]) takeDraft(id)
  const calls: string[] = []
  let recording = false
  const respond: Record<string, Respond> = {
    [INTERRUPT]: () => json({ interrupted: true }),
    [WAIT]: () => new Response(null, { status: 204 }),
    [TAKE_BACK]: () => json({ taken: true }),
    ...input.respond,
  }
  const app = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    state: input.state,
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: { [session.id]: { type: "running" } } })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              type: "assistant",
              id: "msg_reply",
              agent: "build",
              model: { providerID: "fixture", id: "fixture" },
              time: { created: 2 },
              content: input.content,
            },
            ask,
          ],
          cursor: {},
        })
      const key = `${request.method} ${url.pathname}`
      if (key === TAKE_BACK) expect(await request.json()).toEqual({ messageID: ask.id })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      const handler = respond[key]
      if (!handler) return undefined
      if (recording) calls.push(key)
      return handler()
    },
  })
  await waitForHighlightedFrame(app, (frame) => frame.includes(ask.text) && frame.includes("interrupt"))
  if (input.draft) await app.mockInput.typeText(input.draft)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("again to interrupt"))
  recording = true
  app.mockInput.pressEscape()
  return Object.assign(app, { calls })
}

// How many times the frame shows the prompt: once in the transcript, twice once it is also back in the composer.
const shown = (frame: string) => frame.split(ask.text).length - 1

test("interrupting before the model answers with text or a tool call takes the prompt back", async () => {
  await using app = await interrupt({ content: [{ type: "reasoning", text: "Thinking it over" }] })

  await app.waitForFrame((frame) => shown(frame) === 2)
  expect(app.calls).toEqual([INTERRUPT, WAIT, TAKE_BACK])
}, 20000)

test("a declined take-back leaves the transcript and composer alone", async () => {
  await using app = await interrupt({
    content: [{ type: "reasoning", text: "Thinking it over" }],
    respond: { [TAKE_BACK]: () => json({ taken: false }) },
  })

  await app.waitFor(() => app.calls.includes(TAKE_BACK))
  expect(app.calls).toEqual([INTERRUPT, WAIT, TAKE_BACK])
  await app.waitForFrame((frame) => shown(frame) === 1)
  expect(shown(app.captureCharFrame())).toBe(1)
  expect(app.renderer.currentFocusedEditor?.plainText ?? "").toBe("")
}, 20000)

test("a draft typed while waiting for interruption cancels the undo", async () => {
  const readGate = Promise.withResolvers<void>()
  await using app = await interrupt({
    content: [{ type: "reasoning", text: "Thinking it over" }],
    respond: {
      [WAIT]: async () => {
        await readGate.promise
        return new Response(null, { status: 204 })
      },
    },
  })

  await app.waitFor(() => app.calls.includes(WAIT))
  await app.mockInput.typeText("fresh draft")
  await app.waitFor(() => (app.renderer.currentFocusedEditor?.plainText ?? "").includes("fresh draft"))
  readGate.resolve()
  await app.waitForFrame(() => true)
  expect(app.calls).toEqual([INTERRUPT, WAIT])
  expect(app.renderer.currentFocusedEditor?.plainText).toBe("fresh draft")
  expect(shown(await app.waitForFrame(() => true))).toBe(1)
}, 20000)

test("a failed take-back leaves the composer untouched and shows the error", async () => {
  await using app = await interrupt({
    content: [{ type: "reasoning", text: "Thinking it over" }],
    respond: {
      [TAKE_BACK]: () => json({ _tag: "UnknownError", message: "take-back failed" }, { status: 404 }),
    },
  })

  await app.waitForFrame((frame) => frame.includes("take-back failed"))
  expect(app.calls).toEqual([INTERRUPT, WAIT, TAKE_BACK])
  expect(app.renderer.currentFocusedEditor?.plainText ?? "").toBe("")
}, 20000)

test("a draft typed during take-back is kept and the old prompt goes to history", async () => {
  await using state = await tmpdir()
  const commitGate = Promise.withResolvers<void>()
  await using app = await interrupt({
    content: [{ type: "reasoning", text: "Thinking it over" }],
    state: state.path,
    respond: {
      [TAKE_BACK]: async () => {
        await commitGate.promise
        return json({ taken: true })
      },
    },
  })

  await app.waitFor(() => app.calls.includes(TAKE_BACK))
  await app.mockInput.typeText("new draft")
  await app.waitFor(() => (app.renderer.currentFocusedEditor?.plainText ?? "").includes("new draft"))
  commitGate.resolve()
  const historyFile = path.join(state.path, "prompt-history.jsonl")
  await app.waitFor(async () => {
    const text = await Bun.file(historyFile)
      .text()
      .catch(() => "")
    return text.includes(ask.text) || (app.renderer.currentFocusedEditor?.plainText ?? "").includes(ask.text)
  })
  expect(app.renderer.currentFocusedEditor?.plainText).toBe("new draft")
  expect(await Bun.file(historyFile).text()).toContain(ask.text)
  expect(app.calls).toEqual([INTERRUPT, WAIT, TAKE_BACK])
}, 20000)

test.each([
  ["after the model answered", { content: [{ type: "text", text: "Here you go" }] }, [INTERRUPT, WAIT]],
  ["with a draft in the composer", { content: [], draft: "something else" }, [INTERRUPT]],
])(
  "interrupting %s only interrupts",
  async (_name, input, expected) => {
    await using app = await interrupt(input)

    await app.waitForFrame(() => app.calls.length === expected.length)
    expect(shown(await app.waitForFrame(() => true))).toBe(1)
    expect(app.calls).toEqual(expected)
  },
  20000,
)
