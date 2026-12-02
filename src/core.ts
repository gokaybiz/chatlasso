import { Cause, DateTime, Effect, Option, Queue, Schema, Stream } from "effect"
import { summarizeRecords } from "./summary-batches.js"
import { largerWindow, parseWindow, timeSince, type MessageWindow } from "./windows.js"
import { answerQuestion, MAX_QUESTION_CHARS, type Answer, type AnswerInput, type AnswerVerification } from "./questions.js"
export { AnswerSchema, type Answer, type AnswerInput, type AnswerVerification } from "./questions.js"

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
  /** UTC epoch milliseconds, not seconds. */
  readonly timestamp: number
  /** Optional per-chat tie-breaker when platform timestamps have coarse resolution. */
  readonly sequence?: number
  readonly speaker: string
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
}
export interface SummaryProvider {
  /** JSON array of chronological { time, speaker, text } records; no platform credentials or routing IDs. */
  summarize(transcript: string): Effect.Effect<Summary, Error>
  /** Combine summaries of adjacent transcript batches. */
  merge?(summaries: readonly Summary[]): Effect.Effect<Summary, Error>
  /** Optional grounded answer over the exact supplied chronological records. */
  answer?(input: AnswerInput): Effect.Effect<Answer, Error>
  /** Certify that the cited messages directly support the proposed answer. Without this, only an exact whole-message quote can be posted. */
  verifyAnswer?(check: AnswerVerification): Effect.Effect<boolean, Error>
}
export interface BotOptions {
  readonly maxMessages?: number
  readonly maxMonthMessages?: number
  readonly maxTranscriptChars?: number
}

type Command = { kind: "summary"; window: MessageWindow } | { kind: "ask"; window: MessageWindow; question: string } | { kind: "usage" }
interface Job { message: ChatMessage; command: Command }

const parseCommand = (message: ChatMessage, max: number): Command | undefined => {
  if (message.historical || message.isDirect || message.selfOrigin === "bot" || (message.fromSelf && message.selfOrigin !== "operator")) return
  const text = (message.mentionsSelf ? message.commandText ?? message.text : message.text).trim()
  if (/^\/help$/i.test(text)) return { kind: "usage" }
  const verb = /^\/(summarize|ask)(?=\s|$)/i.exec(text)
  if (!verb) return
  const parsed = parseWindow(text.slice(verb[0].length).trimStart(), max)
  if (parsed) {
    const { window, rest } = parsed
    if (verb[1]!.toLowerCase() === "summarize") {
      if (!rest) return { kind: "summary", window }
    } else if (rest && rest.length <= MAX_QUESTION_CHARS) return { kind: "ask", window, question: rest }
  }
  return { kind: "usage" }
}

const smallerRange = "That window is too large to summarize safely. Try a smaller message count or time range."
const serviceFailure = "I couldn't retrieve or summarize these messages. Check the service configuration and try again."

const usageText = (max: number, timeMax: number) => [
  `Usage: /summarize <count 1-${max} | amount unit>`,
  `/ask <count 1-${max} | amount unit> <question up to ${MAX_QUESTION_CHARS} characters>`,
  `/summarize ${Math.min(50, max)} — summarize the most recent messages.`,
  `/ask ${Math.min(50, max)} Did we agree on a date? — ask about recent messages.`,
  "/summarize 1month or /summarize 3 months; /ask 1year Ne oldu? — UTC ranges (compact units also work).",
  `Time units: seconds, minutes, hours, days, weeks, months, years. Time ranges include up to ${timeMax} available messages.`,
  "Send the command in an allowed group. Mentioning the bot is optional. Direct messages are ignored."
].join("\n")

const report = Effect.fn("ChatSummarizer.report")(function*(
  driver: ChatDriver, provider: SummaryProvider, { message, command }: Job, max: number, monthMax: number, maxChars: number
) {
  if (command.kind === "usage") return usageText(max, monthMax)
  const before = message.timestamp
  const anchor = DateTime.make(before)
  if (Option.isNone(anchor)) return usageText(max, monthMax)
  const selectedWindow = command.window
  const since = selectedWindow.kind === "time" ? timeSince(anchor.value, selectedWindow) : undefined
  if (selectedWindow.kind === "time" && since === undefined) return usageText(max, monthMax)
  if (command.kind === "ask" && !provider.answer) return "Question answering is not supported by this summary provider."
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
  if (since !== undefined && unique.size > monthMax) return command.kind === "ask"
    ? "That question window is too large to check safely. Try /ask with a shorter time range." : smallerRange
  const eligible = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-limit)
  const records = eligible.map(({ timestamp, speaker, text }) => ({ time: DateTime.formatIso(DateTime.makeUnsafe(timestamp)), speaker, text }))
  if (command.kind === "ask") return yield* answerQuestion(
    input => provider.answer!(input), { question: command.question, messages: records },
    { kind: selectedWindow.kind, max, next: largerWindow(selectedWindow, max, anchor.value) }, maxChars, provider.verifyAnswer?.bind(provider))
  const end = DateTime.formatIso(anchor.value)
  const requested = since === undefined ? `last ${limit} eligible messages before ${end}` :
    `${DateTime.formatIso(DateTime.makeUnsafe(since))} through ${end} (end exclusive)`
  const coverage = { complete: page.complete, note: page.coverage ?? (page.complete ? "" : "Only available history was included.") }
  const window = { requested, included: eligible.length }
  if (!eligible.length) return JSON.stringify({ window, coverage, summary: null })
  const summary = yield* summarizeRecords(records, provider, maxChars)
  return summary === undefined ? smallerRange : JSON.stringify({ window, coverage, summary })
})

export const runBot = Effect.fn("ChatSummarizer.run")(function*(driver: ChatDriver, provider: SummaryProvider, options: BotOptions = {}) {
  const max = options.maxMessages ?? 900
  const monthMax = options.maxMonthMessages ?? 5_000
  const maxChars = options.maxTranscriptChars ?? 60_000
  if (!Number.isSafeInteger(max) || max < 1 || max >= Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(monthMax) || monthMax < 1 || monthMax >= Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(maxChars) || maxChars < 3) {
    return yield* Effect.fail(new Error("Bot limits must be positive safe integers"))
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

  const work = Stream.runForEach(Stream.fromQueue(jobs), (job) =>
    report(driver, provider, job, max, monthMax, maxChars).pipe(
      Effect.catch(() => Effect.succeed(job.command.kind === "ask" ? "I couldn't check these messages for an answer. Please try again." : serviceFailure)),
      // Do not retry sends blindly: a rejected send may already have reached the chat.
      Effect.flatMap((text) => driver.reply(job.message, text)),
      Effect.catch(() => Effect.logWarning("Could not deliver a chat summary reply"))
    ))
  // Finite feeds drain on success. A disconnect error or interruption cancels both sides.
  yield* Effect.all([feed, work], { concurrency: 2, discard: true })
})
