import { createHash } from "node:crypto"
import {
  getContentType, jidDecode, jidNormalizedUser, normalizeMessageContent, type Contact, type WAMessage
} from "@whiskeysockets/baileys"
import { envelopeIdentity } from "./identity.js"
import type { PlatformParser } from "../../../core/message.js"

export const participantTag = (chat: string, jid: string) => createHash("sha256").update(chat + "\0" + jidNormalizedUser(jid)).digest("hex")

function groupUsername(value: string | undefined) {
  const name = value?.trim().replace(/^@/u, "")
  return name && name.length <= 64 && /\p{L}/u.test(name) && /^[\p{L}\p{M}\p{N}_.-]+$/u.test(name) ? name : undefined
}

/** A Baileys contact label is public only when it is a native notify or username value. */
export function publicContactLabel(contact: { readonly notify?: string; readonly username?: string }) {
  for (const candidate of [contact.notify, contact.username]) {
    const value = candidate?.trim()
    if (value && value.length <= 64 && /\p{L}/u.test(value) && /^[\p{L}\p{M}\p{N}_. -]+$/u.test(value)) return value
  }
  return undefined
}

const protectedTypes = new Set(["ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension"])
/** Inspect native type headers without opening a protected content container. */
export function hasProtectedContent(message: NonNullable<WAMessage["message"]>) {
  return Object.keys(message).some(key => {
    if (!protectedTypes.has(key)) return false
    const field = Object.getOwnPropertyDescriptor(message, key)
    return field !== undefined && (!("value" in field) || field.value != null)
  })
}

/** Bind authenticated account and native stanza provenance; no identity is inferred from presentation metadata. */
export interface WhatsAppPublicLabels {
  readonly speakerName: (chatId: string, speakerKey: string) => string | undefined
  readonly mentionedName: (chatId: string, jid: string) => string | undefined
}

function presentMentions(text: string, mentionedJids: readonly string[] | undefined, chatId: string, ownAliases: ReadonlySet<string>, labels?: WhatsAppPublicLabels) {
  if (!mentionedJids?.length) return { text, speakerKeys: [] as string[] }
  const tokens = new Map<string, { label: string; keys: Set<string> }>()
  for (const jid of mentionedJids) {
    if (typeof jid !== "string" || ownAliases.has(jidNormalizedUser(jid))) continue
    const user = jidDecode(jid)?.user
    if (!user || !/^\d+$/u.test(user)) continue
    const key = participantTag(chatId, jid)
    const label = labels?.mentionedName(chatId, jid)?.trim().replace(/@/gu, "＠")
    // A public label must never become a leading bot name or an ASCII @handle.
    const existing = tokens.get(user)
    if (existing) existing.keys.add(key)
    else tokens.set(user, { label: label ? `＠${label}` : "👤", keys: new Set([key]) })
  }
  const matched = new Set<string>()
  const rendered = text.replace(/@([0-9]+)(?![\p{L}\p{N}_])/gu, (token, user: string) => {
    const target = tokens.get(user)
    if (!target) return token
    for (const key of target.keys) matched.add(key)
    return target.label
  })
  return { text: rendered, speakerKeys: matched.size === 1 ? [...matched] : [] }
}

export const makeWhatsAppParser = (me: Contact, historical: boolean, canonicalDirect?: string, labels?: WhatsAppPublicLabels): PlatformParser<WAMessage> => raw => {
  const { remoteJid, id, fromMe } = raw.key
  const identity = envelopeIdentity(raw, me)
  const timestamp = Number(raw.messageTimestamp) * 1000
  if (!identity || !id || !Number.isSafeInteger(timestamp) || timestamp <= 0 || raw.key.isViewOnce ||
      (identity.direct && identity.chat !== canonicalDirect)) return
  const { chat: chatId, direct, author } = identity
  const ownAliases = new Set([me.id, me.lid, me.phoneNumber].filter((jid): jid is string => !!jid).map(jidNormalizedUser))
  const outer = raw.message
  if (!outer || hasProtectedContent(outer) || outer.editedMessage) return
  const content = normalizeMessageContent(outer)
  const kind = getContentType(content)
  if (!content || !kind) return
  const payload = kind === "extendedTextMessage" ? content.extendedTextMessage :
    kind === "imageMessage" || kind === "videoMessage" || kind === "documentMessage" ? content[kind] : undefined
  if (payload?.contextInfo?.expiration || (payload && "viewOnce" in payload && payload.viewOnce)) return
  const sourceText = kind === "conversation" ? content.conversation : payload && ("text" in payload ? payload.text : "caption" in payload ? payload.caption : undefined)
  if (!sourceText?.trim()) return
  const context = payload?.contextInfo
  const presented = presentMentions(sourceText, context?.mentionedJid ?? undefined, chatId, ownAliases, labels)
  const text = presented.text
  const mentionsSelf = context?.mentionedJid?.some(jid => ownAliases.has(jidNormalizedUser(jid))) ?? false
  const selfTokens = new Set([...ownAliases].map(jid => "@" + jidDecode(jid)?.user))
  const textWithoutSelfMention = mentionsSelf ? text.replace(/\S+/g, word => selfTokens.has(word) ? "" : word).trim() : undefined
  const speakerKey = author ? participantTag(chatId, author) : null
  const username = speakerKey && raw.key.participantUsername ? groupUsername(raw.key.participantUsername) : undefined
  const speakerName = raw.pushName?.trim() || username || (speakerKey ? labels?.speakerName(chatId, speakerKey) : undefined) || null
  if (direct && context?.stanzaId && context.remoteJid != null && context.remoteJid !== remoteJid && context.remoteJid !== chatId) return
  const replyToId = context?.remoteJid == null || context.remoteJid === remoteJid || context.remoteJid === chatId ? context?.stanzaId : undefined
  return {
    chatId, threadId: chatId, id, timestamp, fromSelf: fromMe === true, historical, text,
    ...(typeof replyToId === "string" && replyToId.trim() && replyToId !== id ? { replyToId } : {}),
    speakerKey, ...(speakerKey ? { senderHash: createHash("sha256").update(speakerKey).digest("hex").slice(0, 8) } : {}), speakerName,
    ...(presented.speakerKeys.length ? { mentionedSpeakerKeys: presented.speakerKeys } : {}), speaker: speakerName || "Participant",
    isDirect: direct, mentionsSelf, textWithoutSelfMention
  }
}
