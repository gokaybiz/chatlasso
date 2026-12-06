import { isJidGroup } from "@whiskeysockets/baileys"

export interface WhatsAppOptions {
  readonly stateDir?: string
  /** Optional public handle. Validated if supplied; not part of the outgoing reply prefix. */
  readonly botName?: string
  /** Exact WhatsApp group IDs. Direct chats are not supported. */
  readonly allowedChats?: readonly string[]
  /** Optional alternative to a QR; international digits without '+' or separators. */
  readonly pairingPhone?: string
}

export function pairingPhone(value: string | undefined) {
  if (value !== undefined && !/^[1-9]\d{6,14}$/.test(value)) throw new Error("Pairing requires setup and an international phone number (digits only)")
  return value
}

export function requireAllowedGroups(options: WhatsAppOptions, allowed: ReadonlySet<string>) {
  // Reject stale untyped callers rather than treating a wildcard request as consent.
  if ("allowAllChats" in options && options.allowAllChats) {
    throw new Error("Wildcard access is not supported. Configure exact group IDs in WHATSAPP_ALLOWED_CHATS.")
  }
  if (!allowed.size || [...allowed].some(id => !isJidGroup(id))) {
    throw new Error("WHATSAPP_ALLOWED_CHATS must contain only explicit WhatsApp group IDs (@g.us).")
  }
}
