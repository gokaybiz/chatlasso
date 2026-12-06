import { Cause, Clock, DateTime, Effect, Fiber, Option, Schema } from "effect"
import { DispatchQueue } from "./dispatch-queue.js"
import { activityIntent, activityResult } from "./activity.js"
import type { ActivitySnapshot } from "./activity-reference.js"
import { canonicalHash, senderHashOf, redactSenderHashes } from "./sender-privacy.js"
import { omitInventedOrdinals } from "./source-markers.js"
import { appendStandaloneTurn, appendTurn, prepareFollowUpInput, prepareQuestion, sourceRefs, type SourceRef } from "./dialogue.js"
import type { TopicInput, TopicReport } from "./activity-topics.js"
export type { TopicInput, TopicReport } from "./activity-topics.js"
import { AskReplies, type AskOrigin, type ReplyTarget } from "./ask-replies.js"
import { assertsBotIdentity } from "./bot-disclosure.js"
import { summarizeRecords } from "./summary-batches.js"
import type { Summary } from "./summary-content.js"
export { SummarySchema, type Summary } from "./summary-content.js"
import { inHistoryBounds, largerWindow, MAX_MESSAGES, timeSince, type MessageWindow } from "./windows.js"
import { isControlText, messageBody, type ChatMessage } from "./message.js"
import { publicUtterance, routeMessage, type Route } from "./routing.js"
export type { UnifiedData, ChatMessage, PlatformParser } from "./message.js"
import { addressedText } from "./bot-name.js"
import { addressedAction, fillSummaryScope } from "./mentions.js"
import type { SummaryDecision, SummarySlot, SummaryWindow } from "./summary-scope.js"
import { mentionText } from "./mention-text.js"
import { readPersona, type BotPersona } from "./persona.js"
export type { BotMood, BotPersona } from "./persona.js"
import { answerQuestion, decodeFollowUpPlan, GeneralAnswerSchema, type Answer, type AnswerInput, type AnswerReviewDecision, type AnswerVerification, type EvidenceSelection, type ExampleAnswerInput, type FollowUpInput, type FollowUpPlan, type FollowUpVerification, type GeneralAnswer } from "./questions.js"
import { languageCode, questionLanguage, selectLanguage, type LanguageContext } from "./language.js"
export type { ParticipantHint } from "./participants.js"
import type { WindowReasoner, WindowScope } from "./window-reasoning.js"
import type { IntentPlan } from "./intent.js"
import { ListenerRateLimit, quotaNotice, quotaSubject, type Admission, type RateLimitOptions } from "./rate-limit.js"
export type { RateLimitOptions } from "./rate-limit.js"
import type { LinkReader } from "./link-reader.js"
export type { LinkReader } from "./link-reader.js"
import type { MemoryIdentity, MemoryQuery, MemoryStore } from "./memory.js"
export type { WindowReasoner, WindowScope, WindowFrame, WindowPacket, WindowDraft, WindowRoute } from "./window-reasoning.js"
export type { LanguageContext, ReplyLanguage } from "./language.js"
export type { IntentPlan } from "./intent.js"
export type { SummarySlot } from "./summary-scope.js"
export type { MemoryIdentity, MemoryQuery, MemoryScope, MemoryStore } from "./memory.js"
import { renderSummary, type SummaryReport } from "./report.js"
import { botReply, MAX_ANSWER_CHARS, replyText, type BotReply } from "./reply-text.js"
export type { SummaryReport } from "./report.js"
export { AnswerReviewSchema, AnswerSchema, GeneralAnswerSchema, type AnswerReviewDecision, type Answer, type AnswerInput, type AnswerVerification, type DialogueContext, type DialogueTurn, type EvidenceSelection, type ExampleAnswerInput, type ExampleScope, type FollowUpInput, type FollowUpPlan, type FollowUpVerification, type GeneralAnswer } from "./questions.js"
export { MAX_MESSAGES } from "./windows.js"

export interface HistoryQuery {
  /** Newest eligible rows up to this limit, prior to the request. */
  readonly limit: number
  /** Inclusive UTC lower bound, in epoch milliseconds. */
  readonly since?: number
  /** Exclusive UTC upper bound for calendar dates. Apply before limit, in addition to the request cutoff. */
  readonly until?: number
}
export interface HistoryPage {
  readonly messages: readonly ChatMessage[]
  /** True only when the requested slice is known to have no gaps. */
  readonly complete: boolean
  readonly coverage?: string
}
export interface ChatDriver {
  /** Presentation-only guarantee that outgoing reply IDs are provided; never authenticates an incoming reply. */
  readonly providesReplyIds?: boolean
  /** Optional, operator-initiated one-time linking/login. Token-only drivers can omit it. */
  readonly setup?: Effect.Effect<void, Error>
  /** Optional, operator-only discovery of conversation IDs; never a chat task. */
  readonly listChats?: Effect.Effect<readonly { id: string; name: string }[], Error>
  /** Optional passive session: no archive, model, or chat sends. Notify once connected. */
  listenOnly?(onConnected: () => void): Effect.Effect<void, Error>
  /** Emit only authorized group messages. Drivers may use isNameAddress on the original text
   * to exclude bot interactions before history limits. It does not authenticate a mention or a sender. */
  run(onMessage: (message: ChatMessage) => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean): Effect.Effect<void, Error>
  history(request: ChatMessage, query: HistoryQuery): Effect.Effect<HistoryPage, Error>
  /** Native drivers may publish the actual outgoing ID once reserved. The continuation is usable only if delivery succeeds. */
  reply(request: ChatMessage, text: string, onNativeId?: (outgoingId: string) => void): Effect.Effect<void, Error>
  /** Optional account namespace and author for this admitted live request; never inferred from a label. */
  memoryIdentity?(request: ChatMessage): MemoryIdentity | undefined
  /** Optional synchronous presentation hook; default delivery is readable plain text. */
  formatSummary?(report: SummaryReport): string
}
export interface SummaryProvider {
  /** JSON array of chronological { time, speaker, text, senderHash? } records; no credentials or routing IDs. */
  summarize(transcript: string, language?: LanguageContext, repair?: "repair-empty"): Effect.Effect<Summary, Error>
  /** Combine summaries of adjacent transcript batches. On either writer, repair-empty requests a new body for exactly the same input. */
  merge?(summaries: readonly Summary[], language?: LanguageContext, repair?: "repair-empty"): Effect.Effect<Summary, Error>
  /** Optional: identify discussion topics using only bounded, anonymized per-speaker examples. */
  describeTopics?(input: TopicInput, language?: LanguageContext): Effect.Effect<TopicReport, Error>
  /** Optional model-led interpretation, synthesis and independent check over a scoped window. */
  readonly windowReasoner?: WindowReasoner
  /** Optional tool-free selection of original records for a bounded final answer. */
  selectEvidence?(input: AnswerInput, language?: LanguageContext): Effect.Effect<EvidenceSelection, Error>
  /** Optional semantic interpreter for bounded native continuations; receives no native IDs. */
  planFollowUp?(input: FollowUpInput, language?: LanguageContext): Effect.Effect<FollowUpPlan, Error>
  /** Independently support-check a context reply against prior dialogue and displayed report facts. */
  verifyFollowUp?(input: FollowUpVerification, language?: LanguageContext): Effect.Effect<boolean, Error>
  /** Optional grounded answer over the exact supplied chronological records. */
  answer?(input: AnswerInput, language?: LanguageContext): Effect.Effect<Answer, Error>
  /** Optional non-exhaustive comparison after candidate overflow; requires selectEvidence and reviewAnswer.
   * May propose supported examples, or decline a question that needs a complete comparison. */
  answerExamples?(input: ExampleAnswerInput, language?: LanguageContext): Effect.Effect<Answer, Error>
  /** Certify that cited originals support the proposal. Without either review method only a whole-message quote can be posted. */
  verifyAnswer?(check: AnswerVerification, language?: LanguageContext): Effect.Effect<boolean, Error>
  /** Optional structured review replacing verifyAnswer for grounded answers. */
  reviewAnswer?(check: AnswerVerification, language?: LanguageContext): Effect.Effect<AnswerReviewDecision, Error>
  /** Optional standalone informational answer; receives no chat transcript or identifiers. */
  answerGeneral?(question: string, language?: LanguageContext): Effect.Effect<GeneralAnswer, Error>
  /** A fresh request carries only the utterance. A native scope reply may also name the missing summary argument. */
  planIntent?(utterance: string, language?: LanguageContext, missingSummaryArgument?: SummarySlot["missing"]): Effect.Effect<IntentPlan, Error>
  /** Propose 1-based slots. The host resolves them only against the exact presented notes. */
  pickMemories?(input: MemoryQuery, language?: LanguageContext): Effect.Effect<readonly number[], Error>
}
export interface BotOptions extends BotPersona {
  /** Positive limits per rolling ten minutes, owned by this runBot listener. */
  readonly rateLimit?: RateLimitOptions
  /** Optional explicit-URL reader. Never made available as a model tool. */
  readonly linkReader?: LinkReader
  readonly memory?: MemoryStore
  /** Used when no history language is known, including for help. Defaults to English. */
  readonly defaultLanguage?: string
  readonly maxMessages?: number
  readonly maxMonthMessages?: number
  readonly maxTranscriptChars?: number
}

type Task = { kind: "summary"; window: SummaryWindow; root: ChatMessage; language: string } | { kind: "ask"; window: MessageWindow; question: string } | { kind: "general"; question: string }
interface Job {
  message: ChatMessage; task: Task; followup?: AskOrigin
  /** Inherit the confirmed parent's cutoff unless a different scope was requested. */
  inheritWindow?: boolean
  /** A chat intent may edit a quoted grounded draft but never authorizes reading its archive. */
  dialogueOnly?: true
}
interface Incoming { readonly message: ChatMessage; readonly route: Route<ReplyTarget>; readonly quota: Admission | "local" }
function referenceFor(job: Job): AskOrigin | undefined {
  const prior = job.followup
  if (!prior || prior.kind === "standalone" || job.inheritWindow) return prior
  if (job.task.kind !== "ask") return
  // New count/date, new evidence scope. Keep what was said, not the old report, focus or citation slots.
  return { kind: "grounded", root: job.message, window: job.task.window, question: job.task.question,
    language: prior.language, turns: prior.turns.map(t => ({ ...t, sources: [] })) }
}
interface ReportReply extends BotReply { readonly standalone?: true; readonly sources?: readonly SourceRef[]; readonly activity?: ActivitySnapshot; readonly language?: string }

const report = Effect.fn("ChatSummarizer.report")(function*(
  driver: ChatDriver, provider: SummaryProvider, { message, task, dialogueOnly }: Job, followup: AskOrigin | undefined, max: number, monthMax: number, maxChars: number, fallback: string, privateTags: Set<string>, persona: BotPersona & { readonly botName: string }
): Effect.fn.Return<ReportReply, Error> {
  const anchorMessage = task.kind === "summary" ? task.root : followup?.kind === "grounded" ? followup.root : message
  if (task.kind === "general" && followup?.kind !== "standalone") {
    const ui = replyText(fallback)
    if (!provider.answerGeneral) return botReply(ui.generalUnsupported)
    const result = yield* provider.answerGeneral(task.question, { language: fallback, ...persona })
    const decoded = yield* Schema.decodeUnknownEffect(GeneralAnswerSchema, { onExcessProperty: "error" })(result)
    if (decoded.status === "unknown") return botReply(ui.generalUnknown)
    if (decoded.status === "refused") return botReply(ui.generalRefused)
    const answer = decoded.answer.trim()
    if (!answer || answer.length > MAX_ANSWER_CHARS) return botReply(ui.generalFailed)
    return { ...botReply(answer, provider.planFollowUp && provider.verifyFollowUp ? "answer" : null), standalone: true, language: fallback }
  }
  const identity = { botName: persona.botName }
  const snapshot = followup?.kind === "grounded" ? followup.activity : undefined
  let plan: FollowUpPlan | undefined
  if ((task.kind === "ask" || task.kind === "general") && followup && provider.planFollowUp) {
    const input = prepareFollowUpInput(followup, message, task.question, maxChars)
    const language = followup.language
    if (input) {
      plan = yield* Effect.suspend(() => provider.planFollowUp!(input, { language, ...persona })).pipe(
        Effect.flatMap(decodeFollowUpPlan), Effect.catch(() => Effect.succeed(undefined)))
      if (plan?.kind === "reuse" && !input.priorVerifiedSourcesAvailable) return botReply(replyText(language).unconfirmed)
      if ((plan?.kind === "context" || plan?.kind === "clarify") && provider.verifyFollowUp) {
        const answer = omitInventedOrdinals(plan.answer.trim(), snapshot?.rows.map(r => ({ speaker:r.label, speakerKey:String(r.rank) })) ?? [])
        const focus = plan.focus
        const check: FollowUpVerification = { kind: plan.kind, question: task.question, answer, dialogue: input.dialogue, ...(focus === undefined ? {} : { focus }) }
        if ((focus === undefined || snapshot?.rows.some(row => row.rank === focus)) && JSON.stringify(check).length <= maxChars) {
          const supported = yield* Effect.suspend(() => provider.verifyFollowUp!(check, { language, ...identity })).pipe(Effect.catch(() => Effect.succeed(false)))
          if (supported === true) return { ...botReply(answer, plan.kind === "clarify" ? "clarification" : "answer"),
            ...(followup.kind === "standalone" && { standalone: true as const }), language,
            activity: snapshot && focus !== undefined ? { ...snapshot, focus } : snapshot }
        }
        return botReply(replyText(language).unconfirmed)
      }
    }
  }
  if (task.kind === "general" || dialogueOnly) return botReply(replyText(fallback).unconfirmed)
  const selectedWindow = task.window, before = anchorMessage.timestamp
  const anchor = DateTime.make(before)
  if (Option.isNone(anchor)) return botReply(mentionText(fallback).clarify)
  const activity = task.kind !== "ask" ? undefined : plan?.kind === "activity"
    ? { topics: plan.topics, top: plan.top }
    : followup ? undefined : activityIntent(task.question)
  const since = selectedWindow.kind === "dates" ? selectedWindow.since : selectedWindow.kind === "time" ? timeSince(anchor.value, selectedWindow) : undefined
  // When the range includes the request day, the native receipt (with its sequence tie-breaker) is the tighter cutoff.
  const until = selectedWindow.kind === "dates" && selectedWindow.until <= before ? selectedWindow.until : undefined
  if (selectedWindow.kind === "time" && since === undefined) return botReply(mentionText(fallback).clarify)
  if (task.kind === "ask" && !provider.answer && !provider.windowReasoner && plan?.kind !== "activity") return botReply(replyText(fallback).unsupported)
  // One extra eligible row distinguishes an exactly-full time range from an oversized one.
  const limit = selectedWindow.kind === "count" ? selectedWindow.count : monthMax + 1
  const page = yield* driver.history(anchorMessage, { limit, since, ...(until === undefined ? {} : { until }) })
  const unique = new Map<string, ChatMessage>()
  let complete = page.complete
  for (const item of page.messages) {
    if (!inHistoryBounds(item, anchorMessage, since, until)) {
      if (selectedWindow.kind === "dates") complete = false // a nonconforming reader may have applied its limit to other days
      continue
    }
    const body = messageBody(item)
    if (isControlText(body) || publicUtterance(persona.botName, item) !== undefined || item.isDirect || item.chatId !== anchorMessage.chatId || item.threadId !== anchorMessage.threadId || item.id === anchorMessage.id ||
        item.fromSelf || item.selfOrigin === "bot" || !item.text.trim() || Option.isNone(DateTime.make(item.timestamp))) continue
    unique.set(item.id, item)
  }
  const eligibleLimit = selectedWindow.kind === "count" ? limit : monthMax
  const eligible = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-eligibleLimit)
  for (const m of eligible) { const h = senderHashOf(m); if (h) privateTags.add(h) }
  const language = selectLanguage(eligible.map(item => item.text), fallback)
  const context = { language, ...identity }, writing = { language, ...persona }
  const ui = replyText(language)
  const timeTruncated = since !== undefined && unique.size > monthMax
  const reasoner = provider.windowReasoner
  const groupReport = activity && { intent: activity, render: () =>
    activityResult(activity, eligible, language, provider.describeTopics ? input => provider.describeTopics!(input, context) : undefined, maxChars).pipe(
      Effect.map(result => ({ ...botReply(result.text, eligible.length ? "answer" : null), activity: result.snapshot }))) }
  // A report is an option for the semantic window planner, never an alternate router for fresh requests.
  if (groupReport && snapshot && plan?.kind === "activity") {
    const report = yield* groupReport.render()
    return { ...report, language, text: timeTruncated ? `${ui.limitedHistory(eligible.length)}\n${report.text}` : report.text }
  }
  const records = eligible.map(m => {
    const senderHash = senderHashOf(m)
    return { time: DateTime.formatIso(DateTime.makeUnsafe(m.timestamp)), speaker: m.speaker, text: m.text, ...(senderHash && { senderHash }) }
  })
  if (task.kind === "ask") {
    const prepared = prepareQuestion(task.question, message, records, eligible, followup, plan)
    const { ambiguous, prior } = prepared
    const requesterSenderHash = followup ? undefined : senderHashOf(message)
    const windowEnd = DateTime.formatIso(anchor.value)
    const windowScope: WindowScope | undefined = reasoner ? { window: task.window, end: windowEnd,
      ...(since !== undefined && { start: DateTime.formatIso(DateTime.makeUnsafe(since)) }),
      available: records.length, complete: complete && !timeTruncated } : undefined
    const input: AnswerInput = { ...prepared.input, windowEnd, ...(windowScope && { windowScope }), ...(requesterSenderHash && { requesterSenderHash }) }
    if (ambiguous) return { ...botReply(ui.whichPerson(ambiguous), "clarification"), language }
    const coverage = timeTruncated ? ui.limitedHistory(records.length) : ""
    return yield* answerQuestion({
      windowReasoner: reasoner && {
        plan: frame => reasoner.plan(frame, context), write: packet => reasoner.write(packet, packet.stage === "observe" ? context : writing),
        check: (packet, proposal) => reasoner.check(packet, proposal, context)
      }, groupReport,
      answer: provider.answer ? input => provider.answer!(input, writing) : undefined,
      answerExamples: provider.answerExamples ? input => provider.answerExamples!(input, writing) : undefined,
      verify: !provider.reviewAnswer && provider.verifyAnswer ? check => provider.verifyAnswer!(check, context) : undefined,
      review: provider.reviewAnswer ? check => provider.reviewAnswer!(check, context) : undefined,
      select: provider.selectEvidence ? input => provider.selectEvidence!(input, context) : undefined
    }, input, { kind: task.window.kind, max, next: timeTruncated ? undefined : largerWindow(task.window, max, anchor.value) }, maxChars, language, prior).pipe(
      Effect.map(reply => ({ ...reply, language, sources: sourceRefs(reply.sourcePositions ?? [], eligible),
        text: coverage && reply.text !== ui.refused && reply.text !== ui.askFailed ? `${coverage} ${reply.text}` : reply.text })),
      Effect.catch(() => Effect.succeed(botReply(ui.askFailed)))
    )
  }

  const format = (summary: Summary | null) => Effect.try(() => {
    const report: SummaryReport = {
      language, window: selectedWindow.kind === "count" ? { kind: "count", requestedCount: limit, before } : { kind: "time", before: until ?? before, since: since! },
      included: eligible.length, coverage: { complete: complete && !timeTruncated,
        note: timeTruncated ? ui.limitedHistory(eligible.length) : page.coverage ?? (complete ? "" : "Only available history was included.") },
      ...(timeTruncated ? { truncated: { limit: monthMax } } : {}), summary
    }
    const result = driver.formatSummary ? driver.formatSummary(report) : renderSummary(report)
    if (typeof result !== "string" || !result.trim()) throw new Error("Empty summary format")
    return omitInventedOrdinals(result, eligible)
  })
  const rendered = records.length ? summarizeRecords(records, provider, maxChars, writing).pipe(
    Effect.flatMap(summary => {
      if (summary === undefined) return Effect.succeed(ui.summaryTooLarge)
      if (summary === null) return Effect.succeed(ui.summaryNoContent)
      return format(summary)
    })
  ) : format(null)
  return yield* rendered.pipe(Effect.catch(() => Effect.succeed(ui.summaryFailed)), Effect.map(text => botReply(text)))
})

export const runBot = Effect.fn("ChatSummarizer.run")(function*(driver: ChatDriver, provider: SummaryProvider, options: BotOptions = {}) {
  const persona = yield* Effect.try({ try: () => readPersona(options),
    catch: error => error instanceof Error ? error : new Error("Invalid bot name or mood") })
  const { botName } = persona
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
    catch: () => new Error("Invalid rate limits: expected positive integer ceilings.") })
  const jobs = yield* DispatchQueue.make<Incoming>()
  let capacityRejects = 0
  const warnOverflow = Effect.suspend(() => {
    const count = capacityRejects; capacityRejects = 0
    return count ? Effect.logWarning(`Chat dispatch capacity rejected ${count} requests`) : Effect.void
  })
  yield* Effect.forkChild(Effect.forever(Effect.andThen(Effect.sleep("5 seconds"), warnOverflow)))
  const replies = new AskReplies()
  const feed = driver.run(message => {
    const target = message.replyToId ? replies.lookup(message.chatId, message.threadId, message.replyToId) : undefined
    const route = routeMessage(message, botName, target)
    if (!route) return
    const status = jobs.admit(JSON.stringify([message.chatId, message.threadId]), message.id, () => {
      if (route.kind === "help") return { message, route, quota: "local" }
      const admission = quota.admit(quotaSubject(driver, message))
      return admission && { message, route, quota: admission }
    })
    if (status === "full") capacityRejects++
  }, (chat, thread, id) => replies.lookup(chat, thread, id) !== undefined,
    text => addressedText(botName, text) !== undefined).pipe(Effect.tap(() => jobs.end()), Effect.ensuring(warnOverflow))

  const handleTask = (provider: SummaryProvider, job: Job) => {
    const branch = referenceFor(job)
    const fallback = job.followup?.language ?? (job.task.kind === "summary" ? job.task.language : questionLanguage(job.task.question, defaultLanguage))
    // The branch can answer without a history read. Protect its exact tags until *this* send,
    // independently of other traffic, driver caches or whether this outcome registers a new turn.
    const privateTags = new Set<string>()
    const groundedActivity = job.followup?.kind === "grounded" ? job.followup.activity : undefined
    for (const value of [senderHashOf(job.message), job.task.kind === "summary" ? senderHashOf(job.task.root) : undefined,
      ...(groundedActivity?.rows.map(r => r.senderHash) ?? []),
      ...(job.followup?.turns.map(t => t.authorSenderHash) ?? [])]) {
      const hash = canonicalHash(value); if (hash) privateTags.add(hash)
    }
    return report(driver, provider, job, branch, max, monthMax, maxChars, fallback, privateTags, { ...persona, botName }).pipe(
      Effect.catch(() => {
        const ui = replyText(fallback)
        return Effect.succeed(botReply(job.task.kind === "general" ? ui.generalFailed : job.task.kind === "ask" ? ui.askFailed : ui.summaryFailed))
      }),
      // Do not retry sends blindly: a rejected send may already have reached the chat.
      Effect.flatMap((reply: ReportReply) => {
        const text = privateTags.size ? redactSenderHashes(reply.text, h => privateTags.has(h)) : reply.text
        if ((job.task.kind === "general" || reply.standalone) && assertsBotIdentity(text)) return Effect.void
        if (reply.followUp === null) return replies.send(driver, job.message, text)
        const language = reply.language ?? fallback
        if (reply.standalone && (job.task.kind === "general" || job.task.kind === "ask")) {
          const prior = branch?.kind === "standalone" ? branch.turns : []
          return replies.send(driver, job.message, text, { kind: "standalone", language,
            turns: appendStandaloneTurn(prior, job.task.question, text) })
        }
        if (job.task.kind !== "ask") return replies.send(driver, job.message, text)
        const origin = branch?.kind === "grounded" ? branch : undefined
        return replies.send(driver, job.message, text, { kind: "grounded", root: origin?.root ?? job.message,
          window: job.task.window, question: origin?.question ?? job.task.question, language,
          turns: appendTurn(branch?.turns ?? [], job.message, job.task.question, text, reply.sources ?? []),
          activity: reply.activity ?? origin?.activity })
      })
    )
  }

  const summaryStep = (provider: SummaryProvider, message: ChatMessage, root: ChatMessage, language: string, step: SummaryDecision) =>
    step.kind === "summary" ? handleTask(provider, { message, task: { ...step, root, language } }) :
      replies.send(driver, message, mentionText(language).summaryScope(step.slot, botName, driver.providesReplyIds === true), { kind: "summary-scope", root, language, slot: step.slot })

  const handle = Effect.fnUntraced(function*({ message, route }: Incoming, provider: SummaryProvider) {
    if (route.kind === "help") return yield* replies.send(driver, message, mentionText(defaultLanguage).help(botName))
    const { utterance, target: parent } = route
    if (parent?.kind === "summary-scope") {
      if (!replies.confirmed(parent)) return
      const step = yield* fillSummaryScope(provider, parent.slot, utterance, { language: parent.language, botName }, parent.root.timestamp, max, maxChars)
      if (!replies.consumeScope(parent)) return // it may have expired during interpretation
      return yield* summaryStep(provider, message, parent.root, parent.language, step)
    }
    if (route.kind === "continue") {
      const prior = parent
      if (!prior || !replies.confirmed(prior)) return
      return yield* handleTask(provider, { message, followup: prior, inheritWindow: true, task: prior.kind === "standalone"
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
    if (action.kind === "summary-needs-input" || action.kind === "summary") return yield* summaryStep(provider, message, message, language, action)
    // Recheck after classification: an expired quote must not swallow an independently addressed request.
    const target = parent && replies.confirmed(parent) ? parent : undefined
    if (action.kind === "chat") {
      if (target?.kind === "grounded" && provider.planFollowUp && provider.verifyFollowUp) {
        return yield* handleTask(provider, { message, task: { kind: "ask", question: utterance, window: target.window }, followup: target, inheritWindow: true, dialogueOnly: true })
      }
      return yield* handleTask(provider, { message, task: { kind: "general", question: utterance }, followup: target?.kind === "standalone" ? target : undefined })
    }
    const inherit = !action.explicitWindow && target?.kind === "grounded" ? target : undefined
    return yield* handleTask(provider, { message, task: { kind: "ask", window: inherit?.window ?? action.window, question: utterance }, followup: target, inheritWindow: !!inherit })
  })
  const dispatch = Effect.fnUntraced(function*(queued: Incoming) {
    const { message, route, quota: admission } = queued
    if (route.kind === "help") return yield* handle(queued, provider)
    if ((route.kind === "continue" || route.target?.kind === "summary-scope") && !replies.confirmed(route.target!)) return
    if (admission === "local") return // only explicitly host-only routes may bypass model metering
    const retryAt = admission.kind === "limited" ? admission.retryAt : yield* quota.run(admission.subject, provider, p => handle(queued, p))
    if (retryAt !== undefined) {
      const language = route.target && replies.confirmed(route.target) ? route.target.language : questionLanguage(route.utterance, defaultLanguage)
      return yield* replies.send(driver, message, quotaNotice(language, quota.retrySeconds(retryAt)))
    }
  })
  const workers = yield* jobs.runWorkers(queued => dispatch(queued).pipe(Effect.catchCause(cause =>
    Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logWarning("Could not deliver a chat reply")))).pipe(Effect.forkChild)
  // Ensure consumers are waiting before a synchronous finite feed can close the ready queue.
  yield* Effect.yieldNow
  // Finite feeds drain every admitted job. A disconnect error or interruption cancels all runners.
  yield* feed
  yield* Fiber.join(workers)
})
