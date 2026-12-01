import { createHash } from "node:crypto"
import {
  getContentType, isJidGroup, jidDecode, jidNormalizedUser, normalizeMessageContent, type Contact, type WAMessage
} from "@whiskeysockets/baileys"
import type { ChatMessage } from "../core.js"

export function messageFrom(raw: WAMessage, me: Contact, historical: boolean): ChatMessage | undefined {
  const { remoteJid: chatId, id, fromMe } = raw.key
  const isSelf = fromMe === true
  const timestamp = Number(raw.messageTimestamp) * 1000
  if (!id || !chatId || !isJidGroup(chatId) || !Number.isSafeInteger(timestamp) || timestamp <= 0) return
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
  const commandText = mentionsSelf ? text.replace(/\S+/g, word => selfTokens.has(word) ? "" : word).trim() : undefined
  if (isSelf && !(commandText ?? text).trimStart().startsWith("/")) return
  const sender = isSelf ? me.id : raw.key.participant ?? raw.participant ?? chatId
  const tag = createHash("sha256").update(chatId + "\0" + jidNormalizedUser(sender)).digest("hex").slice(0, 8)
  return {
    chatId, threadId: chatId, id, timestamp, fromSelf: isSelf, historical, text,
    speaker: (raw.pushName?.trim() || "Participant") + " [" + tag + "]",
    isDirect: false, mentionsSelf, commandText
  }
}
