import { Effect } from "effect"
import type { ChatDriver, HistoryPage, HistoryQuery, ReplyReceipt } from "./ports/capabilities.js"
import { MAX_MESSAGES } from "./conversation/windows.js"
import { scopeHistory, validHistoryQuery } from "./conversation/history.js"
import { messageBody, isControlText, platformParser, type ChatMessage, type ParsedMessage } from "./message.js"
import { canonicalHash } from "./evidence/sender-privacy.js"
import type { MemoryIdentity } from "./ports/memory.js"

export type { PlatformParser, ParsedMessage } from "./message.js"
export type ChatHistory<Native> =
  | { readonly kind: "platform"; readonly read: (native: Native, request: ChatMessage, query: HistoryQuery, isNameAddress?: (text: string) => boolean) => Effect.Effect<HistoryPage, Error> }
  | { readonly kind: "observed"; readonly capacity?: number }
  | { readonly kind: "none" }
export type ChatDelivery<Native> =
  | { readonly kind: "native"; readonly providesReplyIds?: boolean
      readonly reply: (native: Native, text: string, request: ChatMessage, onNativeId?: (outgoingId: string) => void,
        onReceipt?: (receipt: ReplyReceipt) => void) => Effect.Effect<void, Error>
      readonly editReply?: (native: Native, text: string, request: ChatMessage, receipt: ReplyReceipt,
        onNativeId?: (outgoingId: string) => void) => Effect.Effect<void, Error> }
  | { readonly kind: "text"; readonly send: (destination: Pick<ChatMessage, "chatId" | "threadId">, text: string) => Effect.Effect<void, Error> }

export interface ChatDriverOptions<Native> extends Pick<ChatDriver, "setup" | "listChats" | "listenOnly" | "formatSummary"> {
  readonly allowedChats: readonly string[]
  /** Separately authorized direct chat IDs, or the sole "*" policy for a bound account-wide listener. */
  readonly allowedDirectChats?: readonly string[]
  /** Stop emitting and release the subscription on interruption. */
  readonly subscribe: (emit: (event: Native) => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean) => Effect.Effect<void, Error>
  /** Pure projection of SDK metadata. It is also used to recheck the native handle before I/O. */
  readonly normalize: (raw: Native) => ParsedMessage | undefined
  readonly history: ChatHistory<Native>
  readonly delivery: ChatDelivery<Native>
  /** Platform evidence remains provisional for live, unmentioned direct turns until the host classifies ordinary chat. */
  readonly recordDirectOriginal?: (native: Native, request: ChatMessage) => Effect.Effect<void, Error>
  /** Exact archived-original lookup for the reply target; never reads a native preview. */
  readonly quotedOriginal?: (native: Native, request: ChatMessage) => Effect.Effect<ChatMessage | undefined, Error>
  /** Pure projection of authenticated account/author metadata. A live receipt snapshots it and rechecks it before use. */
  readonly memoryIdentity?: (native: Native, request: ChatMessage) => MemoryIdentity | undefined
  /** Optional best-effort native indicator using this admitted request receipt only. */
  readonly typing?: (native: Native, request: ChatMessage) => Effect.Effect<void, Error>
}

const invalid = () => Effect.fail(new Error("Chat request was not admitted by this driver"))
const keyOf = (m: ChatMessage) => JSON.stringify([m.chatId, m.threadId, m.id])

/** Platform-specific authentication, raw events, and I/O remain inside the adapter. */
export function makeChatDriver<Native>(options: ChatDriverOptions<Native>): ChatDriver {
  const { allowedChats, allowedDirectChats = [], subscribe, normalize, history, delivery, memoryIdentity, recordDirectOriginal, quotedOriginal, typing, ...lifecycle } = options
  const parse = platformParser(normalize)
  const allowed = new Set(allowedChats)
  const allowedDirect = new Set(allowedDirectChats)
  const allGroups = allowed.size === 1 && allowed.has("*"), allDirect = allowedDirect.size === 1 && allowedDirect.has("*")
  const handles = new WeakMap<ChatMessage, { native: Native; identity?: MemoryIdentity; pending: boolean; isNameAddress?: (text: string) => boolean }>()
  const receipts = new WeakMap<ReplyReceipt, { source: string; author: string | null; sequence: number }>()
  const revised = new Set<string>()
  const sourceOf = (m: ChatMessage) => JSON.stringify([keyOf(m), m.isDirect, m.timestamp, m.sequence ?? null,
    m.replyToId ?? null, m.fromSelf, m.selfOrigin ?? null, m.historical])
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
    if (!m || m.chatId === "*" || (direct ? (!allDirect && !allowedDirect.has(m.chatId)) || allowed.has(m.chatId) || m.threadId !== m.chatId : m.isDirect !== false || (!allGroups && !allowed.has(m.chatId)) || allowedDirect.has(m.chatId)) || typeof m.historical !== "boolean" || typeof m.chatId !== "string" || !m.chatId || typeof m.id !== "string" || !m.id ||
      (m.threadId !== undefined && (typeof m.threadId !== "string" || !m.threadId)) || (m.speakerName != null && typeof m.speakerName !== "string") ||
      (m.speakerKey != null && (typeof m.speakerKey !== "string" || !m.speakerKey.trim())) ||
      (m.senderHash !== undefined && !canonicalHash(m.senderHash)) ||
      (m.mentionedSpeakerKeys !== undefined && (!Array.isArray(m.mentionedSpeakerKeys) || m.mentionedSpeakerKeys.length !== 1 ||
        typeof m.mentionedSpeakerKeys[0] !== "string" || !m.mentionedSpeakerKeys[0].trim())) ||
      (m.textWithoutSelfMention !== undefined && typeof m.textWithoutSelfMention !== "string") || typeof m.text !== "string" || typeof m.speaker !== "string" || !Number.isSafeInteger(m.timestamp) ||
      (m.sequence !== undefined && !Number.isSafeInteger(m.sequence)) ||
      (m.revision !== undefined && (!m.revision || m.historical !== false || !Number.isSafeInteger(m.revision.sequence) || m.revision.sequence < 1 ||
        !Number.isSafeInteger(m.revision.editedAt) || m.revision.editedAt < m.timestamp || m.revision.editedAt > 8_640_000_000_000_000))) return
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
      m.id === request.id && m.timestamp === request.timestamp && (m.sequence === undefined || m.sequence === request.sequence) && m.speakerKey === request.speakerKey &&
      (typeof m.replyToId === "string" && m.replyToId.trim() && m.replyToId !== m.id ? m.replyToId : undefined) === request.replyToId &&
      m.fromSelf === request.fromSelf && m.selfOrigin === request.selfOrigin && m.historical === request.historical && m.text === request.text &&
      m.revision?.sequence === request.revision?.sequence && m.revision?.editedAt === request.revision?.editedAt &&
      JSON.stringify(m.mentionedSpeakerKeys ?? []) === JSON.stringify(request.mentionedSpeakerKeys ?? [])
  }
  function observe(message: ChatMessage) {
    const key = keyOf(message)
    if (!observed.has(key)) {
      const { mentionedSpeakerKeys: _requestLocalMention, ...archived } = message
      observed.set(key, Object.freeze(archived)) // never retain live SDK receipts or request-local mention targets in evidence
      if (observed.size > capacity) observed.delete(observed.keys().next().value!)
    }
  }
  return {
    ...lifecycle,
    providesReplyIds: delivery.kind === "native" && delivery.providesReplyIds === true,
    run: (emit, isTrackedReply, isNameAddress) => (!allowed.size && !allowedDirect.size) || (allowed.has("*") && !allGroups) || (allowedDirect.has("*") && !allDirect) ? Effect.fail(new Error("An explicit list of allowed conversations is required")) : subscribe(event => {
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
        text, fromSelf, selfOrigin, historical, isDirect, mentionsSelf: m.mentionsSelf === true, textWithoutSelfMention,
        ...(!historical && m.mentionedSpeakerKeys?.length === 1 ? { mentionedSpeakerKeys: Object.freeze([m.mentionedSpeakerKeys[0]!]) } : {}),
      ...(m.revision === undefined ? {} : { revision: Object.freeze({ sequence: m.revision.sequence, editedAt: m.revision.editedAt }) }) })
      const body = messageBody(message)
      if (message.revision) {
        revised.add(keyOf(message)); observed.delete(keyOf(message))
        if (revised.size > MAX_MESSAGES + 1) revised.delete(revised.values().next().value!)
      }
      const eligible = !message.revision && !revised.has(keyOf(message)) && !fromSelf && !!text.trim() && !isControlText(body) && !isNameAddress?.(text) &&
        !(message.replyToId && isTrackedReply?.(chatId, message.threadId, message.replyToId))
      const pending = eligible && isDirect && !historical && isNameAddress !== undefined
      if (eligible && !pending && history.kind === "observed") observe(message)
      handles.set(message, { native: event, identity: identityOf(event, message), isNameAddress, pending }); emit(message)
    }, isTrackedReply, isNameAddress),
    ...(quotedOriginal ? { quotedOriginal: (request: ChatMessage) => Effect.suspend((): Effect.Effect<ChatMessage | undefined, Error> => {
      const handle = handles.get(request)
      if (!handle || request.historical || !sameNativeTarget(handle.native, request)) return invalid()
      if (!request.replyToId) return Effect.succeed(undefined)
      return quotedOriginal(handle.native, request).pipe(Effect.flatMap(original => {
        if (!sameNativeTarget(handle.native, request)) return invalid()
        if (original === undefined) return Effect.succeed(undefined)
        const validCutoff = original.timestamp < request.timestamp ||
          (original.timestamp === request.timestamp && request.sequence !== undefined && original.sequence !== undefined &&
            Number.isSafeInteger(original.sequence) && original.sequence < request.sequence)
        const valid = original.id === request.replyToId && original.chatId === request.chatId && original.threadId === request.threadId &&
          original.isDirect === request.isDirect && original.historical === true && original.fromSelf === false &&
          Number.isSafeInteger(original.timestamp) && validCutoff && typeof original.text === "string" && !!original.text.trim() &&
          typeof original.speaker === "string" && (original.speakerName == null || typeof original.speakerName === "string") &&
          (original.speakerKey == null || (typeof original.speakerKey === "string" && !!original.speakerKey.trim())) && original.revision === undefined
        return valid ? Effect.succeed(Object.freeze({ ...original })) : invalid()
      }))
    }) } : {}),
    ...(typing ? { typing: (request: ChatMessage) => Effect.suspend(() => {
      const handle = handles.get(request)
      return handle && !request.historical && sameNativeTarget(handle.native, request) ? typing(handle.native, request) : Effect.void
    }) } : {}),
    history: (request, query) => Effect.suspend((): Effect.Effect<HistoryPage, Error> => {
      const handle = handles.get(request)
      if (!handle || !validHistoryQuery(query)) return invalid()
      const { native, isNameAddress } = handle
      if (history.kind === "none") return Effect.succeed({ messages: [], complete: false })
      if (history.kind === "observed") return Effect.succeed(scopeHistory(observed.values(), request, query, false, isNameAddress))
      if (!sameNativeTarget(native, request)) return invalid()
      return history.read(native, request, query, isNameAddress).pipe(Effect.map(page => {
        const originals = page.messages.filter(row => !row || row.chatId !== request.chatId || row.threadId !== request.threadId ||
          row.isDirect !== request.isDirect || !revised.has(keyOf(row)))
        return { ...page, ...scopeHistory(originals, request, query, page.complete && originals.length === page.messages.length, isNameAddress) }
      }))
    }),
    reply: (request, text, onNativeId, onReceipt) => Effect.suspend(() => {
      const handle = handles.get(request)
      if (!handle) return invalid()
      if (delivery.kind === "text") return delivery.send({ chatId: request.chatId, threadId: request.threadId }, text)
      const { native } = handle
      return sameNativeTarget(native, request) ? delivery.reply(native, text, request, onNativeId, receipt => {
        if (!receipt || typeof receipt !== "object" || !sameNativeTarget(native, request)) return
        const binding = receipts.get(receipt)
        if (binding && (binding.source !== sourceOf(request) || binding.author !== (request.speakerKey ?? null))) return
        if (!binding) receipts.set(receipt, { source: sourceOf(request), author: request.speakerKey ?? null, sequence: request.revision?.sequence ?? 0 })
        onReceipt?.(receipt)
      }) : invalid()
    }),
    ...(delivery.kind === "native" && delivery.editReply ? { editReply: (request: ChatMessage, text: string, receipt: ReplyReceipt, onNativeId?: (outgoingId: string) => void) => Effect.suspend(() => {
      const handle = handles.get(request), binding = receipt && typeof receipt === "object" ? receipts.get(receipt) : undefined
      if (!handle || !sameNativeTarget(handle.native, request) || !binding || !request.revision || !binding.author || binding.source !== sourceOf(request) ||
        binding.author !== request.speakerKey || request.revision.sequence <= binding.sequence) return invalid()
      binding.sequence = request.revision.sequence
      return delivery.editReply!(handle.native, text, request, receipt, onNativeId)
    }) } : {}),
    ...(history.kind === "observed" || recordDirectOriginal ? { recordDirectOriginal: (m: ChatMessage) => Effect.suspend(() => {
      const h = handles.get(m)
      if (!h || !sameNativeTarget(h.native, m)) return invalid()
      if (!h.pending || m.revision) return Effect.void
      h.pending = false
      if (history.kind === "observed") observe(m)
      return recordDirectOriginal?.(h.native,m) ?? Effect.void
    }) } : {}),
    ...(memoryIdentity ? { memoryIdentity: (request: ChatMessage) => {
      const handle = handles.get(request)
      if (!handle?.identity || !sameNativeTarget(handle.native, request)) return
      const current = identityOf(handle.native, request)
      return current?.namespace === handle.identity.namespace && current.author === handle.identity.author ? handle.identity : undefined
    } } : {})
  }
}
