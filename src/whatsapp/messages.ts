import { createHash } from "node:crypto"
import {
  getContentType, isHostedLidUser, isHostedPnUser, isJidGroup, isLidUser, isPnUser,
  jidDecode, jidNormalizedUser, normalizeMessageContent, type Contact, type WAMessage
} from "@whiskeysockets/baileys"
import type { ChatMessage } from "../core.js"

export const directChat = (id: string) => Boolean(isPnUser(id) || isLidUser(id) || isHostedPnUser(id) || isHostedLidUser(id))
export const supportedChat = (id: string) => directChat(id) || isJidGroup(id)

export function messageFrom(raw: WAMessage, me: Contact, historical: boolean): ChatMessage | undefined {
  const { remoteJid: chatId, id, fromMe } = raw.key
  const timestamp = Number(raw.messageTimestamp) * 1000
  if (!id || !chatId || fromMe || !supportedChat(chatId) || !Number.isSafeInteger(timestamp) || timestamp <= 0) return
  const outer = raw.message
  if (!outer || outer.ephemeralMessage || outer.viewOnceMessage || outer.viewOnceMessageV2 || outer.viewOnceMessageV2Extension || outer.editedMessage) return
  const content = normalizeMessageContent(outer)
  const kind = getContentType(content)
  if (!content || !kind) return
  const payload = kind === "extendedTextMessage" ? content.extendedTextMessage :
    kind === "imageMessage" || kind === "videoMessage" || kind === "documentMessage" ? content[kind] : undefined
  const text = kind === "conversation" ? content.conversation : payload && ("text" in payload ? payload.text : "caption" in payload ? payload.caption : undefined)
  if (!text?.trim() || payload?.contextInfo?.expiration || (payload && "viewOnce" in payload && payload.viewOnce)) return
  const aliases = new Set([me.id, me.lid, me.phoneNumber].filter((jid): jid is string => !!jid).map(jidNormalizedUser))
  const mentionsSelf = payload?.contextInfo?.mentionedJid?.some(jid => aliases.has(jidNormalizedUser(jid))) ?? false
  const selfTokens = new Set([...aliases].map(jid => "@" + jidDecode(jid)?.user))
  const sender = raw.key.participant ?? raw.participant ?? chatId
  const tag = createHash("sha256").update(chatId + "\0" + jidNormalizedUser(sender)).digest("hex").slice(0, 8)
  return {
    chatId, threadId: chatId, id, timestamp, fromSelf: false, historical, text,
    speaker: (raw.pushName?.trim() || "Participant") + " [" + tag + "]",
    isDirect: directChat(chatId), mentionsSelf,
    commandText: mentionsSelf ? text.split(/\s+/).filter(word => !selfTokens.has(word)).join(" ").trim() : undefined
  }
}
