import { createHash } from "node:crypto"
import {
  getContentType, isJidGroup, jidDecode, jidNormalizedUser, normalizeMessageContent, type Contact, type WAMessage
} from "@whiskeysockets/baileys"
import { directJid } from "./config.js"
import type { PlatformParser } from "../../../core/message.js"

// Keep the established per-group tag for known senders, including existing SQLite rows.
export const participantTag = (chat: string, jid: string) => tag(chat, jidNormalizedUser(jid))
export const unlinkedTag = (chat: string, id: string) => tag(chat, "anonymous\0" + id)
const tag = (chat: string, key: string) => createHash("sha256").update(chat + "\0" + key).digest("hex").slice(0, 8)

// Baileys annotates a live group message key with participant_username independently of pushName.
// A phone/JID, a quoted sender, and the linked account’s contact nickname are not public usernames.
function groupUsername(value: string | undefined) {
  const name = value?.trim().replace(/^@/u, "")
  return name && name.length <= 64 && /\p{L}/u.test(name) && /^[\p{L}\p{M}\p{N}_.-]+$/u.test(name) ? name : undefined
}

/** Bind trusted account and upsert provenance once for this batch; the parser itself performs no I/O. */
export const makeWhatsAppParser = (me: Contact, historical: boolean): PlatformParser<WAMessage> => raw => {
  const { remoteJid: chatId, id, fromMe } = raw.key
  if (typeof fromMe !== "boolean") return
  const isSelf = fromMe
  const direct = typeof chatId === "string" && directJid(chatId)
  const timestamp = Number(raw.messageTimestamp) * 1000
  if (!id || !chatId || (!isJidGroup(chatId) && !direct) || !Number.isSafeInteger(timestamp) || timestamp <= 0) return
  const aliases = new Set([me.id, me.lid, me.phoneNumber].filter((jid): jid is string => !!jid).map(jidNormalizedUser))
  if (direct && (fromMe !== false || aliases.has(chatId) || aliases.has(jidNormalizedUser(raw.key.remoteJidAlt)) ||
      [raw.key.participant, raw.participant].some(p => p != null && jidNormalizedUser(p) !== chatId))) return
  const outer = raw.message
  if (!outer || outer.ephemeralMessage || outer.viewOnceMessage || outer.viewOnceMessageV2 || outer.viewOnceMessageV2Extension || outer.editedMessage) return
  const content = normalizeMessageContent(outer)
  const kind = getContentType(content)
  if (!content || !kind) return
  const payload = kind === "extendedTextMessage" ? content.extendedTextMessage :
    kind === "imageMessage" || kind === "videoMessage" || kind === "documentMessage" ? content[kind] : undefined
  const text = kind === "conversation" ? content.conversation : payload && ("text" in payload ? payload.text : "caption" in payload ? payload.caption : undefined)
  if (!text?.trim() || payload?.contextInfo?.expiration || (payload && "viewOnce" in payload && payload.viewOnce)) return
  const mentionsSelf = payload?.contextInfo?.mentionedJid?.some(jid => aliases.has(jidNormalizedUser(jid))) ?? false
  const selfTokens = new Set([...aliases].map(jid => "@" + jidDecode(jid)?.user))
  const textWithoutSelfMention = mentionsSelf ? text.replace(/\S+/g, word => selfTokens.has(word) ? "" : word).trim() : undefined
  const participant = isSelf ? me.id : raw.key.participant ?? raw.participant ?? (direct ? chatId : undefined)
  // In a direct conversation the authenticated remote JID is the peer identity; group sender IDs require native participant metadata.
  const speakerKey = direct && !isSelf ? participantTag(chatId, chatId) : participant && jidDecode(participant)?.user && !isJidGroup(participant) ? participantTag(chatId, participant) : null
  const senderTag = speakerKey ?? unlinkedTag(chatId, id)
  const username = speakerKey && raw.key.participant && (!isSelf || aliases.has(jidNormalizedUser(raw.key.participant)))
    ? groupUsername(raw.key.participantUsername) : undefined
  const speakerName = raw.pushName?.trim() || username || null
  const context = payload?.contextInfo
  // Baileys decodes an absent remoteJid as null. Never import an embedded quotation or a foreign-chat link.
  const replyToId = context?.remoteJid == null || context.remoteJid === chatId ? context?.stanzaId : undefined
  return {
    chatId, threadId: chatId, id, timestamp, fromSelf: isSelf, historical, text,
    ...(typeof replyToId === "string" && replyToId.trim() && replyToId !== id ? { replyToId } : {}),
    speakerKey, ...(speakerKey ? { senderHash: speakerKey } : {}), speakerName,
    speaker: (speakerName || "Participant") + " [" + senderTag + "]",
    isDirect: direct, mentionsSelf, textWithoutSelfMention
  }
}
