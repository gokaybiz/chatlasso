import { createRequire } from "node:module"
import { Effect } from "effect"
import { longId } from "./messages.js"
import type { Credentials } from "./config.js"
import type { Entity, RawUpdate, Send, ServeTelegram } from "./native.js"

interface TeleprotoClient {
  start(params: { botAuthToken: string }): Promise<void>
  getMe(): Promise<Entity>
  sendMessage: Send
  destroy(): Promise<void>
  updates: {
    on(names: ["newMessage", "newChannelMessage"], handler: (update: RawUpdate) => void): () => void
    on(name: "connectionState", handler: (update: { readonly state: number }) => void): () => void
  }
}
interface TeleprotoSdk {
  readonly version: string
  TelegramClient: new (session: unknown, apiId: number, apiHash: string, options: object) => TeleprotoClient
  sessions: { StringSession: new (session: string) => unknown }
  Logger: new (level: "none") => unknown
}

const require = createRequire(import.meta.url)
class DependencyError extends Error {}
function loadClient(auth: Credentials): TeleprotoClient {
  let sdk: TeleprotoSdk
  try { sdk = require("teleproto") as TeleprotoSdk }
  catch { throw new DependencyError("Install the optional teleproto@1.236.0 dependency where the Telegram driver can resolve it.") }
  if (sdk.version !== "1.236.0" || !sdk.TelegramClient || !sdk.sessions?.StringSession || !sdk.Logger)
    throw new DependencyError("The Telegram driver requires teleproto@1.236.0.")
  return new sdk.TelegramClient(new sdk.sessions.StringSession(""), auth.apiId, auth.apiHash, {
    baseLogger: new sdk.Logger("none"), catchUp: false, channelGapBackfill: 0,
    connectionRetries: 2, requestRetries: 2, reconnectRetries: 0, autoReconnect: false
  })
}

/** Injectable only at the SDK boundary, so offline tests can use the real local update dispatcher. */
export function makeTeleprotoTransport(createClient: (auth: Credentials) => TeleprotoClient = loadClient): ServeTelegram {
  return (auth, handlers) => Effect.scoped(Effect.gen(function*() {
    const client = yield* Effect.acquireRelease(
      Effect.try({ try: () => createClient(auth), catch: e => e instanceof DependencyError ? e : new Error("Telegram client could not be created.") }),
      c => Effect.tryPromise(() => c.destroy()).pipe(Effect.catch(() => Effect.logWarning("Telegram client shutdown failed.")))
    )
    const authError = () => new Error("Telegram bot authentication failed.")
    // Separate effects: if start is interrupted, a late resolution cannot start another RPC.
    yield* Effect.tryPromise({ try: () => client.start({ botAuthToken: auth.token }), catch: authError })
    const me = yield* Effect.tryPromise({ try: () => client.getMe(), catch: authError })
    if (me.className !== "User" || me.bot !== true || longId(me.id) !== auth.botId) return yield* Effect.fail(authError())

    let live = true
    const stops: Array<() => void> = []
    yield* Effect.callback<never, Error>(resume => {
      try {
        stops.push(client.updates.on("connectionState", ({ state }) => {
          // Pinned SDK UpdateConnectionState.disconnected / broken; do not replay gap traffic into another login.
          if (live && (state === -1 || state === 0)) { live = false; resume(Effect.fail(new Error("Telegram connection was lost."))) }
        }))
        const receive = handlers.receive
        if (receive) stops.push(client.updates.on(["newMessage", "newChannelMessage"], update => {
          const to = update.message?.peerId, id = update.message?.id
          if (!live || !to) return
          receive(update, async (peer, params) => {
            if (!live) throw new Error("Telegram session is closed.")
            if (peer !== to || params.replyTo !== id) throw new Error("Invalid Telegram reply target.")
            try { return await client.sendMessage(to, params) }
            catch { throw new Error("Telegram message delivery failed.") }
          })
        }))
        handlers.ready(auth.botId)
      } catch { resume(Effect.fail(new Error("Could not start the Telegram subscription."))) }
    }).pipe(Effect.ensuring(Effect.sync(() => {
      live = false
      for (const stop of stops.reverse()) { try { stop() } catch { /* destroy also removes remaining SDK handlers */ } }
    })))
  }))
}

export const serveTeleproto = makeTeleprotoTransport()
