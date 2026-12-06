import { Deferred, Effect, Schema } from "effect"
import type { ChatDriver, ChatMessage, SummaryProvider } from "./bot.js"
import { uiLanguage } from "./language.js"

export const RATE_WINDOW_MS = 10 * 60_000
export const MAX_RATE_LIMIT = 10_000
const setting = Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_RATE_LIMIT })))
const settings = Schema.Struct({ userRequests: setting, userCalls: setting, totalCalls: setting })
export type RateLimitOptions = typeof settings.Type
const decode = Schema.decodeUnknownSync(settings, { onExcessProperty: "error" })
const defaults = { userRequests: 10, userCalls: 40, totalCalls: 120 } as const

/** Opaque platform/account + authenticated author across rooms. Missing authentication shares one bucket. */
export function quotaSubject(driver: ChatDriver, message: ChatMessage): string {
  try {
    const id = driver.memoryIdentity?.(message)
    if (id && [id.namespace, id.author].every(s => typeof s === "string" && s.length <= 512 && s.trim() && !s.includes("\0"))) {
      return JSON.stringify([id.namespace, id.author])
    }
  } catch { /* An unavailable receipt must not grant fresh quota. */ }
  return "unverified"
}

interface Charge { readonly subject: string; readonly at: number; userNotified?: true; groupNotified?: true }
interface Block { readonly oldest: Charge; readonly notice: "userNotified" | "groupNotified" }
function later(a: Block | undefined, b: Block | undefined) {
  if (!a || !b) return a ?? b
  return a.oldest.at >= b.oldest.at ? a : b
}

/** An exact rolling window bounded by the aggregate allowance. Never retain a rejected identity. */
class RollingAllowance {
  private readonly spent: Charge[] = []
  private readonly perSubject = new Map<string, number>()
  constructor(private readonly userLimit: number, private readonly totalLimit: number) {}

  blocked(subject: string, now: number): Block | undefined {
    let expired = 0
    while (expired < this.spent.length && this.spent[expired]!.at + RATE_WINDOW_MS <= now) {
      const key = this.spent[expired++]!.subject, left = this.perSubject.get(key)! - 1
      if (left) this.perSubject.set(key, left)
      else this.perSubject.delete(key)
    }
    if (expired) this.spent.splice(0, expired)
    const global = this.spent.length >= this.totalLimit ? { oldest: this.spent[0]!, notice: "groupNotified" as const } : undefined
    const user = (this.perSubject.get(subject) ?? 0) >= this.userLimit
      ? { oldest: this.spent.find(e => e.subject === subject)!, notice: "userNotified" as const } : undefined
    return later(global, user)
  }

  charge(subject: string, now: number) {
    this.spent.push({ subject, at: now })
    this.perSubject.set(subject, (this.perSubject.get(subject) ?? 0) + 1)
  }
}

export type Admission = { readonly kind: "allowed"; readonly subject: string } | { readonly kind: "limited"; readonly retryAt: number }

/** Preserve missing capabilities and method receivers, including class-based plugins. Charge before invoking even eager hooks. */
function meteredProvider(provider: SummaryProvider, permit: Effect.Effect<void>): SummaryProvider {
  const meter = <Args extends unknown[], A>(fn: (...args: Args) => Effect.Effect<A, Error>) =>
    (...args: Args) => Effect.andThen(permit, () => fn(...args))
  const optional = <Args extends unknown[], A>(fn?: (...args: Args) => Effect.Effect<A, Error>) => fn && meter(fn.bind(provider))
  const w = provider.windowReasoner
  // Exhaustive: a future provider capability needs an explicit metering decision.
  return {
    summarize: meter(provider.summarize.bind(provider)), merge: optional(provider.merge),
    describeTopics: optional(provider.describeTopics), selectEvidence: optional(provider.selectEvidence),
    planFollowUp: optional(provider.planFollowUp), verifyFollowUp: optional(provider.verifyFollowUp),
    answer: optional(provider.answer), answerExamples: optional(provider.answerExamples),
    verifyAnswer: optional(provider.verifyAnswer), reviewAnswer: optional(provider.reviewAnswer),
    answerGeneral: optional(provider.answerGeneral), planIntent: optional(provider.planIntent), pickMemories: optional(provider.pickMemories),
    windowReasoner: w && { plan: meter(w.plan.bind(w)), write: meter(w.write.bind(w)), check: meter(w.check.bind(w)) }
  } satisfies { [K in keyof Required<SummaryProvider>]: SummaryProvider[K] }
}

export class ListenerRateLimit {
  private readonly requests: RollingAllowance
  private readonly calls: RollingAllowance
  constructor(options: RateLimitOptions | undefined, private readonly now: () => number) {
    const limits = { ...defaults, ...decode(options === undefined ? {} : options) }
    this.requests = new RollingAllowance(limits.userRequests, limits.totalCalls)
    this.calls = new RollingAllowance(limits.userCalls, limits.totalCalls)
  }

  /** Called synchronously after dedup/capacity checks. Only the first blocked turn gets a queued local notice. */
  admit(subject: string): Admission | undefined {
    const now = this.now(), full = later(this.requests.blocked(subject, now), this.calls.blocked(subject, now))
    if (full) {
      if (full.oldest[full.notice]) return
      full.oldest[full.notice] = true
      return { kind: "limited", retryAt: full.oldest.at + RATE_WINDOW_MS }
    }
    this.requests.charge(subject, now)
    return { kind: "allowed", subject }
  }

  retrySeconds(at: number) { return Math.max(1, Math.ceil((at - this.now()) / 1000)) }

  /** Stop the whole job rather than letting an inner model-error fallback post a partial answer.
   * The losing effect is interrupted and finalized before the caller sends the local notice. */
  run(subject: string, provider: SummaryProvider, work: (metered: SummaryProvider) => Effect.Effect<void, Error>): Effect.Effect<number | undefined, Error> {
    return Effect.suspend(() => {
      const queuedBlock = this.calls.blocked(subject, this.now())
      if (queuedBlock) return Effect.succeed(queuedBlock.oldest.at + RATE_WINDOW_MS)
      const stop = Deferred.makeUnsafe<number>()
      let exhausted = false
      const permit = Effect.suspend(() => {
        if (exhausted) return Effect.never
        const now = this.now(), full = this.calls.blocked(subject, now)
        if (!full) {
          this.calls.charge(subject, now)
          return Effect.void
        }
        // Never start the denied operation (or a repair). Signal the outer request boundary.
        exhausted = true
        return Effect.andThen(Deferred.succeed(stop, full.oldest.at + RATE_WINDOW_MS), Effect.never)
      })
      return Effect.raceFirst(Effect.as(work(meteredProvider(provider, permit)), undefined), Deferred.await(stop))
    })
  }
}

export function quotaNotice(language: string, seconds: number): string {
  switch (uiLanguage(language)) {
    case "tr": return `İstek sınırına ulaşıldı. ${seconds} saniye sonra yeniden deneyebilirsin.`
    case "es": return `Se alcanzó el límite de uso. Vuelve a intentarlo en ${seconds} s.`
    case "sv": return `Gränsen för förfrågningar är nådd. Försök igen om ${seconds} s.`
    default: return `Usage limit reached. Try again in ${seconds} s.`
  }
}
