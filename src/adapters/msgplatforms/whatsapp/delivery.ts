import { Effect } from "effect"
import { generateMessageIDV2, generateWAMessageFromContent, proto, type WAMessage } from "@whiskeysockets/baileys"
import type { ChatDriver, ChatMessage, ReplyReceipt } from "../../../core/bot.js"
import { makeReplyReceipt } from "../../../core/ports/capabilities.js"
import type { WhatsAppAttribution } from "./attribution.js"
import { formatWhatsAppText } from "./format.js"
import type { HistoryStore } from "./history.js"
import type { Socket } from "./transport.js"

interface NativeRequest {
  readonly raw: WAMessage
  readonly author?: string
  readonly current: () => boolean
  readonly beginReply: () => boolean
  readonly live: { readonly socket: Socket; readonly store: Pick<HistoryStore, "reserveId">; readonly accountId: string; readonly epoch: object; readonly signal: AbortSignal }
}
interface OwnedFrame {
  readonly messageId: string
  readonly account: string
  readonly epoch: object
  readonly sourceScope: string
  readonly expires: number
  version: number
  busy: boolean
  revoked: boolean
}
const RETENTION_MS = 30 * 60_000
const MAX_COMPLETED = 128

// Native alias/quote representation can change on an authenticated edit. The receipt
// resolver proves those headers; ownership binds the immutable source and full author.
const sourceScope = (request: ChatMessage, author: string) => JSON.stringify([
  request.chatId, request.threadId, request.id, request.timestamp, request.sequence, request.replyToId ?? null,
  request.isDirect, request.fromSelf, author
])

/** Owns response receipts and the only native key an edit is ever permitted to target. */
export function makeWhatsAppReply(receipt: (request: ChatMessage) => NativeRequest, attribution: WhatsAppAttribution, clock: () => number = () => performance.now()): Pick<ChatDriver, "reply" | "editReply"> {
  const issued = new WeakMap<ReplyReceipt, OwnedFrame>()
  const completed = new Set<OwnedFrame>()
  const now = clock
  const render = (chatId: string, text: string) => `🤖 ${formatWhatsAppText(attribution.outgoing(chatId, text))}`
  const epochListeners = new WeakMap<object, AbortSignal>()
  const bindEpoch = (epoch: object, signal: AbortSignal) => {
    if (epochListeners.has(epoch)) return
    epochListeners.set(epoch, signal)
    const revokeEpoch = () => { for (const frame of completed) if (frame.epoch === epoch) retire(frame) }
    signal.addEventListener("abort", revokeEpoch, { once: true })
    if (signal.aborted) revokeEpoch()
  }
  const retire = (frame: OwnedFrame) => { completed.delete(frame); frame.revoked = true }
  const finish = (frame: OwnedFrame) => {
    if (frame.revoked || frame.expires <= now() || epochListeners.get(frame.epoch)?.aborted) { retire(frame); return }
    completed.delete(frame)
    completed.add(frame)
    while (completed.size > MAX_COMPLETED) retire(completed.values().next().value!)
  }
  const reply: ChatDriver["reply"] = (request, text, onNativeId, onReceipt) => Effect.tryPromise({
    try: async () => {
      const handle = receipt(request)
      if (!handle.current() || !handle.beginReply()) throw new Error("WhatsApp request was superseded by an edit")
      const { raw, live } = handle
      const messageId = generateMessageIDV2(live.socket.user?.id)
      if (live.store.reserveId(request.chatId, messageId, Date.now()) === undefined) throw new Error("WhatsApp reply ID reservation failed")
      let frame: OwnedFrame | undefined
      try {
        if (handle.author) {
          bindEpoch(live.epoch, live.signal)
          frame = { messageId, account: live.accountId, epoch: live.epoch, sourceScope: sourceScope(request, handle.author),
            expires: now() + RETENTION_MS, version: request.revision?.sequence ?? 0, busy: true, revoked: false }
          const token = makeReplyReceipt()
          issued.set(token, frame)
          onReceipt?.(token)
        }
        onNativeId?.(messageId)
        // A PN-primary DM is quoted through only the already verified peer's native LID.
        const quoted = request.isDirect ? { ...raw, participant: request.chatId, key: { ...raw.key, remoteJid: request.chatId, participant: request.chatId } } : raw
        await live.socket.sendMessage(request.chatId, { text: render(request.chatId, text), linkPreview: null }, { quoted, messageId })
        receipt(request)
      } finally {
        if (frame) { frame.busy = false; if (live.signal.aborted) retire(frame); else finish(frame) }
      }
    }, catch: () => new Error("WhatsApp reply unavailable")
  })
  const editReply: NonNullable<ChatDriver["editReply"]> = (request, text, token, onNativeId) => Effect.tryPromise({
    try: async () => {
      const handle = receipt(request), frame = issued.get(token)
      if (!frame || frame.revoked || frame.busy || frame.expires <= now() || !handle.current() || !request.revision ||
          frame.sourceScope !== sourceScope(request, handle.author ?? "") ||
          frame.account !== handle.live.accountId || frame.epoch !== handle.live.epoch ||
          request.revision.sequence <= frame.version) throw new Error("WhatsApp owned reply is unavailable")
      const socketEdit = handle.live.socket.editMessage
      if (!socketEdit) throw new Error("WhatsApp native edits are unavailable")
      frame.busy = true
      completed.delete(frame)
      try {
        frame.version = request.revision.sequence
        const protocolId = generateMessageIDV2(handle.live.socket.user?.id)
        if (handle.live.store.reserveId(request.chatId, protocolId, Date.now()) === undefined) throw new Error("WhatsApp edit ID reservation failed")
        const me = handle.live.socket.user
        if (!me) throw new Error("WhatsApp edit identity is unavailable")
        const quoted = request.isDirect ? { ...handle.raw, participant: request.chatId, key: { ...handle.raw.key, remoteJid: request.chatId, participant: request.chatId } } : handle.raw
        const generated = generateWAMessageFromContent(request.chatId, { extendedTextMessage: { text: render(request.chatId, text) } },
          { userJid: me.id, messageId: protocolId, quoted })
        const protocol = proto.Message.create({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
          key: { remoteJid: request.chatId, fromMe: true, id: frame.messageId }, editedMessage: generated.message, timestampMs: Date.now() } })
        onNativeId?.(frame.messageId)
        await socketEdit(request.chatId, protocol, { messageId: protocolId })
        receipt(request)
      } finally {
        frame.busy = false
        if (handle.live.signal.aborted || frame.revoked) retire(frame)
        else finish(frame)
      }
    }, catch: () => new Error("WhatsApp reply edit unavailable")
  })
  return { reply, editReply }
}
