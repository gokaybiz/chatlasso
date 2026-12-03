import { Cause, DateTime, Effect, Option, Queue, Schema, Stream } from "effect"
import { activityIntent, activityResult } from "./activity.js"
import type { ActivitySnapshot } from "./activity-reference.js"
import { canonicalHash, senderHashOf, redactSenderHashes } from "./sender-privacy.js"
import { omitInventedOrdinals } from "./source-markers.js"
import { appendStandaloneTurn, appendTurn, prepareFollowUpInput, prepareQuestion, sourceRefs, type SourceRef } from "./dialogue.js"
import type { TopicInput, TopicReport } from "./activity-topics.js"
export type { TopicInput, TopicReport } from "./activity-topics.js"
import { AskReplies, type AskOrigin, type AskReplyTarget } from "./ask-replies.js"
import { asksBotIdentity, assertsBotIdentity } from "./bot-disclosure.js"
import { summarizeRecords } from "./summary-batches.js"
import { largerWindow, MAX_MESSAGES, parseWindow, timeSince, type MessageWindow } from "./windows.js"
import { commandBody, isChatCommand } from "./question-context.js"
import { addressedText } from "./bot-name.js"
import { addressedAction } from "./mentions.js"
import { mentionText } from "./mention-text.js"
import { readPersona, type BotPersona } from "./persona.js"
export type { BotMood, BotPersona } from "./persona.js"
import { answerQuestion, decodeFollowUpPlan, GeneralAnswerSchema, MAX_QUESTION_CHARS, type Answer, type AnswerInput, type AnswerReviewDecision, type AnswerVerification, type EvidenceSelection, type ExampleAnswerInput, type FollowUpInput, type FollowUpPlan, type FollowUpVerification, type GeneralAnswer } from "./questions.js"
import { languageCode, questionLanguage, selectLanguage, type LanguageContext } from "./language.js"
import { matchParticipants } from "./participants.js"
export type { ParticipantHint } from "./participants.js"
import type { WindowReasoner, WindowScope } from "./window-reasoning.js"
import type { IntentPlan } from "./intent.js"
import type { MemoryIdentity, MemoryQuery, MemoryStore } from "./memory.js"
export type { WindowReasoner, WindowScope, WindowFrame, WindowPacket, WindowDraft, WindowRoute } from "./window-reasoning.js"
export type { LanguageContext, ReplyLanguage } from "./language.js"
export type { IntentPlan } from "./intent.js"
export type { MemoryIdentity, MemoryQuery, MemoryScope, MemoryStore } from "./memory.js"
import { renderSummary, type SummaryReport } from "./report.js"
import { botReply, replyText, usageText, type BotReply } from "./reply-text.js"
export type { SummaryReport } from "./report.js"
export { AnswerReviewSchema, AnswerSchema, GeneralAnswerSchema, type AnswerReviewDecision, type Answer, type AnswerInput, type AnswerVerification, type DialogueContext, type DialogueTurn, type EvidenceSelection, type ExampleAnswerInput, type ExampleScope, type FollowUpInput, type FollowUpPlan, type FollowUpVerification, type GeneralAnswer } from "./questions.js"
export { MAX_MESSAGES } from "./windows.js"

export const SummarySchema = Schema.Struct({
  participants: Schema.Array(Schema.Struct({ speaker: Schema.String, contributions: Schema.Array(Schema.String) })),
  events: Schema.Array(Schema.String),
  discussions: Schema.Array(Schema.Struct({
    topic: Schema.String, points: Schema.Array(Schema.String), agreement: Schema.String, disagreementOrUncertainty: Schema.String
  }))
})
export type Summary = typeof SummarySchema.Type

export interface ChatMessage {
  readonly chatId: string
  readonly threadId: string
  readonly id: string
  /** Native same-conversation reply target ID; never inferred from message text. */
  readonly replyToId?: string
  /** UTC epoch milliseconds, not seconds. */
  readonly timestamp: number
  /** Optional per-chat tie-breaker when platform timestamps have coarse resolution. */
  readonly sequence?: number
  /** Public attribution label, used for display and model input. Never put a private or routing ID here. */
  readonly speaker: string
  /** Optional stable group-local attribution key for counts, never sent to the model. Null means unidentifiable. */
  readonly speakerKey?: string | null
  /** Explicitly opted-in, group-local model pseudonym; never a native or routing ID. */
  readonly senderHash?: string
  /** Human name for matching questions. Null means unknown; legacy drivers default to their speaker label. */
  readonly speakerName?: string | null
  readonly text: string
  readonly fromSelf: boolean
  /** Set "operator" only after the driver has ruled out its own automated sends by ID. */
  readonly selfOrigin?: "operator" | "bot"
  readonly isDirect: boolean
  /** Only true for a platform-verified mention of the authenticated identity. */
  readonly mentionsSelf: boolean
  /** With that native mention removed. The original text remains available for history. */
  readonly commandText?: string
  readonly historical: boolean
}
export interface HistoryQuery {
  /** Newest eligible rows up to this limit, prior to the request. */
  readonly limit: number
  /** Inclusive UTC epoch milliseconds, set for a time-window request. */
  readonly since?: number
}
export interface HistoryPage {
  readonly messages: readonly ChatMessage[]
  /** True only when the requested slice is known to have no gaps. */
  readonly complete: boolean
  readonly coverage?: string
}
export interface ChatDriver {
  /** Optional, operator-initiated one-time linking/login. Token-only drivers can omit it. */
  readonly setup?: Effect.Effect<void, Error>
  /** Optional, operator-only discovery of conversation IDs; never a chat command. */
  readonly listChats?: Effect.Effect<readonly { id: string; name: string }[], Error>
  /** Optional passive session: no archive, model, or chat sends. Notify once connected. */
  listenOnly?(onConnected: () => void): Effect.Effect<void, Error>
  /** Emit only authorized group messages. Drivers may use isNameAddress on the effective command body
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
  summarize(transcript: string, language?: LanguageContext): Effect.Effect<Summary, Error>
  /** Combine summaries of adjacent transcript batches. */
  merge?(summaries: readonly Summary[], language?: LanguageContext): Effect.Effect<Summary, Error>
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
  /** Optional strict semantic interpreter for an addressed request; no history, notes, or IDs are supplied. */
  planIntent?(utterance: string, language?: LanguageContext): Effect.Effect<IntentPlan, Error>
  /** Propose 1-based slots. The host resolves them only against the exact presented notes. */
  pickMemories?(input: MemoryQuery, language?: LanguageContext): Effect.Effect<readonly number[], Error>
}
export type InteractionMode = "mention" | "legacy"
export interface BotOptions extends BotPersona {
  readonly interactionMode?: InteractionMode
  readonly memory?: MemoryStore
  /** Used when no history language is known, including for /help. Defaults to English. */
  readonly defaultLanguage?: string
  readonly maxMessages?: number
  readonly maxMonthMessages?: number
  readonly maxTranscriptChars?: number
}

type Command = { kind: "summary"; window: MessageWindow } | { kind: "ask"; window: MessageWindow; question: string } | { kind: "general"; question: string } | { kind: "usage" }
interface Job {
  message: ChatMessage; command: Command; followup?: AskReplyTarget
  /** Only a plain reply inherits its parent's requested window. */
  inheritWindow?: boolean
  /** A real slash command or name address still works if its pending quoted send fails. */
  independent?: Command
  /** A chat intent may edit a quoted grounded draft but never authorizes reading its archive. */
  dialogueOnly?: true
}
interface AddressedJob { readonly message: ChatMessage; readonly utterance: string; readonly target?: AskReplyTarget }
function referenceFor(job: Job): AskOrigin | undefined {
  const prior = job.followup
  if (!prior || prior.kind === "standalone" || job.inheritWindow) return prior
  if (job.command.kind !== "ask") return
  // New count/date, new evidence scope. Keep what was said, not the old report, focus or citation slots.
  return { kind: "grounded", root: job.message, window: job.command.window, question: job.command.question,
    language: prior.language, turns: prior.turns.map(t => ({ ...t, sources: [] })) }
}
interface ReportReply extends BotReply { readonly standalone?: true; readonly sources?: readonly SourceRef[]; readonly activity?: ActivitySnapshot; readonly language?: string }

const parseCommandText = (text: string, max: number): Command | undefined => {
  if (/^\/help$/i.test(text)) return { kind: "usage" }
  const verb = /^\/(summarize|ask)(?=\s|$)/i.exec(text)
  if (!verb) return
  const argument = text.slice(verb[0].length).trimStart()
  const ask = verb[1]!.toLowerCase() === "ask"
  if (ask && /^-1(?:\s|$)/u.test(argument)) {
    const question = argument.slice(2).trim()
    return question && question.length <= MAX_QUESTION_CHARS ? { kind: "general", question } : { kind: "usage" }
  }
  const parsed = parseWindow(argument, max)
  if (parsed) {
    const { window, rest } = parsed
    if (!ask) {
      if (!rest) return { kind: "summary", window }
    } else if (rest && rest.length <= MAX_QUESTION_CHARS) return { kind: "ask", window, question: rest }
  }
  return { kind: "usage" }
}

// Some adapters also strip a platform-verified mention from commandText. Do not lose an actual public handle in the original.
const addressOf = (name: string | undefined, m: ChatMessage, requireAt: boolean) => {
  const body = commandBody(m)
  const original = addressedText(name, m.text, requireAt)
  if (body === m.text.trim() || (requireAt && original === undefined)) return original
  return addressedText(name, body, requireAt) ?? (original === undefined ? undefined : body)
}

const report = Effect.fn("ChatSummarizer.report")(function*(
  driver: ChatDriver, provider: SummaryProvider, { message, command, dialogueOnly }: Job, followup: AskOrigin | undefined, max: number, monthMax: number, maxChars: number, fallback: string, privateTags: Set<string>, persona: BotPersona, mentionOnly: boolean
): Effect.fn.Return<ReportReply, Error> {
  const anchorMessage = followup && followup.kind !== "standalone" ? followup.root : message
  const usage = () => mentionOnly ? botReply(mentionText(fallback).help(persona.botName!)) : botReply(usageText(max, monthMax, fallback, MAX_QUESTION_CHARS) +
    (persona.botName ? `\n@${persona.botName} 5*5=? · ${persona.botName}, /help` : ""))
  if (command.kind === "usage") return usage()
  if (command.kind === "general" && followup?.kind !== "standalone") {
    const ui = replyText(fallback)
    if (!provider.answerGeneral) return botReply(ui.generalUnsupported)
    const result = yield* provider.answerGeneral(command.question, { language: fallback, ...persona })
    const decoded = yield* Schema.decodeUnknownEffect(GeneralAnswerSchema, { onExcessProperty: "error" })(result)
    if (decoded.status === "unknown") return botReply(ui.generalUnknown)
    if (decoded.status === "refused") return botReply(ui.generalRefused)
    const answer = decoded.answer.trim()
    if (!answer || answer.length > MAX_QUESTION_CHARS) return botReply(ui.generalFailed)
    return { ...botReply(answer, provider.planFollowUp && provider.verifyFollowUp ? "answer" : null), standalone: true, language: fallback }
  }
  const identity = persona.botName ? { botName: persona.botName } : {}
  const snapshot = followup && followup.kind !== "standalone" ? followup.activity : undefined
  let plan: FollowUpPlan | undefined
  if ((command.kind === "ask" || command.kind === "general") && followup && provider.planFollowUp) {
    const input = prepareFollowUpInput(followup, message, command.question, maxChars)
    const language = followup.language
    if (input) {
      plan = yield* Effect.suspend(() => provider.planFollowUp!(input, { language, ...persona })).pipe(
        Effect.flatMap(decodeFollowUpPlan), Effect.catch(() => Effect.succeed(undefined)))
      if (plan?.kind === "reuse" && !input.priorVerifiedSourcesAvailable) return botReply(replyText(language).unconfirmed)
      if ((plan?.kind === "context" || plan?.kind === "clarify") && provider.verifyFollowUp) {
        const answer = omitInventedOrdinals(plan.answer.trim(), snapshot?.rows.map(r => ({ speaker:r.label, speakerKey:String(r.rank) })) ?? [])
        const focus = plan.focus
        const check: FollowUpVerification = { kind: plan.kind, question: command.question, answer, dialogue: input.dialogue, ...(focus === undefined ? {} : { focus }) }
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
  if (command.kind === "general" || dialogueOnly) return botReply(replyText(fallback).unconfirmed)
  const selectedWindow = command.window, before = anchorMessage.timestamp
  const anchor = DateTime.make(before)
  if (Option.isNone(anchor)) return usage()
  const activity = command.kind !== "ask" ? undefined : plan?.kind === "activity"
    ? { topics: plan.topics, top: plan.top }
    : followup ? undefined : activityIntent(command.question)
  const since = selectedWindow.kind === "time" ? timeSince(anchor.value, selectedWindow) : undefined
  if (selectedWindow.kind === "time" && since === undefined) return usage()
  if (command.kind === "ask" && !provider.answer && !provider.windowReasoner && !activity) return botReply(replyText(fallback).unsupported)
  // One extra eligible row distinguishes an exactly-full time range from an oversized one.
  const limit = selectedWindow.kind === "count" ? selectedWindow.count : monthMax + 1
  const page = yield* driver.history(anchorMessage, { limit, since })
  const unique = new Map<string, ChatMessage>()
  for (const item of page.messages) {
    const body = commandBody(item)
    if (isChatCommand(body) || addressOf(persona.botName, item, mentionOnly) !== undefined || item.isDirect || item.chatId !== anchorMessage.chatId || item.threadId !== anchorMessage.threadId || item.id === anchorMessage.id ||
        item.fromSelf || item.selfOrigin === "bot" || !item.text.trim() || Option.isNone(DateTime.make(item.timestamp)) ||
        item.timestamp > before || (item.timestamp === before && !(item.sequence !== undefined &&
          anchorMessage.sequence !== undefined && item.sequence < anchorMessage.sequence)) || (since !== undefined && item.timestamp < since)) continue
    unique.set(item.id, item)
  }
  const eligibleLimit = selectedWindow.kind === "time" ? monthMax : limit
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
  // With a model-led provider the old leaderboard recognizer may offer a report, not decide the task.
  // A named request is not a request for a leaderboard, even with a summary-only plugin.
  const legacyNames = groupReport && !reasoner && !followup && command.kind === "ask"
    ? matchParticipants(command.question, eligible) : undefined
  if (groupReport && ((!reasoner && !legacyNames?.hints.length && !legacyNames?.ambiguous) || (snapshot && plan?.kind === "activity"))) {
    const report = yield* groupReport.render()
    return { ...report, language, text: timeTruncated ? `${ui.limitedHistory(eligible.length)}\n${report.text}` : report.text }
  }
  const records = eligible.map(m => {
    const senderHash = senderHashOf(m)
    return { time: DateTime.formatIso(DateTime.makeUnsafe(m.timestamp)), speaker: m.speaker, text: m.text, ...(senderHash && { senderHash }) }
  })
  if (command.kind === "ask") {
    const prepared = prepareQuestion(command.question, message, records, eligible, MAX_QUESTION_CHARS, followup, plan)
    const { ambiguous, prior } = prepared
    const requesterSenderHash = followup ? undefined : senderHashOf(message)
    const windowEnd = DateTime.formatIso(anchor.value)
    const windowScope: WindowScope | undefined = reasoner ? { window: selectedWindow, end: windowEnd,
      ...(since !== undefined && { start: DateTime.formatIso(DateTime.makeUnsafe(since)) }),
      available: records.length, complete: page.complete && !timeTruncated } : undefined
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
    }, input, { kind: selectedWindow.kind, max, handle: mentionOnly ? persona.botName : undefined, next: timeTruncated ? undefined : largerWindow(selectedWindow, max, anchor.value) }, maxChars, language, prior).pipe(
      Effect.map(reply => ({ ...reply, language, sources: sourceRefs(reply.sourcePositions ?? [], eligible),
        text: coverage && reply.text !== ui.refused && reply.text !== ui.askFailed ? `${coverage} ${reply.text}` : reply.text })),
      Effect.catch(() => Effect.succeed(botReply(ui.askFailed)))
    )
  }

  const format = (summary: Summary | null) => Effect.try(() => {
    const report: SummaryReport = {
      language, window: selectedWindow.kind === "count" ? { kind: "count", requestedCount: limit, before } : { kind: "time", before, since: since! },
      included: eligible.length, coverage: { complete: page.complete && !timeTruncated,
        note: timeTruncated ? ui.limitedHistory(eligible.length) : page.coverage ?? (page.complete ? "" : "Only available history was included.") },
      ...(timeTruncated ? { truncated: { limit: monthMax } } : {}), summary
    }
    const result = driver.formatSummary ? driver.formatSummary(report) : renderSummary(report)
    if (typeof result !== "string" || !result.trim()) throw new Error("Empty summary format")
    return omitInventedOrdinals(result, eligible)
  })
  const rendered = records.length ? summarizeRecords(records, provider, maxChars, writing).pipe(
    Effect.flatMap(summary => summary === undefined ? Effect.succeed(ui.summaryTooLarge) : format(summary))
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
  const mode = options.interactionMode ?? (botName && provider.planIntent ? "mention" : "legacy")
  if (mode !== "mention" && mode !== "legacy") return yield* Effect.fail(new Error("Unknown interaction mode"))
  const mentionOnly = mode === "mention"
  if (mentionOnly && !botName) return yield* Effect.fail(new Error("Mention mode requires AI_BOT_NAME"))
  const address = (text: string) => addressedText(botName, text, mentionOnly)
  const jobs = yield* Queue.make<Job | AddressedJob, Cause.Done>({ capacity: 32, strategy: "dropping" })
  const seen = new Set<string>()
  const replies = new AskReplies()
  const feed = driver.run(message => {
    if (message.historical !== false || message.isDirect !== false ||
        !(message.fromSelf === false && message.selfOrigin === undefined || message.fromSelf === true && message.selfOrigin === "operator")) return
    const key = JSON.stringify([message.chatId, message.threadId, message.id])
    if (seen.has(key)) return
    const rawText = commandBody(message)
    const target = message.replyToId ? replies.lookup(message.chatId, message.threadId, message.replyToId) : undefined
    const addressed = addressOf(botName, message, mentionOnly)
    const enqueue = (job: Job | AddressedJob) => {
      if (!Queue.offerUnsafe(jobs, job)) return
      seen.add(key)
      if (seen.size > 4096) seen.delete(seen.values().next().value!)
    }
    if (mentionOnly) {
      if (addressed === undefined) {
        if (!target) return
        if (rawText.startsWith("/")) {
          // A quoted revision is not an independent command. If the parent's send fails, drop it.
          const command = parseCommandText(rawText, max)
          if (command && (command.kind === "ask" || (command.kind === "general" && target.kind === "standalone")) &&
              !asksBotIdentity(command.question, botName)) enqueue({ message, command, followup: target })
          return
        }
      } else if (!addressed.startsWith("/")) {
        if (isChatCommand(addressed)) return // a command directed to someone else
        if (!addressed || addressed.length > MAX_QUESTION_CHARS) enqueue({ message, command: { kind: "usage" } })
        else if (!asksBotIdentity(addressed, botName)) enqueue({ message, utterance: addressed, target })
        return
      }
    }
    let independent = parseCommandText(mentionOnly ? addressed ?? rawText : rawText, max), command = independent, inheritWindow = false
    if (!command) {
      if (rawText.startsWith("/")) return
      const text = addressed ?? rawText
      if (addressed !== undefined && text.startsWith("/")) independent = command = parseCommandText(text, max) ?? { kind: "usage" }
      else if (isChatCommand(text)) return
      else if (!text || text.length > MAX_QUESTION_CHARS) {
        if (addressed === undefined) return
        independent = command = { kind: "usage" }
      } else {
        if (addressed !== undefined) independent = { kind: "general", question: text }
        if (target && target.kind !== "standalone") {
          inheritWindow = true
          command = { kind: "ask", window: target.window, question: text }
        } else if (target) command = { kind: "general", question: text }
        else command = independent
      }
    }
    if (!command) return
    if ((command.kind === "general" || command.kind === "ask") && asksBotIdentity(command.question, botName)) return
    // Exact -1 never inherits transcript-derived text; an explicit count can reference either kind.
    const followup = command.kind === "ask" || (command.kind === "general" && target?.kind === "standalone") ? target : undefined
    enqueue({ message, command, followup, inheritWindow, independent })
  }, (chat, thread, id) => replies.lookup(chat, thread, id) !== undefined,
    botName ? text => address(text) !== undefined : undefined).pipe(Effect.tap(() => Queue.end(jobs)))

  const handleCommand = (queued: Job) => {
    let job = queued
    if (queued.followup && !replies.confirmed(queued.followup)) {
      if (!queued.independent) return Effect.void
      job = { message: queued.message, command: queued.independent }
    }
    const branch = referenceFor(job)
    const fallback = job.followup?.language ?? (job.command.kind === "ask" || job.command.kind === "general" ? questionLanguage(job.command.question, defaultLanguage) : defaultLanguage)
    // The branch can answer without a history read. Protect its exact tags until *this* send,
    // independently of other traffic, driver caches or whether this outcome registers a new turn.
    const privateTags = new Set<string>()
    const groundedActivity = job.followup && job.followup.kind !== "standalone" ? job.followup.activity : undefined
    for (const value of [senderHashOf(job.message), ...(groundedActivity?.rows.map(r => r.senderHash) ?? []),
      ...(job.followup?.turns.map(t => t.authorSenderHash) ?? [])]) {
      const hash = canonicalHash(value); if (hash) privateTags.add(hash)
    }
    return report(driver, provider, job, branch, max, monthMax, maxChars, fallback, privateTags, persona, mentionOnly).pipe(
      Effect.catch(() => {
        const ui = replyText(fallback)
        return Effect.succeed(botReply(job.command.kind === "general" ? ui.generalFailed : job.command.kind === "ask" ? ui.askFailed : ui.summaryFailed))
      }),
      // Do not retry sends blindly: a rejected send may already have reached the chat.
      Effect.flatMap((reply: ReportReply) => {
        const text = privateTags.size ? redactSenderHashes(reply.text, h => privateTags.has(h)) : reply.text
        if ((job.command.kind === "general" || reply.standalone) && assertsBotIdentity(text)) return Effect.void
        if (reply.followUp === null) return replies.send(driver, job.message, text)
        const language = reply.language ?? fallback
        if (reply.standalone && (job.command.kind === "general" || job.command.kind === "ask")) {
          const prior = branch?.kind === "standalone" ? branch.turns : []
          return replies.send(driver, job.message, text, { kind: "standalone", language,
            turns: appendStandaloneTurn(prior, job.command.question, text) })
        }
        if (job.command.kind !== "ask") return replies.send(driver, job.message, text)
        const origin = branch && branch.kind !== "standalone" ? branch : undefined
        return replies.send(driver, job.message, text, { kind: "grounded", root: origin?.root ?? job.message,
          window: job.command.window, question: origin?.question ?? job.command.question, language,
          turns: appendTurn(branch?.turns ?? [], job.message, job.command.question, text, reply.sources ?? []),
          activity: reply.activity ?? origin?.activity })
      })
    )
  }

  const handleAddress = Effect.fnUntraced(function*(job: AddressedJob) {
    const { message, utterance } = job
    const language = job.target && replies.confirmed(job.target) ? job.target.language : questionLanguage(utterance, defaultLanguage)
    const action = yield* addressedAction({ planner: provider, memory: options.memory, identity: driver.memoryIdentity && (r => driver.memoryIdentity!(r)) },
      message, utterance, { language, botName }, max, maxChars).pipe(
      Effect.catch(() => Effect.succeed({ kind: "reply" as const, text: mentionText(language).failed })))
    if (action.kind === "reply") {
      const sender = senderHashOf(message)
      return yield* replies.send(driver, message, sender ? redactSenderHashes(action.text, h => h === sender) : action.text)
    }
    if (action.kind === "summary") return yield* handleCommand({ message, command: { kind: "summary", window: action.window } })
    // Recheck after classification: an expired quote must not swallow an independently addressed request.
    const target = job.target && replies.confirmed(job.target) ? job.target : undefined
    if (action.kind === "chat") {
      if (target && target.kind !== "standalone" && provider.planFollowUp && provider.verifyFollowUp) {
        return yield* handleCommand({ message, command: { kind: "ask", question: utterance, window: target.window }, followup: target, inheritWindow: true, dialogueOnly: true })
      }
      return yield* handleCommand({ message, command: { kind: "general", question: utterance }, followup: target?.kind === "standalone" ? target : undefined })
    }
    const inherit = !action.explicitWindow && target && target.kind !== "standalone" ? target : undefined
    return yield* handleCommand({ message, command: { kind: "ask", window: inherit?.window ?? action.window, question: utterance }, followup: target, inheritWindow: !!inherit })
  })
  const work = Stream.runForEach(Stream.fromQueue(jobs), queued =>
    ("utterance" in queued ? handleAddress(queued) : handleCommand(queued)).pipe(Effect.catch(() => Effect.logWarning("Could not deliver a chat reply"))))
  // Finite feeds drain on success. A disconnect error or interruption cancels both sides.
  yield* Effect.all([feed, work], { concurrency: 2, discard: true })
})
