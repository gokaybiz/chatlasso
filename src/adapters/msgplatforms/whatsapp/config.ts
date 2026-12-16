import { allConversations, type ChatSelection } from "../../../core/ports/chat-selection.js"
import type { RoutingTrace } from "../../../core/ports/routing-trace.js"
import { isJidBot, isJidGroup, jidNormalizedUser, OFFICIAL_BIZ_JID } from "@whiskeysockets/baileys"

export interface WhatsAppOptions {
  readonly stateDir?: string
  /** Optional public handle. Validated if supplied; not part of the outgoing reply prefix. */
  readonly botName?: string
  /** Optional alternative to a QR; international digits without '+' or separators. */
  readonly pairingPhone?: string
  readonly routingTrace?: RoutingTrace
}

export const directJid = (id: string) => typeof id === "string" && /^[1-9]\d*(?::\d+)?@(s\.whatsapp\.net|lid)$/u.test(id)
export const lidJid = (id: string) => typeof id === "string" && /^[1-9]\d*@lid$/u.test(id)
export const groupJid = (id: string) => typeof id === "string" && isJidGroup(id) === true && /^[^@*\p{C}\s]+@g\.us$/u.test(id)

/** Service endpoints are not correspondents. Numeric user LIDs are never compared to phone IDs. */
export function isServiceJid(jid: string | null | undefined) {
  if (!jid) return false
  const normalized = jidNormalizedUser(jid)
  if (normalized.endsWith("@s.whatsapp.net"))
    return normalized === jidNormalizedUser(OFFICIAL_BIZ_JID) || isJidBot(normalized.replace("@s.whatsapp.net", "@c.us")) === true
  return /@(bot|broadcast|newsletter|hosted|hosted\.lid)$/u.test(jid)
}

export function pairingPhone(value: string | undefined) {
  if (value !== undefined && !/^[1-9]\d{6,14}$/.test(value)) throw new Error("Pairing requires setup and an international phone number (digits only)")
  return value
}

/** Snapshot grants; mutable caller objects and phone numbers are never durable authority. */
export function whatsAppGrants(selection?: ChatSelection) {
  const groups = new Set<string>(), directs = new Set<string>()
  if (!selection) return { groups, directs, all: false }
  const { account, chats } = selection
  if (typeof account !== "string" || !/^whatsapp:[a-f0-9]{64}$/u.test(account) || !Array.isArray(chats))
    throw new Error("WhatsApp selection must include a verified account and conversation list.")
  const all = allConversations(chats)
  if (!all) for (const grant of chats) {
    if (!grant || (grant.kind !== "group" && grant.kind !== "direct") || typeof grant.id !== "string" ||
        !(grant.kind === "group" ? groupJid(grant.id) : lidJid(grant.id))) throw new Error("WhatsApp selection contains an invalid conversation kind or address.")
    if (groups.has(grant.id) || directs.has(grant.id) || grant.authors !== undefined) throw new Error("WhatsApp selections must be distinct conversations without author grants.")
    const peers = grant.kind === "group" ? groups : directs
    peers.add(grant.id)
  }
  return { account, groups, directs, all }
}
