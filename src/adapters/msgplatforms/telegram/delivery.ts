import { Effect } from "effect"
import type { ChatMessage } from "../../../core/message.js"
import { groupId, messageId, threadOf, userPeerId } from "./messages.js"
import type { NativeMessage, Send, SendParams } from "./native.js"

const marker = "🤖 "
const limit = 4096

/** Telegram counts UTF-16 code units; keep the robot marker on every part and never divide a surrogate pair. */
function* chunks(text: string) {
  const bodyLimit = limit - marker.length
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + bodyLimit, text.length)
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(text[end]!)) end--
    yield text.slice(start, end)
    start = end
  }
}

/** Each part replies to the actual incoming message. Only a fully delivered reply can open one continuation. */
export const sendReply = (native: NativeMessage, send: Send, text: string, target: ChatMessage, onId?: (id: string) => void) =>
  Effect.gen(function*() {
    const peer = native.peerId, chat = groupId(peer) ?? userPeerId(peer)
    if (!peer || !chat || chat !== target.chatId || String(native.id) !== target.id || native.message !== target.text || !text.trim())
      return yield* Effect.fail(new Error("Invalid Telegram reply target or body."))
    if (groupId(peer) && threadOf(groupId(peer)!, native.replyTo)?.threadId !== target.threadId)
      return yield* Effect.fail(new Error("Invalid Telegram reply target or body."))
    if (userPeerId(peer) && (target.threadId !== chat || native.replyTo && (native.replyTo.className !== "MessageReplyHeader" ||
      native.replyTo.forumTopic || native.replyTo.replyToScheduled || native.replyTo.replyToPeerId && userPeerId(native.replyTo.replyToPeerId) !== chat)))
      return yield* Effect.fail(new Error("Invalid Telegram reply target or body."))
    const topic = target.threadId.startsWith("topic:") ? Number(target.threadId.slice(6)) : undefined
    // A root reply is already in its topic; topMsgId is only needed for a non-root topic reply.
    const top = topic !== undefined && topic !== native.id ? topic : undefined
    const quote = originalQuote(native)
    let id: number | undefined
    for (const part of chunks(text)) {
      const sent = yield* Effect.tryPromise({ try: () => send(peer, { message: marker + part, replyTo: native.id,
        ...(top === undefined ? {} : { topMsgId: top }), ...quote,
        formattingEntities: [], linkPreview: false }), catch: () => new Error("Telegram reply delivery failed.") })
      // UpdateShortSentMessage can omit the header. If the server does return one, it must agree with the RPC target.
      const branch = sent?.replyTo && groupId(peer) ? threadOf(groupId(peer)!, sent.replyTo) : undefined
      if (sent?.className !== "Message" || sent.out === false || (groupId(peer) ? groupId(sent.peerId) !== chat : userPeerId(sent.peerId) !== chat) || !messageId(sent.id) || sent.id === native.id ||
          sent.replyTo && (groupId(peer) ? branch?.threadId !== target.threadId || branch.replyToId !== target.id : sent.replyTo.replyToMsgId !== native.id))
        return yield* Effect.fail(new Error("Telegram did not confirm the outgoing message."))
      id = sent.id
    }
    if (id !== undefined) onId?.(String(id))
  })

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
