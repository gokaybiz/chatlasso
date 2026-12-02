import { Cause, DateTime, Effect, Option, Queue, Schema, Stream } from "effect"
import { matchParticipants } from "./participants.js"
import { summarizeRecords } from "./summary-batches.js"
import { largerWindow, MAX_MESSAGES, parseWindow, timeSince, type MessageWindow } from "./windows.js"
import { withReplyLinks } from "./question-context.js"
import { answerQuestion, GeneralAnswerSchema, MAX_QUESTION_CHARS, type Answer, type AnswerInput, type AnswerVerification, type EvidenceSelection, type GeneralAnswer } from "./questions.js"
import { languageCode, questionLanguage, selectLanguage, type LanguageContext } from "./language.js"
export type { ParticipantHint } from "./participants.js"
export type { LanguageContext, ReplyLanguage } from "./language.js"
import { renderSummary, type SummaryReport } from "./report.js"
import { replyText, usageText } from "./reply-text.js"
export type { SummaryReport } from "./report.js"
export { AnswerSchema, GeneralAnswerSchema, type Answer, type AnswerInput, type AnswerVerification, type EvidenceSelection, type GeneralAnswer } from "./questions.js"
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
  /** Attribution label. Drivers can include a stable, conversation-local disambiguator; never a routing ID. */
  readonly speaker: string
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
  /** Emit only authorized group messages; keep running while connected and stop emitting/release on interruption. */
  run(onMessage: (message: ChatMessage) => void): Effect.Effect<void, Error>
  history(request: ChatMessage, query: HistoryQuery): Effect.Effect<HistoryPage, Error>
  reply(request: ChatMessage, text: string): Effect.Effect<void, Error>
  /** Optional synchronous presentation hook; default delivery is readable plain text. */
  formatSummary?(report: SummaryReport): string
}
export interface SummaryProvider {
  /** JSON array of chronological { time, speaker, text } records; no platform credentials or routing IDs. */
  summarize(transcript: string, language?: LanguageContext): Effect.Effect<Summary, Error>
  /** Combine summaries of adjacent transcript batches. */
  merge?(summaries: readonly Summary[], language?: LanguageContext): Effect.Effect<Summary, Error>
  /** Optional tool-free selection of original records for a bounded final answer. */
  selectEvidence?(input: AnswerInput, language?: LanguageContext): Effect.Effect<EvidenceSelection, Error>
  /** Optional grounded answer over the exact supplied chronological records. */
  answer?(input: AnswerInput, language?: LanguageContext): Effect.Effect<Answer, Error>
  /** Certify that the cited messages directly support the proposed answer. Without this, only an exact whole-message quote can be posted. */
  verifyAnswer?(check: AnswerVerification, language?: LanguageContext): Effect.Effect<boolean, Error>
  /** Optional standalone informational answer; receives no chat transcript or identifiers. */
  answerGeneral?(question: string, language?: LanguageContext): Effect.Effect<GeneralAnswer, Error>
}
export interface BotOptions {
  /** Used when no history language is known, including for /help. Defaults to English. */
  readonly defaultLanguage?: string
  readonly maxMessages?: number
  readonly maxMonthMessages?: number
  readonly maxTranscriptChars?: number
}

type Command = { kind: "summary"; window: MessageWindow } | { kind: "ask"; window: MessageWindow; question: string } | { kind: "general"; question: string } | { kind: "usage" }
interface Job { message: ChatMessage; command: Command }

const parseCommand = (message: ChatMessage, max: number): Command | undefined => {
  if (message.historical || message.isDirect || message.selfOrigin === "bot" || (message.fromSelf && message.selfOrigin !== "operator")) return
  const text = (message.mentionsSelf ? message.commandText ?? message.text : message.text).trim()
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

const report = Effect.fn("ChatSummarizer.report")(function*(
  driver: ChatDriver, provider: SummaryProvider, { message, command }: Job, max: number, monthMax: number, maxChars: number, fallback: string
) {
  if (command.kind === "usage") return usageText(max, monthMax, fallback, MAX_QUESTION_CHARS)
  if (command.kind === "general") {
    const ui = replyText(fallback)
    if (!provider.answerGeneral) return ui.generalUnsupported
    const result = yield* provider.answerGeneral(command.question, { language: fallback })
    const decoded = yield* Schema.decodeUnknownEffect(GeneralAnswerSchema, { onExcessProperty: "error" })(result)
    if (decoded.status === "unknown") return ui.generalUnknown
    if (decoded.status === "refused") return ui.generalRefused
    const answer = decoded.answer.trim()
    return answer && answer.length <= MAX_QUESTION_CHARS ? answer : ui.generalFailed
  }
  const before = message.timestamp
  const anchor = DateTime.make(before)
  if (Option.isNone(anchor)) return usageText(max, monthMax, fallback, MAX_QUESTION_CHARS)
  const selectedWindow = command.window
  const since = selectedWindow.kind === "time" ? timeSince(anchor.value, selectedWindow) : undefined
  if (selectedWindow.kind === "time" && since === undefined) return usageText(max, monthMax, fallback, MAX_QUESTION_CHARS)
  if (command.kind === "ask" && !provider.answer) return replyText(fallback).unsupported
  // One extra eligible row distinguishes an exactly-full time range from an oversized one.
  const limit = selectedWindow.kind === "count" ? selectedWindow.count : monthMax + 1
  const page = yield* driver.history(message, { limit, since })
  const unique = new Map<string, ChatMessage>()
  for (const item of page.messages) {
    if (item.isDirect || item.chatId !== message.chatId || item.threadId !== message.threadId || item.id === message.id ||
        item.fromSelf || item.selfOrigin === "bot" || !item.text.trim() || Option.isNone(DateTime.make(item.timestamp)) ||
        item.timestamp > before || (item.timestamp === before && !(item.sequence !== undefined &&
          message.sequence !== undefined && item.sequence < message.sequence)) || (since !== undefined && item.timestamp < since)) continue
    unique.set(item.id, item)
  }
  const eligibleLimit = selectedWindow.kind === "time" ? monthMax : limit
  const eligible = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-eligibleLimit)
  const language = selectLanguage(eligible.map(item => item.text), fallback), context = { language }
  const ui = replyText(language)
  const timeTruncated = since !== undefined && unique.size > monthMax
  const records = eligible.map(({ timestamp, speaker, text }) => ({ time: DateTime.formatIso(DateTime.makeUnsafe(timestamp)), speaker, text }))
  if (command.kind === "ask") {
    const participants = matchParticipants(command.question, eligible)
    if (participants.ambiguous) return ui.whichPerson(participants.ambiguous)
    const coverage = timeTruncated ? ui.limitedHistory(records.length) : !page.complete ? ui.incompleteHistory : ""
    return yield* answerQuestion({
      answer: input => provider.answer!(input, context),
      verify: provider.verifyAnswer ? check => provider.verifyAnswer!(check, context) : undefined,
      select: provider.selectEvidence ? input => provider.selectEvidence!(input, context) : undefined
    }, { question: command.question, messages: withReplyLinks(records, eligible), ...(participants.hints.length ? { participantHints: participants.hints } : {}) },
    { kind: selectedWindow.kind, max, next: timeTruncated ? undefined : largerWindow(selectedWindow, max, anchor.value) }, maxChars, language).pipe(
      Effect.map(text => coverage && text !== ui.refused && text !== ui.askFailed ? `${coverage} ${text}` : text),
      Effect.catch(() => Effect.succeed(ui.askFailed))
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
    return result
  })
  const rendered = records.length ? summarizeRecords(records, provider, maxChars, context).pipe(
    Effect.flatMap(summary => summary === undefined ? Effect.succeed(ui.summaryTooLarge) : format(summary))
  ) : format(null)
  return yield* rendered.pipe(Effect.catch(() => Effect.succeed(ui.summaryFailed)))
})

export const runBot = Effect.fn("ChatSummarizer.run")(function*(driver: ChatDriver, provider: SummaryProvider, options: BotOptions = {}) {
  const defaultLanguage = languageCode(options.defaultLanguage ?? "en")
  if (!defaultLanguage) return yield* Effect.fail(new Error("Expected a language code such as en or tr"))
  const max = options.maxMessages ?? MAX_MESSAGES
  const monthMax = options.maxMonthMessages ?? MAX_MESSAGES
  const maxChars = options.maxTranscriptChars ?? 60_000
  if (!Number.isSafeInteger(max) || max < 1 || max > MAX_MESSAGES || !Number.isSafeInteger(monthMax) || monthMax < 1 || monthMax > MAX_MESSAGES || !Number.isSafeInteger(maxChars) || maxChars < 3) {
    return yield* Effect.fail(new Error(`Message limits must be between 1 and ${MAX_MESSAGES}; transcript limit must be at least 3`))
  }
  const jobs = yield* Queue.make<Job, Cause.Done>({ capacity: 32, strategy: "dropping" })
  const seen = new Set<string>()
  const feed = driver.run((message) => {
    const command = parseCommand(message, max)
    if (!command) return
    const key = JSON.stringify([message.chatId, message.threadId, message.id])
    if (seen.has(key) || !Queue.offerUnsafe(jobs, { message, command })) return
    seen.add(key)
    if (seen.size > 4096) seen.delete(seen.values().next().value!)
  }).pipe(Effect.tap(() => Queue.end(jobs)))

  const work = Stream.runForEach(Stream.fromQueue(jobs), (job) => {
    const fallback = job.command.kind === "ask" || job.command.kind === "general" ? questionLanguage(job.command.question, defaultLanguage) : defaultLanguage
    return report(driver, provider, job, max, monthMax, maxChars, fallback).pipe(
      Effect.catch(() => {
        const ui = replyText(fallback)
        return Effect.succeed(job.command.kind === "general" ? ui.generalFailed : job.command.kind === "ask" ? ui.askFailed : ui.summaryFailed)
      }),
      // Do not retry sends blindly: a rejected send may already have reached the chat.
      Effect.flatMap((text) => driver.reply(job.message, text)),
      Effect.catch(() => Effect.logWarning("Could not deliver a chat summary reply"))
    )
  })
  // Finite feeds drain on success. A disconnect error or interruption cancels both sides.
  yield* Effect.all([feed, work], { concurrency: 2, discard: true })
})
