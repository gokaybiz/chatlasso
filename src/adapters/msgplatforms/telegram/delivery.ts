import { Effect } from "effect"
import type { ChatMessage } from "../../../core/message.js"
import { groupId, messageId, threadOf } from "./messages.js"
import type { NativeMessage, Send } from "./native.js"

/** Telegram won't split long sends. Preserve every UTF-16 unit without dividing a surrogate pair. */
function* chunks(text: string) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 4096, text.length)
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(text[end]!)) end--
    yield text.slice(start, end)
    start = end
  }
}

/** Each part replies to the actual incoming message. Only a fully delivered reply can open one continuation. */
export const sendReply = (native: NativeMessage, send: Send, text: string, target: ChatMessage, onId?: (id: string) => void) =>
  Effect.gen(function*() {
    const peer = native.peerId, chat = groupId(peer)
    if (!peer || !chat || chat !== target.chatId || String(native.id) !== target.id || !text.trim())
      return yield* Effect.fail(new Error("Invalid Telegram reply target or body."))
    const top = target.threadId.startsWith("topic:") ? Number(target.threadId.slice(6)) : undefined
    let id: number | undefined
    for (const message of chunks(text)) {
      const sent = yield* Effect.tryPromise({ try: () => send(peer, { message, replyTo: native.id, ...(top === undefined ? {} : { topMsgId: top }),
        formattingEntities: [], linkPreview: false }), catch: () => new Error("Telegram reply delivery failed.") })
      // UpdateShortSentMessage can omit the header. If the server does return one, it must agree with the RPC target.
      const branch = sent?.replyTo && threadOf(chat, sent.replyTo)
      if (sent?.className !== "Message" || sent.out === false || groupId(sent.peerId) !== chat || !messageId(sent.id) || sent.id === native.id ||
          sent.replyTo && (branch?.threadId !== target.threadId || branch.replyToId !== target.id))
        return yield* Effect.fail(new Error("Telegram did not confirm the outgoing message."))
      id = sent.id
    }
    if (id !== undefined) onId?.(String(id))
  })
