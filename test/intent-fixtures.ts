import { Effect } from "effect"
import { runBot, type BotOptions, type ChatDriver, type SummaryProvider } from "../src/core/bot.js"
import type { WindowReasoner } from "../src/core/evidence/window-reasoning.js"
import type { IntentPlan } from "../src/core/interaction/intent.js"

/** A scripted window planner can choose a local report when offered, otherwise search passages. */
export const chooseReport: WindowReasoner = {
  plan: frame => Effect.succeed(frame.groupReport ? "groupReport" : "passages"),
  write: () => Effect.die("unexpected report synthesis"),
  check: () => Effect.die("unexpected report synthesis check")
}

/** Test data, not a router: the case supplies the operation separately from its natural-language input. */
export function intentFixture(botName = "Gokai") {
  const plans = new Map<string, IntentPlan>()
  function request(utterance: string, plan: IntentPlan) {
    plans.set(utterance, plan)
    return `@${botName} ${utterance}`
  }
  return {
    ask: (window: string | null, utterance: string, activity?: { top: number; topics: boolean }, replyLanguage?: string) => request(utterance, {kind:"ask",window,text:null,...(activity && {activity}), ...(replyLanguage && {replyLanguage})}),
    summary: (window: string | null, utterance = window === null ? "Catch me up." : `Summarize the last ${window}.`) => request(utterance, {kind:"summary",window,text:null}),
    chat: (utterance: string) => request(utterance, {kind:"chat",window:null,text:null}),
    run(driver: ChatDriver, provider: SummaryProvider, options: BotOptions = {}) {
      return runBot(driver, { ...provider, planIntent: q => {
        const plan = plans.get(q)
        if (!plan) throw new Error("Missing typed intent fixture: " + q)
        return Effect.succeed(plan)
      } }, { botName, ...options })
    }
  }
}

/** Bind addressed natural-language utterances to explicit, deterministic semantic plans. */
export const addressed = (text: string): string => `@Gokai ${text}`

export const withIntentPlans = (provider: SummaryProvider, plans: Readonly<Record<string, IntentPlan>>): SummaryProvider => ({
  ...provider,
  planIntent: utterance => {
    const plan = plans[utterance]
    return plan ? Effect.succeed(plan) : Effect.fail(new Error(`No intent fixture registered for: ${utterance}`))
  }
})
