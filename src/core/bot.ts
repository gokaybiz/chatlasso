import { Cause, Clock, Effect, Fiber } from "effect"
import type { ChatDriver, SummaryProvider, BotOptions } from "./ports/capabilities.js"
import type { ChatMessage } from "./message.js"
import { routeMessage, type Route } from "./routing.js"
import { AskReplies, type ReplyTarget } from "./conversation/ask-replies.js"
import { MAX_MESSAGES } from "./conversation/windows.js"
import { senderHashOf, redactSenderHashes } from "./evidence/sender-privacy.js"
import { languageCode, questionLanguage } from "./i18n/language.js"
import { mentionText } from "./i18n/catalog.js"
import { addressedAction, fillSummaryScope } from "./interaction/addressed.js"
import { addressedText } from "./interaction/bot-name.js"
import { readPersona } from "./interaction/persona.js"
import { DispatchQueue } from "./runtime/dispatch-queue.js"
import { makeTaskRunner } from "./runtime/execute-task.js"
import { ListenerRateLimit, quotaNotice, quotaSubject } from "./runtime/rate-limit.js"
import type { SummaryDecision } from "./summary/scope.js"

export type { TopicInput, TopicReport } from "./evidence/activity-topics.js"
export { SummarySchema, type Summary } from "./summary/content.js"
export type { UnifiedData, ChatMessage, PlatformParser } from "./message.js"
export type { BotMood, BotPersona } from "./interaction/persona.js"
export type { ParticipantHint } from "./evidence/participants.js"
export type { RateLimitOptions } from "./runtime/rate-limit.js"
export type { LinkReader } from "./ports/link-reader.js"
export type { WindowReasoner, WindowScope, WindowFrame, WindowPacket, WindowDraft, WindowRoute } from "./evidence/window-reasoning.js"
export type { LanguageContext, ReplyLanguage } from "./i18n/language.js"
export type { IntentPlan } from "./interaction/intent.js"
export type { SummarySlot } from "./summary/scope.js"
export type { MemoryIdentity, MemoryQuery, MemoryScope, MemoryStore } from "./ports/memory.js"
export type { SummaryReport } from "./summary/render.js"
export { AnswerReviewSchema, AnswerSchema, GeneralAnswerSchema, type AnswerReviewDecision, type Answer, type AnswerInput, type AnswerVerification, type DialogueContext, type DialogueTurn, type EvidenceSelection, type ExampleAnswerInput, type ExampleScope, type FollowUpInput, type FollowUpPlan, type FollowUpVerification, type GeneralAnswer } from "./evidence/questions.js"
export { MAX_MESSAGES } from "./conversation/windows.js"
export type { ChatDriver, HistoryPage, HistoryQuery, SummaryProvider, BotOptions } from "./ports/capabilities.js"
export type { ChatChoice, ChatGrant, ChatInventory, ChatSelection } from "./ports/chat-selection.js"

interface Incoming { readonly message: ChatMessage; readonly route: Route<ReplyTarget>; readonly retryAt?: number }

export const runBot = Effect.fn("ChatLasso.run")(function*(driver: ChatDriver, provider: SummaryProvider, options: BotOptions = {}) {
  const persona = yield* Effect.try({ try: () => readPersona(options),
    catch: error => error instanceof Error ? error : new Error("Invalid bot name or mood") })
  const { botName } = persona
  const allowedDirectChats = new Set(options.allowedDirectChats ?? [])
  if (allowedDirectChats.has("*") && allowedDirectChats.size !== 1) return yield* Effect.fail(new Error("An account-wide DM grant cannot be mixed with individual peers."))
  const defaultLanguage = languageCode(options.defaultLanguage ?? "en")
  if (!defaultLanguage) return yield* Effect.fail(new Error("Expected a language code such as en or tr"))
  const max = options.maxMessages ?? MAX_MESSAGES
  const monthMax = options.maxMonthMessages ?? MAX_MESSAGES
  const maxChars = options.maxTranscriptChars ?? 60_000
  if (!Number.isSafeInteger(max) || max < 1 || max > MAX_MESSAGES || !Number.isSafeInteger(monthMax) || monthMax < 1 || monthMax > MAX_MESSAGES || !Number.isSafeInteger(maxChars) || maxChars < 3) {
    return yield* Effect.fail(new Error(`Message limits must be between 1 and ${MAX_MESSAGES}; transcript limit must be at least 3`))
  }
  if (!botName) return yield* Effect.fail(new Error("Active routing requires a public bot name (AI_BOT_NAME)."))
  if (typeof provider.planIntent !== "function") return yield* Effect.fail(new Error("Active routing requires a provider with planIntent."))
  const clock = yield* Clock.Clock
  const quota = yield* Effect.try({ try: () => new ListenerRateLimit(options.rateLimit, () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n)),
    catch: () => new Error("Invalid rate limit: expected a positive integer message allowance.") })
  const jobs = yield* DispatchQueue.make<Incoming>()
  let capacityRejects = 0
  const maintain = Effect.suspend(() => {
    quota.prune()
    const count = capacityRejects; capacityRejects = 0
    return count ? Effect.logWarning(`Chat dispatch capacity rejected ${count} requests`) : Effect.void
  })
  yield* Effect.forkChild(Effect.forever(Effect.andThen(Effect.sleep("5 seconds"), maintain)))
  const replies = new AskReplies()
  const feed = driver.run(message => {
    const target = message.replyToId ? replies.lookup(message.chatId, message.threadId, message.replyToId) : undefined
    const route = routeMessage(message, botName, target, allowedDirectChats)
    if (!route) return
    const status = jobs.admit(JSON.stringify([message.chatId, message.threadId]), message.id, () => {
      if (route.kind === "help") return { message, route }
      const admission = quota.admit(quotaSubject(driver, message))
      if (admission.kind === "quiet") return
      return admission.kind === "limited" ? { message, route, retryAt: admission.retryAt } : { message, route }
    })
    if (status === "full") capacityRejects++
  }, (chat, thread, id) => replies.tracked(chat, thread, id),
    text => addressedText(botName, text) !== undefined).pipe(Effect.tap(() => jobs.end()), Effect.ensuring(maintain))

  const handleTask = makeTaskRunner({ driver, provider, max, monthMax, maxChars, persona: { ...persona, botName } }, replies, defaultLanguage)

  const summaryStep = (message: ChatMessage, root: ChatMessage, language: string, step: SummaryDecision) =>
    step.kind === "summary" ? handleTask({ message, task: { ...step, root, language } }) :
      replies.send(driver, message, mentionText(language).summaryScope(step.slot, botName, driver.providesReplyIds === true), { kind: "summary-scope", root, language, slot: step.slot })

  const handle = Effect.fnUntraced(function*({ message, route, retryAt }: Incoming) {
    if (route.kind === "help") return yield* replies.send(driver, message, mentionText(defaultLanguage).help(botName))
    const { utterance, target: parent } = route
    if (retryAt !== undefined) {
      if (parent && (route.kind === "continue" || parent.kind === "summary-scope") && !replies.confirmed(parent)) return
      const language = parent && replies.confirmed(parent) ? parent.language : questionLanguage(utterance, defaultLanguage)
      const notice = quotaNotice(language, quota.retrySeconds(retryAt))
      if (notice) yield* replies.send(driver, message, notice)
      return
    }
    if (parent?.kind === "summary-scope") {
      if (!replies.confirmed(parent)) return
      const step = yield* fillSummaryScope(provider, parent.slot, utterance, { language: parent.language, botName }, parent.root.timestamp, max, maxChars)
      if (!replies.consumeScope(parent)) return // it may have expired during interpretation
      return yield* summaryStep(message, parent.root, parent.language, step)
    }
    if (route.kind === "continue") {
      const prior = parent
      if (!prior || !replies.confirmed(prior)) return
      return yield* handleTask({ message, followup: prior, inheritWindow: true, task: prior.kind === "standalone"
        ? { kind: "general", question: utterance } : { kind: "ask", question: utterance, window: prior.window } })
    }
    const language = parent && replies.confirmed(parent) ? parent.language : questionLanguage(utterance, defaultLanguage)
    const action = yield* addressedAction({ planner: provider, memory: options.memory, identity: driver.memoryIdentity && (r => driver.memoryIdentity!(r)) },
      message, utterance, { language, botName }, max, maxChars).pipe(
      Effect.catch(() => Effect.succeed({ kind: "reply" as const, text: mentionText(language).failed })))
    if (action.kind === "reply") {
      const sender = senderHashOf(message)
      return yield* replies.send(driver, message, sender ? redactSenderHashes(action.text, h => h === sender) : action.text)
    }
    if (action.kind === "summary-needs-input" || action.kind === "summary") return yield* summaryStep(message, message, language, action)
    // Recheck after classification: an expired quote must not swallow an independently addressed request.
    const target = parent && replies.confirmed(parent) ? parent : undefined
    if (action.kind === "chat") {
      if (message.isDirect && driver.recordDirectOriginal) yield* driver.recordDirectOriginal(message)
      if (target?.kind === "grounded" && provider.planFollowUp && provider.verifyFollowUp) {
        return yield* handleTask({ message, task: { kind: "ask", question: utterance, window: target.window }, followup: target, inheritWindow: true, dialogueOnly: true })
      }
      return yield* handleTask({ message, task: { kind: "general", question: utterance }, followup: target?.kind === "standalone" ? target : undefined })
    }
    const inherit = !action.explicitWindow && target?.kind === "grounded" ? target : undefined
    return yield* handleTask({ message, task: { kind: "ask", window: inherit?.window ?? action.window, question: utterance }, followup: target, inheritWindow: !!inherit })
  })
  const workers = yield* jobs.runWorkers(queued => handle(queued).pipe(Effect.catchCause(cause =>
    Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logWarning("Could not deliver a chat reply")))).pipe(Effect.forkChild)
  // Ensure consumers are waiting before a synchronous finite feed can close the ready queue.
  yield* Effect.yieldNow
  // Finite feeds drain every admitted job. A disconnect error or interruption cancels all runners.
  yield* feed
  yield* Fiber.join(workers)
})
