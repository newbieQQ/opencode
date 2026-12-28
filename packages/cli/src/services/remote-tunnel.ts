export * as RemoteTunnel from "./remote-tunnel"

import type { OpenTunnelError } from "@opentunnel/client/effect"
import { Hash } from "@opencode/util/hash"
import { Cause, Effect, Schedule } from "effect"
import { EOL } from "os"

export const official = "https://opentunnel.xyz"

// Preserve the existing CLI profile until the user selects a relay. An SDK profile includes
// pending certificate requests as well as the tunnel identity. Both belong to one API origin.
export function relay(config: { relay?: string; env?: Readonly<Record<string, string>> }) {
  const api = config.relay ?? ((config.env?.OPENTUNNEL_API ?? process.env.OPENTUNNEL_API) || official)
  const profile = config.relay === undefined ? "default" : `myoc-${Hash.sha256(api).slice(0, 32)}`
  const env = { XDG_DATA_HOME: config.env?.XDG_DATA_HOME ?? process.env.XDG_DATA_HOME }
  return { api, profile, env }
}

type Relay = ReturnType<typeof relay>

// Holds the route for the life of the service. The SDK reconnects through network failures itself, so only
// setup failures reach the retry here; a rejected token, failed certificate or unusable proxy (such as a
// socks5:// `HTTPS_PROXY`, which the bridge cannot connect through) stops it for good.
export const run = Effect.fnUntraced(function* (input: {
  readonly relay: Relay
  readonly route: string
  readonly target: string
  readonly onURL: (url: string | undefined) => void
}) {
  const { OpenTunnelClient, OpenTunnelAttachError, OpenTunnelStorage } = yield* Effect.promise(
    () => import("@opentunnel/client/effect"),
  )
  const fatal = (error: OpenTunnelError) =>
    error._tag === "OpenTunnelClientError" &&
    (error.cause instanceof OpenTunnelAttachError ||
      error.message.startsWith("Certificate issuance failed") ||
      /unsupported proxy scheme|not a valid proxy URL/.test(error.message))
  yield* Effect.gen(function* () {
    const client = yield* OpenTunnelClient
    const connection = yield* client.tunnel.connect({
      profile: input.relay.profile,
      routes: { [input.route]: input.target },
    })
    input.onURL(`https://${input.route}.${connection.tunnel.hostname}`)
    yield* connection.closed
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Effect.sync(() => input.onURL(undefined))),
    Effect.tapError((error) =>
      fatal(error) ? Effect.void : Effect.logWarning("remote access tunnel unavailable; retrying", { cause: error }),
    ),
    Effect.retry({
      while: (error) => !fatal(error),
      schedule: Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]),
    }),
    Effect.provide(OpenTunnelClient.layer({ api: input.relay.api, storage: OpenTunnelStorage.xdg(input.relay) })),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logError("remote access tunnel stopped; run `opencode service set remote true` to retry", { cause }),
    ),
  )
})

// A device without a tunnel creates its shared one here, in the foreground, because issuing the certificate
// takes a while; the service then only attaches its route on start. An interrupted issuance resumes next time.
export const ensure = Effect.fnUntraced(function* (selected: Relay) {
  const { OpenTunnelClient, OpenTunnelStorage } = yield* Effect.promise(() => import("@opentunnel/client/effect"))
  return yield* Effect.gen(function* () {
    const client = yield* OpenTunnelClient
    if ((yield* client.tunnel.get({ profile: selected.profile })) === undefined)
      process.stderr.write("Setting up remote access; this can take a minute..." + EOL)
    return (yield* client.tunnel.ensure({ profile: selected.profile })).hostname
  }).pipe(
    Effect.provide(OpenTunnelClient.layer({ api: selected.api, storage: OpenTunnelStorage.xdg(selected) })),
    Effect.timeoutOrElse({
      duration: "5 minutes",
      orElse: () =>
        Effect.fail(new Error("Timed out creating the remote access tunnel; run the command again to resume")),
    }),
  )
})

// A pending certificate already has a registered tunnel. It must not open another
// registration window, and its hostname is not ready for a pairing code yet.
export const identity = Effect.fnUntraced(function* (selected: Relay) {
  const { OpenTunnelStorage } = yield* Effect.promise(() => import("@opentunnel/client/effect"))
  const storage = OpenTunnelStorage.xdg(selected)
  const ready = yield* storage.load(selected.profile)
  const pending = ready ? undefined : yield* storage.loadPending(selected.profile)
  const tunnel = ready ?? pending
  if (tunnel && (typeof tunnel.hostname !== "string" || !tunnel.hostname))
    return yield* Effect.fail(new Error("Missing tunnel hostname"))
  return { hostname: ready?.hostname ?? null, pending: pending?.hostname }
})

// A server-side deletion revokes the certificate. Forget only the identity the user confirmed.
export const reset = Effect.fnUntraced(function* (selected: Relay, hostname: string) {
  const current = yield* identity(selected)
  if ((current.hostname ?? current.pending) !== hostname) throw new Error("Tunnel identity changed")
  const { OpenTunnelStorage } = yield* Effect.promise(() => import("@opentunnel/client/effect"))
  yield* OpenTunnelStorage.xdg(selected).remove(selected.profile)
})
