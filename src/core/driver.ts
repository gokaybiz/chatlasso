import { Effect } from "effect"
import type { ChatDriver, HistoryPage, HistoryQuery } from "./ports/capabilities.js"
import { inHistoryBounds, MAX_MESSAGES } from "./conversation/windows.js"
import { messageBody, isControlText, platformParser, type ChatMessage, type ParsedMessage } from "./message.js"
import { canonicalHash } from "./evidence/sender-privacy.js"
import type { MemoryIdentity } from "./ports/memory.js"

export type { PlatformParser, ParsedMessage } from "./message.js"
export type ChatHistory<Native> =
  | { readonly kind: "platform"; readonly read: (native: Native, request: ChatMessage, query: HistoryQuery, isNameAddress?: (text: string) => boolean) => Effect.Effect<HistoryPage, Error> }
  | { readonly kind: "observed"; readonly capacity?: number }
  | { readonly kind: "none" }
export type ChatDelivery<Native> =
  | { readonly kind: "native"; readonly providesReplyIds?: boolean; readonly reply: (native: Native, text: string, request: ChatMessage, onNativeId?: (outgoingId: string) => void) => Effect.Effect<void, Error> }
  | { readonly kind: "text"; readonly send: (destination: Pick<ChatMessage, "chatId" | "threadId">, text: string) => Effect.Effect<void, Error> }

export interface ChatDriverOptions<Native> extends Pick<ChatDriver, "setup" | "listChats" | "listenOnly" | "formatSummary"> {
  readonly allowedChats: readonly string[]
  /** Exact, separately opted-in direct chat IDs. Omitted means no private chats. */
  readonly allowedDirectChats?: readonly string[]
  /** Stop emitting and release the subscription on interruption. */
  readonly subscribe: (emit: (event: Native) => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean) => Effect.Effect<void, Error>
  /** Pure projection of SDK metadata. It is also used to recheck the native handle before I/O. */
  readonly normalize: (raw: Native) => ParsedMessage | undefined
  readonly history: ChatHistory<Native>
  readonly delivery: ChatDelivery<Native>
  /** Pure projection of authenticated account/author metadata. A live receipt snapshots it and rechecks it before use. */
  readonly memoryIdentity?: (native: Native, request: ChatMessage) => MemoryIdentity | undefined
}

const invalid = () => Effect.fail(new Error("Chat request was not admitted by this driver"))
const keyOf = (m: ChatMessage) => JSON.stringify([m.chatId, m.threadId, m.id])

function scopeHistory(rows: Iterable<ChatMessage>, request: ChatMessage, query: HistoryQuery, complete: boolean, isNameAddress?: (text: string) => boolean): HistoryPage {
  const unique = new Map<string, ChatMessage>()
  for (const m of rows) {
    if (typeof m.text !== "string") continue
    if (!inHistoryBounds(m, request, query.since, query.until)) {
      if (query.since !== undefined || query.until !== undefined) complete = false // a remote limit may have displaced in-range rows
      continue
    }
    const body = messageBody(m)
    if (m.isDirect === request.isDirect && m.fromSelf === false && m.selfOrigin === undefined && m.chatId === request.chatId && m.threadId === request.threadId &&
      m.id !== request.id && m.text.trim() && !isControlText(body) && !isNameAddress?.(m.text)) unique.set(m.id, m)
  }
  const messages = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-query.limit)
  return { messages, complete }
}

/** Platform-specific authentication, raw events, and I/O remain inside the adapter. */
export function makeChatDriver<Native>(options: ChatDriverOptions<Native>): ChatDriver {
  const { allowedChats, allowedDirectChats = [], subscribe, normalize, history, delivery, memoryIdentity, ...lifecycle } = options
  const parse = platformParser(normalize)
  const allowed = new Set(allowedChats)
  const allowedDirect = new Set(allowedDirectChats)
  const handles = new WeakMap<ChatMessage, { native: Native; identity?: MemoryIdentity; isNameAddress?: (text: string) => boolean }>()
  const observed = new Map<string, ChatMessage>()
  let arrival = 0
  // One extra retained row can disclose a truncated rolling window without sending it to the model.
  const capacity = history.kind === "observed" ? history.capacity ?? MAX_MESSAGES + 1 : 0
  if (history.kind === "observed" && !(Number.isSafeInteger(capacity) && capacity > 0)) throw new RangeError("Observed history capacity must be a positive safe integer")

  function admitted(event: Native) {
    let m: ChatMessage | undefined
    try { m = parse(event) } catch { return }
    // JS plugins must supply the provenance too: a missing direct/self/replay flag is not an authorized peer.
    const direct = m?.isDirect === true
    if (!m || (direct ? !allowedDirect.has(m.chatId) || allowed.has(m.chatId) || m.threadId !== m.chatId : m.isDirect !== false || !allowed.has(m.chatId) || allowedDirect.has(m.chatId)) || typeof m.historical !== "boolean" || typeof m.chatId !== "string" || !m.chatId || typeof m.id !== "string" || !m.id ||
      (m.threadId !== undefined && (typeof m.threadId !== "string" || !m.threadId)) || (m.speakerName != null && typeof m.speakerName !== "string") ||
      (m.speakerKey != null && (typeof m.speakerKey !== "string" || !m.speakerKey.trim())) ||
      (m.senderHash !== undefined && !canonicalHash(m.senderHash)) ||
      (m.textWithoutSelfMention !== undefined && typeof m.textWithoutSelfMention !== "string") || typeof m.text !== "string" || typeof m.speaker !== "string" || !Number.isSafeInteger(m.timestamp) ||
      (m.sequence !== undefined && !Number.isSafeInteger(m.sequence))) return
    if (direct ? m.historical !== false || m.fromSelf !== false || m.selfOrigin !== undefined :
      !(m.fromSelf === false && m.selfOrigin === undefined) && !(m.fromSelf === true && m.selfOrigin === "operator")) return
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
    return m !== undefined && m.chatId === request.chatId && m.threadId === request.threadId && m.isDirect === request.isDirect &&
      m.id === request.id && m.timestamp === request.timestamp && m.fromSelf === request.fromSelf && m.historical === request.historical
  }
  return {
    ...lifecycle,
    providesReplyIds: delivery.kind === "native" && delivery.providesReplyIds === true,
    run: (emit, isTrackedReply, isNameAddress) => (!allowed.size && !allowedDirect.size) || allowed.has("*") || allowedDirect.has("*") ? Effect.fail(new Error("An explicit list of allowed conversations is required")) : subscribe(event => {
      const m = admitted(event)
      if (!m) return
      // Only normalized scalar fields cross the boundary; never put native SDK objects in observed history.
      const { chatId, id, replyToId, timestamp, speaker, speakerName, senderHash, text, fromSelf, selfOrigin, historical, isDirect, textWithoutSelfMention } = m
      const sequence = m.sequence ?? arrival + 1
      if (!Number.isSafeInteger(sequence)) return
      arrival = Math.max(arrival, sequence)
      const message: ChatMessage = Object.freeze({ chatId, threadId: m.threadId, id, timestamp, sequence, speaker, speakerName,
        ...(m.speakerKey === undefined ? {} : { speakerKey: m.speakerKey }), ...(senderHash === undefined ? {} : { senderHash }),
        ...(typeof replyToId === "string" && replyToId.trim() && replyToId !== id ? { replyToId } : {}),
        text, fromSelf, selfOrigin, historical, isDirect, mentionsSelf: m.mentionsSelf === true, textWithoutSelfMention })
      const body = messageBody(message)
      if (history.kind === "observed" && !fromSelf && text.trim() && !isControlText(body) && !isNameAddress?.(text) &&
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
      if (history.kind === "observed") return Effect.succeed(scopeHistory(observed.values(), request, query, false, isNameAddress))
      if (!sameNativeTarget(native, request)) return invalid()
      return history.read(native, request, query, isNameAddress).pipe(Effect.map(page => ({ ...page, ...scopeHistory(page.messages, request, query, page.complete, isNameAddress) })))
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
