import { createRequire } from "node:module"
import type { Api as TeleprotoApi } from "teleproto"
import { Effect } from "effect"
import { directThreadOf, groupId, longId, messageId, threadOf, userPeerId } from "./messages.js"
import { humanId, type Credentials } from "./config.js"
import type { Dialog, Entity, HistoryReader, NativeEditOps, NativeMessage, Peer, RawUpdate, ServeTelegram, TelegramClient } from "./native.js"
import type { TelegramProfile } from "./profile.js"
import type { UserAuthParams } from "teleproto/client/methods/auth.js"

interface TeleprotoSdk {
  readonly version: string
  readonly Api: typeof TeleprotoApi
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
  if (sdk.version !== "1.236.0" || !sdk.Api || !sdk.TelegramClient || !sdk.sessions?.StringSession || !sdk.Logger)
    throw new DependencyError("The Telegram driver requires teleproto@1.236.0.")
  const client = new sdk.TelegramClient(new sdk.sessions.StringSession(session), auth.apiId, auth.apiHash, {
    baseLogger: new sdk.Logger("none"), catchUp: false, channelGapBackfill: 0,
    connectionRetries: 2, requestRetries: 2, reconnectRetries: 0, autoReconnect: false
  })
  const native = client as TelegramClient & { invoke(request: TeleprotoApi.AnyRequest): Promise<unknown> }
  client.setTyping = typingSender(sdk.Api, request => native.invoke(request))
  return client
}

export function typingSender(api: typeof TeleprotoApi, invoke: (request: TeleprotoApi.AnyRequest) => Promise<unknown>): NonNullable<TelegramClient["setTyping"]> {
  return async (peer, topMsgId) => {
    await invoke(new api.messages.SetTyping({ peer: peer as TeleprotoApi.TypeEntityLike,
      ...(topMsgId === undefined ? {} : { topMsgId }), action: new api.SendMessageTypingAction() }))
  }
}

const authenticationError = () => new Error("Telegram user authentication failed or the stored account identity changed.")
export function verifyTelegramUser(user: Entity, expected?: string): string {
  const id = longId(user.id)
  if (user.className !== "User" || user.bot === true || user.deleted === true || user.support || !id || !humanId(id) || (expected !== undefined && id !== expected))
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

const inputId = (p: Peer) => p.className === "InputPeerUser" ? `user:${longId(p.userId)}` :
  p.className === "InputPeerChannel" ? `supergroup:${longId(p.channelId)}` : p.className === "InputPeerChat" ? `chat:${longId(p.chatId)}` : undefined

/** Each iterator is at most one SDK page. The source peer is the original TL object, never a username/phone lookup. */
async function readNativePage(client: TelegramClient, original: NativeMessage, author: string | undefined, offsetId: number, limit: number,
  until: number | undefined, check: () => void, verify: () => Promise<void>): Promise<readonly NativeMessage[]> {
  check()
  const to = original.peerId, group = groupId(to), chat = group ?? userPeerId(to)
  if (!to || !chat || (author !== undefined && !humanId(author)) || (!group && (author === undefined || chat !== `user:${author}`)) || !messageId(offsetId) || offsetId > original.id ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid Telegram history scope.")
  const thread = group ? threadOf(group, original.replyTo) : directThreadOf(chat, original.id, original.replyTo)
  if (!thread) throw new Error("Invalid Telegram history topic.")
  const top = thread.threadId.startsWith("topic:") ? Number(thread.threadId.slice(6)) : original.chat?.forum || original.replyTo?.forumTopic ? 1 : undefined
  await verify(); check()
  const peer = await client.getInputEntity(to); check()
  if (inputId(peer) !== chat) throw new Error("Telegram history peer unavailable.")
  const sender = author === undefined ? undefined : group ? await client.getInputEntity(BigInt(author)) : peer
  check()
  if (author !== undefined && (!sender || inputId(sender) !== `user:${author}`)) throw new Error("Telegram history sender unavailable.")
  const rows: NativeMessage[] = []
  for await (const row of client.iterMessages(peer, { ...(sender ? { fromUser: sender } : {}), offsetId, limit,
    ...(top === undefined ? {} : { topMsgId: top }), ...(until === undefined ? {} : { offsetDate: Math.ceil(until / 1000) }) })) {
    check()
    rows.push(row)
    if (rows.length === limit) break
  }
  check(); await verify(); check()
  return rows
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

    const session = new AbortController(), stops: Array<() => void> = []
    let pendingPages = 0
    yield* Effect.callback<never, Error>(resume => {
      const stop = (error: Error) => {
        if (session.signal.aborted) return
        session.abort()
        resume(Effect.fail(error))
      }
      let verifying: Promise<void> | undefined
      const verify = () => verifying ??= client.getMe().then(user => {
        session.signal.throwIfAborted()
        try { verifyTelegramUser(user, account) }
        catch { const error = authenticationError(); stop(error); throw error }
      }).finally(() => { verifying = undefined })
      try {
        stops.push(client.updates.on("connectionState", ({ state }) => {
          if (state === -1 || state === 0) stop(new Error("Telegram connection was lost."))
        }))
        const receive = handlers.receive
        if (receive) {
          const handle = (update: RawUpdate) => {
            const native = update.message, to = native?.peerId, id = native?.id
            if (session.signal.aborted || !native || !to) return
            const history: HistoryReader = { lifetime: session.signal, verify, async page(author, offset, limit, until, signal) {
              if (pendingPages >= 4) throw new Error("Telegram history is busy.")
              pendingPages++
              try { return await readNativePage(client, native, author, offset, limit, until,
                () => { session.signal.throwIfAborted(); signal.throwIfAborted() }, verify) }
              finally { pendingPages-- }
            } }
            const nativeEditOps: NativeEditOps | undefined = typeof client.editMessage === "function" && typeof client.deleteMessages === "function" ? {
              lifetime: session.signal,
              async edit(peer, params) {
                const edit = client.editMessage
                if (typeof edit !== "function" || session.signal.aborted || peer !== to || peer !== native.peerId || !params || typeof params !== "object" ||
                    !Number.isSafeInteger(params.message) || params.message <= 0 || params.message > 0x7fff_ffff || params.message === id ||
                    typeof params.text !== "string" || !Array.isArray(params.formattingEntities) || params.formattingEntities.length !== 0 || params.linkPreview !== false)
                  throw new Error("Invalid Telegram edit target.")
                let result: NativeMessage | undefined, rpcError: unknown
                try {
                  await verify(); session.signal.throwIfAborted()
                  try { result = await edit.call(client, to, { message: params.message, text: params.text, formattingEntities: [], linkPreview: false }) }
                  catch (error) { rpcError = error }
                  session.signal.throwIfAborted(); await verify(); session.signal.throwIfAborted()
                  if (rpcError !== undefined) {
                    const rpcErrors = require("teleproto/errors/RPCErrorList.js") as { MessageNotModifiedError?: new (...args: never[]) => Error }
                    if (rpcErrors.MessageNotModifiedError && rpcError instanceof rpcErrors.MessageNotModifiedError) return { unchanged: true }
                    throw rpcError
                  }
                  if (!result || result.className !== "Message" || result.id !== params.message || result.peerId?.className !== to.className ||
                      (groupId(result.peerId) ?? userPeerId(result.peerId)) !== (groupId(to) ?? userPeerId(to)) || result.out === false ||
                      (result.fromId !== undefined && (result.fromId.className !== "PeerUser" || longId(result.fromId.userId) !== account)))
                    throw new Error("Telegram edit acknowledgement did not match the request.")
                  return result
                } catch { throw new Error("Telegram message edit failed.") }
              },
              async remove(peer, ids) {
                const remove = client.deleteMessages, requestedIds = Array.isArray(ids) ? [...ids] : undefined
                if (typeof remove !== "function" || session.signal.aborted || peer !== to || peer !== native.peerId || !requestedIds || requestedIds.length === 0 ||
                    requestedIds.some(value => !Number.isSafeInteger(value) || value <= 0 || value > 0x7fff_ffff || value === id))
                  throw new Error("Invalid Telegram delete target.")
                try {
                  await verify(); session.signal.throwIfAborted()
                  let rpcError: unknown
                  try { await remove.call(client, to, requestedIds, { revoke: true }) } catch (error) { rpcError = error }
                  session.signal.throwIfAborted(); await verify(); session.signal.throwIfAborted()
                  if (rpcError !== undefined) throw rpcError
                } catch { throw new Error("Telegram message deletion failed.") }
              }
            } : undefined
            try {
              receive(update, async (peer, params) => {
                if (session.signal.aborted) throw new Error("Telegram session is closed.")
                if (peer !== to || params.replyTo !== id) throw new Error("Invalid Telegram reply target.")
                try {
                  await verify(); session.signal.throwIfAborted()
                  const sent = await client.sendMessage(to, params)
                  session.signal.throwIfAborted(); await verify(); session.signal.throwIfAborted()
                  return sent
                } catch { throw new Error("Telegram message delivery failed.") }
              }, history, nativeEditOps, async (peer, topMsgId) => {
                if (session.signal.aborted || peer !== to || peer !== native.peerId || !client.setTyping ||
                    (topMsgId !== undefined && (!Number.isSafeInteger(topMsgId) || topMsgId <= 0))) throw new Error("Invalid Telegram typing target.")
                await verify(); session.signal.throwIfAborted()
                await client.setTyping(to, topMsgId)
                session.signal.throwIfAborted(); await verify(); session.signal.throwIfAborted()
              })
            } catch { stop(new Error("Could not process Telegram update.")) }
          }
          stops.push(client.updates.on(["newMessage", "newChannelMessage"], handle))
          stops.push(client.updates.on(["editMessage", "editChannelMessage"], handle))
        }
        handlers.ready(account)
      } catch { stop(new Error("Could not start the Telegram subscription.")) }
    }).pipe(Effect.ensuring(Effect.sync(() => {
      session.abort()
      for (const stop of stops.reverse()) { try { stop() } catch { /* destroy also removes remaining SDK handlers */ } }
    })))
  }))
}

export const serveTeleproto = makeTeleprotoTransport()
export type { Dialog }
