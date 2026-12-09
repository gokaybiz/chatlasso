import { createHmac } from "node:crypto"
import type { UnifiedData } from "../../../core/message.js"
import { humanId, isTelegramId, type Authors, type Grants, type GroupId } from "./config.js"
import type { NativeMessage, Peer, RawUpdate, ReplyHeader } from "./native.js"

export function longId(value: unknown): string | undefined {
  if (value == null || typeof value === "number" && !Number.isSafeInteger(value)) return
  const id = String(value)
  return isTelegramId(id) ? id : undefined
}
export const messageId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0x7fff_ffff

export function groupId(peer?: Peer): GroupId | undefined {
  if (peer?.className === "PeerChat") { const id = longId(peer.chatId); if (id) return `chat:${id}` }
  if (peer?.className === "PeerChannel") { const id = longId(peer.channelId); if (id) return `supergroup:${id}` }
}
export function userPeerId(peer?: Peer): string | undefined {
  if (peer?.className === "PeerUser") { const id = longId(peer.userId); if (id) return `user:${id}` }
}
export const authorId = (m?: NativeMessage) => m?.fromId?.className === "PeerUser" ? longId(m.fromId.userId) : undefined

/** A foreign quote preview or a scheduled reply is not a local parent ID or a topic root. */
export function threadOf(chat: GroupId, header?: ReplyHeader) {
  if (header?.className !== "MessageReplyHeader") return { threadId: chat }
  const local = !header.replyToScheduled && (!header.replyToPeerId || groupId(header.replyToPeerId) === chat)
  const parent = local && messageId(header.replyToMsgId) ? header.replyToMsgId : undefined
  if (!header.forumTopic) return { threadId: chat, replyToId: parent?.toString() }
  // With no top ID, this is a reply directly to the topic root. General is topic 1.
  const top = header.replyToTopId ?? parent
  if (!local || !chat.startsWith("supergroup:") || !messageId(top)) return
  return { threadId: top === 1 ? chat : `topic:${top}`, replyToId: parent?.toString() }
}

/** Private conversations have no topic. A preview or a parent in another dialog is not a local reply. */
export function directThreadOf(chat: string, id: number, header?: ReplyHeader) {
  if (!header) return { threadId: chat }
  if (header.className !== "MessageReplyHeader" || header.replyToScheduled || header.forumTopic || header.replyToTopId != null ||
      (header.replyToPeerId && userPeerId(header.replyToPeerId) !== chat) || !messageId(header.replyToMsgId) || header.replyToMsgId === id) return
  return { threadId: chat, replyToId: String(header.replyToMsgId) }
}

/** A DM may omit fromId: in an incoming admitted DM the native other endpoint is the author. */
export const peerAuthor = (m: NativeMessage) => authorId(m) ?? (!m.fromId ? userPeerId(m.peerId)?.slice(5) : undefined)
export const speakerKey = (secret: Uint8Array, account: string, chat: string, author: string) =>
  createHmac("sha256", secret).update(JSON.stringify([account, chat, author])).digest("hex")

/** Authenticate routing and human identity without opening message text. Content privacy is classified separately. */
export function telegramHeader(update: RawUpdate, account: string, grants: Grants, secret: Uint8Array, directChats: Authors = new Set(), allowEdited = false): Omit<UnifiedData, "text"> | undefined {
  const original = update.className === "UpdateNewMessage" || update.className === "UpdateNewChannelMessage"
  const edited = update.className === "UpdateEditMessage" || update.className === "UpdateEditChannelMessage"
  if ((!original && !(allowEdited && edited)) || update.missed !== false) return
  const m = update.message
  if (m?.className !== "Message" || m.out || m.post || m.fwdFrom || m.viaBotId || (!allowEdited && m.editDate) || m.fromScheduled ||
      !messageId(m.id) || !Number.isSafeInteger(m.date) || m.date < 0 || !Number.isSafeInteger(m.date * 1000)) return
  const chat = groupId(m.peerId), author = authorId(m)
  if (!chat) {
    const peer = m.peerId?.className === "PeerUser" ? longId(m.peerId.userId) : undefined
    if (!peer || !humanId(peer) || (directChats !== "*" && !directChats.has(`user:${peer}`)) || peer === account) return
    const from = m.fromId?.className === "PeerUser" ? longId(m.fromId.userId) : undefined
    if (m.fromId && from !== peer) return
    if (directChats === "*" && !m.chat && !m.sender) return // no exact human grant to rely on
    if (m.chat && (m.chat.className !== "User" || longId(m.chat.id) !== peer || m.chat.bot || m.chat.deleted || m.chat.self || m.chat.support)) return
    if (m.sender && (m.sender.className !== "User" || longId(m.sender.id) !== peer || m.sender.bot || m.sender.deleted || m.sender.self || m.sender.support)) return
    const thread = directThreadOf(`user:${peer}`, m.id, m.replyTo)
    if (!thread) return
    const name = [m.sender?.firstName ?? m.chat?.firstName, m.sender?.lastName ?? m.chat?.lastName].filter(s => typeof s === "string").join(" ").replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 100)
    const key = speakerKey(secret, account, `user:${peer}`, peer)
    return { chatId: `user:${peer}`, ...thread, id: String(m.id), sequence: m.id, timestamp: m.date * 1000,
      speakerName: name || null, speaker: name || "👤", speakerKey: key, senderHash: key.slice(0, 8),
      historical: false, fromSelf: false, isDirect: true, mentionsSelf: false }
  }
  if (!author || !humanId(author) || author === account || (grants !== "*" && !grants.get(chat)?.has(author)) || m.chat?.left || m.chat?.deactivated || m.chat?.migratedTo) return
  if (grants === "*" && (!m.chat || !m.sender)) return
  if (m.chat && m.peerId?.className === "PeerChat" && (m.chat.className !== "Chat" || longId(m.chat.id) !== longId(m.peerId.chatId))) return
  if (m.peerId?.className === "PeerChannel" && (m.chat?.className !== "Channel" || m.chat.megagroup !== true || m.chat.broadcast ||
      longId(m.chat.id) !== longId(m.peerId.channelId))) return
  const thread = threadOf(chat, m.replyTo)
  if (!thread) return
  const user = m.sender?.className === "User" && longId(m.sender.id) === author ? m.sender : undefined
  if (m.sender && (!user || user.bot || user.deleted || user.self || user.support)) return
  const name = [user?.firstName, user?.lastName].filter(s => typeof s === "string").join(" ").replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 100)
  const key = speakerKey(secret, account, chat, author)
  return { chatId: chat, ...thread, id: String(m.id), sequence: m.id, timestamp: m.date * 1000, speakerName: name || null,
    speaker: name || "👤", speakerKey: key, senderHash: key.slice(0, 8),
    historical: false, fromSelf: false, isDirect: false, mentionsSelf: false }
}

export function parseTelegram(update: RawUpdate, account: string, grants: Grants, secret: Uint8Array, directChats: Authors = new Set(), allowEdited = false): UnifiedData | undefined {
  const header = telegramHeader(update, account, grants, secret, directChats, allowEdited)
  if (!header) return
  const native = update.message!
  if (native.noforwards || native.chat?.noforwards || native.ttlPeriod) return
  const text = native.message
  if (typeof text !== "string" || !text.trim()) return
  return { ...header, text }
}
