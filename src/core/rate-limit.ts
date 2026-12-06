import { Schema } from "effect"
import type { ChatDriver, ChatMessage } from "./bot.js"
import { uiLanguage } from "./language.js"

export const RATE_WINDOW_MS = 5 * 60_000
export const MAX_RATE_LIMIT = 10_000
const settings = Schema.Struct({ userRequests: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_RATE_LIMIT }))) })
export type RateLimitOptions = typeof settings.Type
const decode = Schema.decodeUnknownSync(settings, { onExcessProperty: "error" })

/** A trusted platform/account + author across rooms. Missing authentication does not buy a new identity. */
export function quotaSubject(driver: ChatDriver, message: ChatMessage): string {
  try {
    const id = driver.memoryIdentity?.(message)
    if (id && [id.namespace, id.author].every(s => typeof s === "string" && s.length <= 512 && s.trim() && !s.includes("\0"))) {
      return JSON.stringify([id.namespace, id.author])
    }
  } catch { /* Treat unavailable receipts like other unverified senders. */ }
  return "unverified"
}

interface Bucket { readonly accepted: number[]; notified: boolean }
export type Admission = { readonly kind: "allowed" } | { readonly kind: "limited"; readonly retryAt: number } | { readonly kind: "quiet" }

/** Synchronous receipt-time admission. The map is ordered by last *accepted* turn, not last attempt. */
export class ListenerRateLimit {
  private readonly senders = new Map<string, Bucket>()
  private readonly limit: number
  constructor(options: RateLimitOptions | undefined, private readonly now: () => number) {
    this.limit = decode(options === undefined ? {} : options).userRequests ?? 20
  }

  prune(now = this.now()): void {
    for (const [subject, bucket] of this.senders) {
      if (bucket.accepted.at(-1)! + RATE_WINDOW_MS > now) break
      this.senders.delete(subject)
    }
  }

  admit(subject: string): Admission {
    const now = this.now()
    this.prune(now)
    const bucket = this.senders.get(subject) ?? { accepted: [], notified: false }
    let expired = 0
    while (expired < bucket.accepted.length && bucket.accepted[expired]! + RATE_WINDOW_MS <= now) expired++
    if (expired) bucket.accepted.splice(0, expired)
    if (bucket.accepted.length >= this.limit) {
      if (bucket.notified) return { kind: "quiet" }
      bucket.notified = true
      return { kind: "limited", retryAt: bucket.accepted[0]! + RATE_WINDOW_MS }
    }
    bucket.accepted.push(now)
    bucket.notified = false
    this.senders.delete(subject)
    this.senders.set(subject, bucket)
    return { kind: "allowed" }
  }

  retrySeconds(at: number) { return Math.max(0, Math.ceil((at - this.now()) / 1000)) }
}

export function quotaNotice(language: string, seconds: number): string {
  switch (uiLanguage(language)) {
    case "tr": return seconds ? `Biraz hızlı gittik. ${seconds} saniye sonra yeniden deneyebilirsin.` : "Şimdi yeniden deneyebilirsin."
    case "es": return seconds ? `Has alcanzado tu límite temporal. Vuelve a intentarlo en ${seconds} s.` : "Ya puedes intentarlo de nuevo."
    case "sv": return seconds ? `Du har nått din tillfälliga gräns. Försök igen om ${seconds} s.` : "Du kan försöka igen nu."
    default: return seconds ? `You've reached your message limit. Try again in ${seconds} s.` : "You can try again now."
  }
}
