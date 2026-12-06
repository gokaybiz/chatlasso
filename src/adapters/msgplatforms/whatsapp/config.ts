import { isJidGroup } from "@whiskeysockets/baileys"

export interface WhatsAppOptions {
  readonly stateDir?: string
  /** Optional public handle. Validated if supplied; not part of the outgoing reply prefix. */
  readonly botName?: string
  /** Exact WhatsApp group IDs. */
  readonly allowedChats?: readonly string[]
  /** Optional alternative to a QR; international digits without '+' or separators. */
  readonly pairingPhone?: string
}

export const directJid = (id: string) => typeof id === "string" && /^[1-9]\d*@(s\.whatsapp\.net|lid)$/u.test(id)
export const groupJid = (id: string) => typeof id === "string" && isJidGroup(id) === true && /^[^@*\p{C}\s]+@g\.us$/u.test(id)

export function pairingPhone(value: string | undefined) {
  if (value !== undefined && !/^[1-9]\d{6,14}$/.test(value)) throw new Error("Pairing requires setup and an international phone number (digits only)")
  return value
}

export function requireAllowedGroups(options: WhatsAppOptions, allowed: ReadonlySet<string>, direct: ReadonlySet<string> = new Set()) {
  // Reject stale untyped callers rather than treating a wildcard request as consent.
  if ("allowAllChats" in options && options.allowAllChats) {
    throw new Error("Wildcard access is not supported. Configure exact group IDs in WHATSAPP_ALLOWED_CHATS.")
  }
  if ([...allowed].some(id => !groupJid(id)) || [...direct].some(id => !directJid(id)) || (!allowed.size && !direct.size)) {
    throw new Error("WHATSAPP_ALLOWED_CHATS must contain explicit group IDs (@g.us), or select direct human JIDs (@s.whatsapp.net or @lid).")
  }
}
