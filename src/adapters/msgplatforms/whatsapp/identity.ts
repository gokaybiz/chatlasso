import { jidNormalizedUser, type Contact, type WAMessage, type WAMessageKey } from "@whiskeysockets/baileys"
import { directJid, groupJid, isServiceJid } from "./config.js"

/** Baileys' normalizer alone accepts malformed device suffixes. Validate the wire form first. */
export function stableLid(value: string | null | undefined): string | undefined {
  return typeof value === "string" && /^[1-9]\d*(?::\d+)?@lid$/u.test(value) ? jidNormalizedUser(value) : undefined
}

interface NativeUsers { lid?: string; pn?: string }
/** Each addressing mode may name at most one user. A supplied malformed value invalidates the envelope. */
export function nativeUsers(...values: readonly unknown[]): NativeUsers | undefined {
  const users: NativeUsers = {}
  for (const value of values) {
    if (value == null) continue
    if (typeof value !== "string" || !directJid(value) || isServiceJid(value)) return
    const jid = jidNormalizedUser(value), kind = jid.endsWith("@lid") ? "lid" : "pn"
    if (users[kind] && users[kind] !== jid) return
    users[kind] = jid
  }
  return users
}

export function nativePhoneJid(value: unknown): string | undefined {
  if (typeof value !== "string") return
  if (!value.includes("@")) return /^[1-9]\d{6,14}$/u.test(value) ? `${value}@s.whatsapp.net` : undefined
  if (!directJid(value) || isServiceJid(value)) return
  const normalized = jidNormalizedUser(value)
  return normalized.endsWith("@s.whatsapp.net") ? normalized : undefined
}

export function isOwnPhone(contact: Pick<Contact, "id" | "phoneNumber"> | undefined, ...claims: readonly unknown[]) {
  const own = new Set<string>()
  for (const value of [contact?.id, contact?.phoneNumber]) {
    const normalized = nativePhoneJid(value)
    if (normalized) own.add(normalized)
  }
  return claims.some(value => {
    const normalized = nativePhoneJid(value)
    return normalized !== undefined && own.has(normalized)
  })
}

export function verifiedContactLid(contact?: Pick<Contact, "id" | "lid"> | null) {
  if (!contact || (contact.lid != null && !stableLid(contact.lid))) return
  return nativeUsers(contact.id, contact.lid)?.lid
}

export function directPeer(key: WAMessageKey) {
  if (!key.remoteJid || !directJid(key.remoteJid)) return
  return nativeUsers(key.remoteJid,key.remoteJidAlt)?.lid
}

/** Resolve only native headers. Admission and every use of a receipt share the same identity check. */
export function envelopeIdentity(raw: WAMessage, me: Contact) {
  const { key } = raw, remote = key.remoteJid, own = verifiedContactLid(me)
  if (!own || !remote || typeof key.fromMe !== "boolean") return
  const sender = nativeUsers(key.participant, raw.participant, key.participantAlt)
  if (!sender) return
  const ownPhone = (pn: string) => isOwnPhone(me, pn)
  if (groupJid(remote)) {
    if ((key.fromMe && sender.pn && !ownPhone(sender.pn)) || (key.remoteJidAlt != null && key.remoteJidAlt !== remote) ||
        (sender.lid && (key.fromMe ? sender.lid !== own : sender.lid === own))) return
    return { chat:remote, direct:false, author:key.fromMe ? own : sender.lid }
  }
  if (!directJid(remote) || key.fromMe) return
  const peer = nativeUsers(remote, key.remoteJidAlt)
  if (!peer?.lid || peer.lid === own || (sender.lid && sender.lid !== peer.lid) || (sender.pn && sender.pn !== peer.pn)) return
  if (peer.pn && ownPhone(peer.pn)) return
  return { chat:peer.lid, direct:true, author:peer.lid }
}
