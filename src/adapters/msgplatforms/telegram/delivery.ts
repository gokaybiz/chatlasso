import { Effect } from "effect"
import type { ChatMessage } from "../../../core/message.js"
import { directThreadOf, groupId, messageId, threadOf, userPeerId } from "./messages.js"
import type { NativeMessage, Send, SendParams } from "./native.js"

export const replyMarker = "🤖 "
const limit = 4096

/** Telegram counts UTF-16 code units; keep the robot marker on every part and never divide a surrogate pair. */
export function* replyChunks(text: string) {
  const bodyLimit = limit - replyMarker.length
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + bodyLimit, text.length)
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(text[end]!)) end--
    yield text.slice(start, end)
    start = end
  }
}

export function validateReplyTarget(native: NativeMessage, text: string, target: ChatMessage) {
  const peer = native.peerId, group = groupId(peer), chat = group ?? userPeerId(peer)
  if (!peer || !chat || chat !== target.chatId || String(native.id) !== target.id || native.message !== target.text || !text.trim())
    throw new Error("Invalid Telegram reply target or body.")
  const thread = group ? threadOf(group, native.replyTo) : directThreadOf(chat, native.id, native.replyTo)
  if (!thread || thread.threadId !== target.threadId || (!group && thread.replyToId !== target.replyToId))
    throw new Error("Invalid Telegram reply target or body.")
}

/** Promise-native RPC loop shared by ordinary and owned delivery; each dispatched call is awaited before checking the next part. */
export async function sendReplyNative(native: NativeMessage, send: Send, text: string, target: ChatMessage,
  onId?: (id: string) => void, onConfirmedPart?: (id: string) => void, beforePart?: () => void): Promise<void> {
  const peer = native.peerId, group = groupId(peer), chat = group ?? userPeerId(peer)
  if (!peer || !chat) throw new Error("Invalid Telegram reply target or body.")
  validateReplyTarget(native, text, target)
  const topic = target.threadId!.startsWith("topic:") ? Number(target.threadId!.slice(6)) : undefined
  const top = topic !== undefined && topic !== native.id ? topic : undefined
  const quote = originalQuote(native)
  let id: number | undefined
  for (const part of replyChunks(text)) {
    beforePart?.()
    const sent = await send(peer, { message: replyMarker + part, replyTo: native.id,
      ...(top === undefined ? {} : { topMsgId: top }), ...quote, formattingEntities: [], linkPreview: false })
    // UpdateShortSentMessage can omit the header. If the server does return one, it must agree with the RPC target.
    const branch = sent?.replyTo && (group ? threadOf(group, sent.replyTo) : directThreadOf(chat, sent.id, sent.replyTo))
    if (sent?.className !== "Message" || sent.out === false || (groupId(sent.peerId) ?? userPeerId(sent.peerId)) !== chat || !messageId(sent.id) || sent.id === native.id ||
        sent.replyTo && (branch?.threadId !== target.threadId || branch.replyToId !== target.id))
      throw new Error("Telegram did not confirm the outgoing message.")
    id = sent.id
    onConfirmedPart?.(String(id))
  }
  if (id !== undefined) onId?.(String(id))
}

/** Each part replies to the actual incoming message. Only a fully delivered reply can open one continuation. */
export const sendReply = (native: NativeMessage, send: Send, text: string, target: ChatMessage, onId?: (id: string) => void, onConfirmedPart?: (id: string) => void) => {
  try { validateReplyTarget(native, text, target) }
  catch { return Effect.fail(new Error("Invalid Telegram reply target or body.")) }
  return Effect.tryPromise({ try: () => sendReplyNative(native, send, text, target, onId, onConfirmedPart), catch: () => new Error("Telegram reply delivery failed.") })
}

// Telegram matches quoted text AND these formatting entities against the original.
const quoteStyles = new Set(["MessageEntityBold", "MessageEntityItalic", "MessageEntityUnderline", "MessageEntityStrike",
  "MessageEntitySpoiler", "MessageEntityCustomEmoji", "MessageEntityFormattedDate"])

function originalQuote(native: NativeMessage): Pick<SendParams, "quoteText" | "quoteOffset" | "quoteEntities"> {
  const source = native.message
  if (!source) return {}
  let bytes = 0, end = 0
  for (const ch of source) {
    const size = Buffer.byteLength(ch, "utf8")
    if (bytes + size > 1024) break
    bytes += size; end += ch.length
  }
  const styles = native.entities?.filter(e => quoteStyles.has(e.className)) ?? []
  // Never send a clipped custom emoji, re-create styling, or change SDK objects. Shorten the prefix
  // if it bisects a range; if no exact styled prefix fits, replyTo still gives a native preview.
  for (const e of [...styles].sort((a, b) => b.offset - a.offset)) {
    if (!Number.isSafeInteger(e.offset) || e.offset < 0 || !Number.isSafeInteger(e.length) || e.length <= 0 ||
        e.offset + e.length > source.length) return {}
    if (e.offset < end && e.offset + e.length > end) end = e.offset
  }
  if (!end) return {}
  const quoteEntities = styles.filter(e => e.offset < end)
  return { quoteText: source.slice(0, end), quoteOffset: 0, ...(quoteEntities.length ? { quoteEntities } : {}) }
}
