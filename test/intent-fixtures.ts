import { Effect } from "effect"
import type { SummaryProvider } from "../src/core/bot.js"
import type { IntentPlan } from "../src/core/intent.js"

/** Bind addressed natural-language utterances to explicit, deterministic semantic plans. */
export const addressed = (text: string): string => `@Gokai ${text}`

export const withIntentPlans = (provider: SummaryProvider, plans: Readonly<Record<string, IntentPlan>>): SummaryProvider => ({
  ...provider,
  planIntent: utterance => {
    const plan = plans[utterance]
    return plan ? Effect.succeed(plan) : Effect.fail(new Error(`No intent fixture registered for: ${utterance}`))
  }
})
