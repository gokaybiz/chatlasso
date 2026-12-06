import { createRequire } from "node:module"
import { Effect } from "effect"
import { longId } from "./messages.js"
import type { Credentials } from "./config.js"
import type { Dialog, Entity, ServeTelegram, TelegramClient } from "./native.js"
import type { TelegramProfile } from "./profile.js"
import type { UserAuthParams } from "teleproto/client/methods/auth.js"

interface TeleprotoSdk {
  readonly version: string
  TelegramClient: new (session: unknown, apiId: number, apiHash: string, options: object) => TelegramClient
  sessions: { StringSession: new (session: string) => unknown }
  Logger: new (level: "none") => unknown
}

const require = createRequire(import.meta.url)
class DependencyError extends Error {}
export type CreateTelegramClient = (auth: Credentials, session: string) => TelegramClient
function loadClient(auth: Credentials, session: string): TelegramClient {
  let sdk: TeleprotoSdk
  try { sdk = require("teleproto") as TeleprotoSdk }
  catch { throw new DependencyError("Install the optional teleproto@1.236.0 dependency where the Telegram driver can resolve it.") }
  if (sdk.version !== "1.236.0" || !sdk.TelegramClient || !sdk.sessions?.StringSession || !sdk.Logger)
    throw new DependencyError("The Telegram driver requires teleproto@1.236.0.")
  return new sdk.TelegramClient(new sdk.sessions.StringSession(session), auth.apiId, auth.apiHash, {
    baseLogger: new sdk.Logger("none"), catchUp: false, channelGapBackfill: 0,
    connectionRetries: 2, requestRetries: 2, reconnectRetries: 0, autoReconnect: false
  })
}

const authenticationError = () => new Error("Telegram user authentication failed or the stored account identity changed.")
export function verifyTelegramUser(user: Entity, expected?: string): string {
  const id = longId(user.id)
  if (user.className !== "User" || user.bot === true || user.deleted === true || !id || !/^[1-9]\d{0,18}$/u.test(id) || BigInt(id) > 0x7fff_ffff_ffff_ffffn || (expected !== undefined && id !== expected))
    throw authenticationError()
  return id
}

/** A single scoped session owner used by finite list operations and the live subscription. */
export function loginTelegramAccount(auth: Credentials, prompts: (signal: AbortSignal) => UserAuthParams, createClient: CreateTelegramClient = loadClient): Effect.Effect<TelegramProfile, Error> {
  return Effect.scoped(Effect.gen(function*() {
    const client = yield* Effect.acquireRelease(
      Effect.try({ try: () => createClient(auth, ""), catch: e => e instanceof DependencyError ? e : new Error("Telegram client could not be created.") }),
      c => Effect.tryPromise(() => c.destroy()).pipe(Effect.catch(() => Effect.logWarning("Telegram client shutdown failed.")))
    )
    yield* Effect.tryPromise({ try: signal => client.start(prompts(signal)), catch: () => new Error("Telegram user setup failed or was cancelled; no session was saved.") })
    const me = yield* Effect.tryPromise({ try: () => client.getMe(), catch: authenticationError })
    let account: string
    try { account = verifyTelegramUser(me) } catch { return yield* Effect.fail(authenticationError()) }
    const session = client.session.save()
    if (typeof session !== "string" || !session.trim()) return yield* Effect.fail(new Error("Telegram setup returned an invalid session; no session was saved."))
    return { accountId: account, session }
  }))
}

export function withTelegramClient<A>(auth: Credentials, profile: TelegramProfile, operation: (client: TelegramClient, account: string) => Promise<A> | A,
  createClient: CreateTelegramClient = loadClient): Effect.Effect<A, Error> {
  return Effect.scoped(Effect.gen(function*() {
    const client = yield* Effect.acquireRelease(
      Effect.try({ try: () => createClient(auth, profile.session), catch: e => e instanceof DependencyError ? e : new Error("Telegram client could not be created.") }),
      c => Effect.tryPromise(() => c.destroy()).pipe(Effect.catch(() => Effect.logWarning("Telegram client shutdown failed.")))
    )
    yield* Effect.tryPromise({ try: () => client.connect(), catch: authenticationError })
    const authorized = yield* Effect.tryPromise({ try: () => client.isUserAuthorized(), catch: authenticationError })
    if (!authorized) return yield* Effect.fail(authenticationError())
    const user = yield* Effect.tryPromise({ try: () => client.getMe(), catch: authenticationError })
    let account: string
    try { account = verifyTelegramUser(user, profile.accountId) } catch { return yield* Effect.fail(authenticationError()) }
    return yield* Effect.tryPromise({ try: () => Promise.resolve(operation(client, account)), catch: () => new Error("Telegram operation failed.") })
  }))
}

/** Injectable only at the SDK boundary, so offline tests use the real local update dispatcher. */
export function makeTeleprotoTransport(createClient: CreateTelegramClient = loadClient): ServeTelegram {
  return (auth, profile, handlers) => Effect.scoped(Effect.gen(function*() {
    const client = yield* Effect.acquireRelease(
      Effect.try({ try: () => createClient(auth, profile.session), catch: e => e instanceof DependencyError ? e : new Error("Telegram client could not be created.") }),
      c => Effect.tryPromise(() => c.destroy()).pipe(Effect.catch(() => Effect.logWarning("Telegram client shutdown failed.")))
    )
    const authError = authenticationError
    yield* Effect.tryPromise({ try: () => client.connect(), catch: authError })
    const authorized = yield* Effect.tryPromise({ try: () => client.isUserAuthorized(), catch: authError })
    if (!authorized) return yield* Effect.fail(authError())
    const me = yield* Effect.tryPromise({ try: () => client.getMe(), catch: authError })
    let account: string
    try { account = verifyTelegramUser(me, profile.accountId) } catch { return yield* Effect.fail(authError()) }

    let live = true
    const stops: Array<() => void> = []
    yield* Effect.callback<never, Error>(resume => {
      try {
        stops.push(client.updates.on("connectionState", ({ state }) => {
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
        handlers.ready(account)
      } catch { resume(Effect.fail(new Error("Could not start the Telegram subscription."))) }
    }).pipe(Effect.ensuring(Effect.sync(() => {
      live = false
      for (const stop of stops.reverse()) { try { stop() } catch { /* destroy also removes remaining SDK handlers */ } }
    })))
  }))
}

export const serveTeleproto = makeTeleprotoTransport()
export type { Dialog }
