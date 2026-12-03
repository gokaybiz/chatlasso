import { Effect } from "effect"
import type { ChatDriver, ChatMessage, HistoryPage, HistoryQuery } from "./bot.js"
import { MAX_MESSAGES } from "./windows.js"
import { commandBody, isChatCommand, matchesAddress } from "./question-context.js"
import { canonicalHash } from "./sender-privacy.js"
import type { MemoryIdentity } from "./memory.js"

export type NormalizedChatMessage = Omit<ChatMessage, "threadId" | "mentionsSelf"> & {
  readonly threadId?: string
  readonly mentionsSelf?: boolean
}
export type ChatHistory<Native> =
  | { readonly kind: "platform"; readonly read: (native: Native, request: ChatMessage, query: HistoryQuery, isNameAddress?: (text: string) => boolean) => Effect.Effect<HistoryPage, Error> }
  | { readonly kind: "observed"; readonly capacity?: number }
  | { readonly kind: "none" }
export type ChatDelivery<Native> =
  | { readonly kind: "native"; readonly reply: (native: Native, text: string, request: ChatMessage, onNativeId?: (outgoingId: string) => void) => Effect.Effect<void, Error> }
  | { readonly kind: "text"; readonly send: (destination: Pick<ChatMessage, "chatId" | "threadId">, text: string) => Effect.Effect<void, Error> }

export interface ChatDriverOptions<Native> extends Pick<ChatDriver, "setup" | "listChats" | "listenOnly" | "formatSummary"> {
  readonly allowedChats: readonly string[]
  /** Stop emitting and release the subscription on interruption. */
  readonly subscribe: (emit: (event: Native) => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean) => Effect.Effect<void, Error>
  /** Pure projection of SDK metadata. It is also used to recheck the native handle before I/O. */
  readonly normalize: (event: Native) => NormalizedChatMessage | undefined
  readonly history: ChatHistory<Native>
  readonly delivery: ChatDelivery<Native>
  /** Pure projection of authenticated account/author metadata. A live receipt snapshots it and rechecks it before use. */
  readonly memoryIdentity?: (native: Native, request: ChatMessage) => MemoryIdentity | undefined
}

const invalid = () => Effect.fail(new Error("Chat request was not admitted by this driver"))
const keyOf = (m: ChatMessage) => JSON.stringify([m.chatId, m.threadId, m.id])
const before = (a: ChatMessage, b: ChatMessage) => a.timestamp < b.timestamp ||
  (a.timestamp === b.timestamp && a.sequence !== undefined && b.sequence !== undefined && a.sequence < b.sequence)

function scopeHistory(rows: Iterable<ChatMessage>, request: ChatMessage, query: HistoryQuery, isNameAddress?: (text: string) => boolean) {
  const unique = new Map<string, ChatMessage>()
  for (const m of rows) {
    if (typeof m.text !== "string") continue
    const body = commandBody(m)
    if (m.isDirect === false && m.fromSelf === false && m.selfOrigin === undefined && m.chatId === request.chatId && m.threadId === request.threadId &&
      m.id !== request.id && m.text.trim() && !isChatCommand(body) && !matchesAddress(body, m.text, isNameAddress) && before(m, request) && (query.since === undefined || m.timestamp >= query.since)) unique.set(m.id, m)
  }
  return [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-query.limit)
}

/** Platform-specific authentication, raw events, and I/O remain inside the adapter. */
export function makeChatDriver<Native>(options: ChatDriverOptions<Native>): ChatDriver {
  const { allowedChats, subscribe, normalize, history, delivery, memoryIdentity, ...lifecycle } = options
  const allowed = new Set(allowedChats)
  const handles = new WeakMap<ChatMessage, { native: Native; identity?: MemoryIdentity; isNameAddress?: (text: string) => boolean }>()
  const observed = new Map<string, ChatMessage>()
  let arrival = 0
  // One extra retained row can disclose a truncated rolling window without sending it to the model.
  const capacity = history.kind === "observed" ? history.capacity ?? MAX_MESSAGES + 1 : 0
  if (history.kind === "observed" && !(Number.isSafeInteger(capacity) && capacity > 0)) throw new RangeError("Observed history capacity must be a positive safe integer")

  function admitted(event: Native) {
    let m: NormalizedChatMessage | undefined
    try { m = normalize(event) } catch { return }
    // JS plugins must supply the provenance too: a missing direct/self/replay flag is not an authorized peer.
    if (!m || m.isDirect !== false || typeof m.historical !== "boolean" || !allowed.has(m.chatId) || typeof m.chatId !== "string" || !m.chatId || typeof m.id !== "string" || !m.id ||
      (m.threadId !== undefined && (typeof m.threadId !== "string" || !m.threadId)) || (m.speakerName != null && typeof m.speakerName !== "string") ||
      (m.speakerKey != null && (typeof m.speakerKey !== "string" || !m.speakerKey.trim())) ||
      (m.senderHash !== undefined && !canonicalHash(m.senderHash)) ||
      (m.commandText !== undefined && typeof m.commandText !== "string") || typeof m.text !== "string" || typeof m.speaker !== "string" || !Number.isSafeInteger(m.timestamp) ||
      (m.sequence !== undefined && !Number.isSafeInteger(m.sequence))) return
    if (!(m.fromSelf === false && m.selfOrigin === undefined) && !(m.fromSelf === true && m.selfOrigin === "operator")) return
    return m
  }
  function identityOf(event: Native, request: ChatMessage): MemoryIdentity | undefined {
    if (!memoryIdentity || request.historical) return
    try {
      const identity = memoryIdentity(event, request)
      if (identity && typeof identity.namespace === "string" && identity.namespace.trim() && typeof identity.author === "string" && identity.author.trim())
        return Object.freeze({ namespace: identity.namespace, author: identity.author })
    } catch { /* Missing platform authentication disables notes for this receipt. */ }
  }
  function sameNativeTarget(event: Native, request: ChatMessage) {
    const m = admitted(event)
    return m !== undefined && m.chatId === request.chatId && (m.threadId ?? m.chatId) === request.threadId &&
      m.id === request.id && m.timestamp === request.timestamp && m.fromSelf === request.fromSelf && m.historical === request.historical
  }
  return {
    ...lifecycle,
    run: (emit, isTrackedReply, isNameAddress) => !allowed.size || allowed.has("*") ? Effect.fail(new Error("An explicit list of allowed groups is required")) : subscribe(event => {
      const m = admitted(event)
      if (!m) return
      // Only normalized scalar fields cross the boundary; never put native SDK objects in observed history.
      const { chatId, id, replyToId, timestamp, speaker, speakerName, senderHash, text, fromSelf, selfOrigin, historical, commandText } = m
      const sequence = m.sequence ?? arrival + 1
      if (!Number.isSafeInteger(sequence)) return
      arrival = Math.max(arrival, sequence)
      const message: ChatMessage = Object.freeze({ chatId, threadId: m.threadId ?? chatId, id, timestamp, sequence, speaker, speakerName,
        ...(m.speakerKey === undefined ? {} : { speakerKey: m.speakerKey }), ...(senderHash === undefined ? {} : { senderHash }),
        ...(typeof replyToId === "string" && replyToId.trim() && replyToId !== id ? { replyToId } : {}),
        text, fromSelf, selfOrigin, historical, isDirect: false, mentionsSelf: m.mentionsSelf === true, commandText })
      const body = commandBody(message)
      if (history.kind === "observed" && !fromSelf && text.trim() && !isChatCommand(body) && !matchesAddress(body, text, isNameAddress) &&
          !(message.replyToId && isTrackedReply?.(chatId, message.threadId, message.replyToId))) {
        const key = keyOf(message)
        if (!observed.has(key)) {
          // Separate snapshot: keeping a receipt key in the cache would also keep its native event alive.
          observed.set(key, Object.freeze({ ...message }))
          if (observed.size > capacity) observed.delete(observed.keys().next().value!)
        }
      }
      handles.set(message, { native: event, identity: identityOf(event, message), isNameAddress }); emit(message)
    }, isTrackedReply, isNameAddress),
    history: (request, query) => Effect.suspend((): Effect.Effect<HistoryPage, Error> => {
      const handle = handles.get(request)
      if (!handle || !Number.isSafeInteger(query.limit) || query.limit < 1) return invalid()
      const { native, isNameAddress } = handle
      if (history.kind === "none") return Effect.succeed({ messages: [], complete: false })
      if (history.kind === "observed") return Effect.succeed({ messages: scopeHistory(observed.values(), request, query, isNameAddress), complete: false })
      if (!sameNativeTarget(native, request)) return invalid()
      return history.read(native, request, query, isNameAddress).pipe(Effect.map(page => ({ ...page, messages: scopeHistory(page.messages, request, query, isNameAddress) })))
    }),
    reply: (request, text, onNativeId) => Effect.suspend(() => {
      const handle = handles.get(request)
      if (!handle) return invalid()
      if (delivery.kind === "text") return delivery.send({ chatId: request.chatId, threadId: request.threadId }, text)
      const { native } = handle
      return sameNativeTarget(native, request) ? delivery.reply(native, text, request, onNativeId) : invalid()
    }),
    ...(memoryIdentity ? { memoryIdentity: (request: ChatMessage) => {
      const handle = handles.get(request)
      if (!handle?.identity || !sameNativeTarget(handle.native, request)) return
      const current = identityOf(handle.native, request)
      return current?.namespace === handle.identity.namespace && current.author === handle.identity.author ? handle.identity : undefined
    } } : {})
  }
}
