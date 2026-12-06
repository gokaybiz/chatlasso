import { Effect } from "effect"
import { generateMessageIDV2, type WAMessage } from "@whiskeysockets/baileys"
import type { ChatDriver, ChatMessage } from "../../../core/bot.js"
import type { WhatsAppAttribution } from "./attribution.js"
import type { HistoryStore } from "./history.js"
import type { Socket } from "./transport.js"

interface ReplyReceipt {
  readonly raw: WAMessage
  readonly live: { readonly socket: Socket; readonly store: HistoryStore }
}

export function makeWhatsAppReply(receipt: (request: ChatMessage) => ReplyReceipt, attribution: WhatsAppAttribution): ChatDriver["reply"] {
  return (request, text, onNativeId) => Effect.tryPromise({
    try: async () => {
      const { raw, live } = receipt(request)
      const messageId = generateMessageIDV2(live.socket.user?.id)
      // Reserve before send: an echo can beat its acknowledgement, or the acknowledgement can be lost.
      if (live.store.reserveId(request.chatId, messageId, Date.now()) === undefined) throw new Error("WhatsApp reply ID reservation failed")
      onNativeId?.(messageId)
      await live.socket.sendMessage(request.chatId, { text: `🤖 ${attribution.outgoing(request.chatId, text)}`, linkPreview: null }, { quoted: raw, messageId })
    }, catch: () => new Error("WhatsApp reply unavailable")
  })
}
