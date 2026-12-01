import { Cause, Effect, Queue, Schema, Stream } from "effect"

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
  /** Keep running while connected. Stop emitting and release the session when interrupted. */
  run(onMessage: (message: ChatMessage) => void): Effect.Effect<void, Error>
  history(request: ChatMessage, query: HistoryQuery): Effect.Effect<HistoryPage, Error>
  reply(request: ChatMessage, text: string): Effect.Effect<void, Error>
}
export interface SummaryProvider {
  /** JSON array of chronological { time, speaker, text } records; no platform credentials or routing IDs. */
  summarize(transcript: string): Effect.Effect<Summary, Error>
  /** Combine summaries of adjacent transcript batches. */
  merge?(summaries: readonly Summary[]): Effect.Effect<Summary, Error>
}
export interface BotOptions {
  readonly maxMessages?: number
  readonly maxMonthMessages?: number
  readonly maxTranscriptChars?: number
}

type Command = { kind: "count"; count: number } | { kind: "month" } | { kind: "usage" }
interface Job { message: ChatMessage; command: Command }
const parseCommand = (message: ChatMessage, max: number): Command | undefined => {
  if (message.fromSelf || message.historical || (!message.isDirect && !message.mentionsSelf)) return
  const text = (message.mentionsSelf ? message.commandText ?? message.text : message.text).trim()
  if (!/^\/summarize(?:\s|$)/i.test(text)) return
  const arg = /^\/summarize\s+(\S+)$/i.exec(text)?.[1]?.toLowerCase()
  if (arg === "1month") return { kind: "month" }
  if (arg && /^\d+$/.test(arg)) {
    const count = Number(arg)
    if (Number.isSafeInteger(count) && count > 0 && count <= max) return { kind: "count", count }
  }
  return { kind: "usage" }
}

const previousMonth = (timestamp: number): number => {
  const date = new Date(timestamp)
  const day = date.getUTCDate()
  // Day 0 of this month is the last day of the previous month; this preserves UTC time of day.
  date.setUTCDate(0)
  date.setUTCDate(Math.min(day, date.getUTCDate()))
  return date.getTime()
}

const smallerRange = "That window is too large to summarize safely. Try /summarize with a smaller message count."
const serviceFailure = "I couldn't retrieve or summarize these messages. Check the service configuration and try again."

const report = Effect.fn("ChatSummarizer.report")(function*(
  driver: ChatDriver, provider: SummaryProvider, { message, command }: Job, max: number, monthMax: number, maxChars: number
) {
  if (command.kind === "usage") return `Usage: /summarize <1-${max}|1month>. In groups, mention this account.`
  const before = message.timestamp
  const since = command.kind === "month" ? previousMonth(before) : undefined
  // One extra eligible row distinguishes an exactly-full month from an oversized month.
  const limit = command.kind === "count" ? command.count : monthMax + 1
  const page = yield* driver.history(message, { limit, since })
  const unique = new Map<string, ChatMessage>()
  for (const item of page.messages) {
    if (item.chatId !== message.chatId || item.threadId !== message.threadId || item.id === message.id ||
        item.fromSelf || !item.text.trim() || !Number.isFinite(item.timestamp) ||
        item.timestamp > before || (item.timestamp === before && !(item.sequence !== undefined &&
          message.sequence !== undefined && item.sequence < message.sequence)) || (since !== undefined && item.timestamp < since)) continue
    unique.set(item.id, item)
  }
  if (command.kind === "month" && unique.size > monthMax) return smallerRange
  const eligible = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-limit)
  const requested = since === undefined ? `last ${limit} eligible messages before ${new Date(before).toISOString()}` :
    `${new Date(since).toISOString()} through ${new Date(before).toISOString()} (end exclusive)`
  const coverage = { complete: page.complete, note: page.coverage ?? (page.complete ? "" : "Only available history was included.") }
  const window = { requested, included: eligible.length }
  if (!eligible.length) return JSON.stringify({ window, coverage, summary: null })
  const records = eligible.map(({ timestamp, speaker, text }) => ({ time: new Date(timestamp).toISOString(), speaker, text }))
  const encoded = records.map((record) => JSON.stringify(record))
  const batches: string[] = []
  let batch: string[] = []
  let batchChars = 2
  for (const record of encoded) {
    const nextChars = batchChars + record.length + (batch.length ? 1 : 0)
    if (nextChars > maxChars) {
      if (!batch.length) return smallerRange
      batches.push(`[${batch.join(",")}]`)
      batch = []
      batchChars = 2
      if (record.length + 2 > maxChars) return smallerRange
    }
    batch.push(record)
    batchChars += record.length + (batch.length > 1 ? 1 : 0)
  }
  if (batch.length) batches.push(`[${batch.join(",")}]`)
  if (batches.length > 16) return smallerRange
  if (batches.length === 1) {
    const summary = yield* provider.summarize(batches[0]!)
    return JSON.stringify({ window, coverage, summary })
  }
  if (!provider.merge) return smallerRange
  let summaries: Summary[] = []
  for (const transcript of batches) summaries.push(yield* provider.summarize(transcript))
  let calls = batches.length
  while (summaries.length > 1) {
    const groups: Summary[][] = []
    let group: Summary[] = []
    for (const summary of summaries) {
      const candidate = [...group, summary]
      if (JSON.stringify(candidate).length > maxChars) {
        if (group.length < 2) return smallerRange
        groups.push(group)
        group = [summary]
        if (JSON.stringify(group).length > maxChars) return smallerRange
      } else group = candidate
    }
    if (group.length) groups.push(group)
    if (groups.length === summaries.length || calls + groups.length > 16) return smallerRange
    const merged: Summary[] = []
    for (const items of groups) merged.push(yield* provider.merge(items))
    calls += groups.length
    summaries = merged
  }
  return JSON.stringify({ window, coverage, summary: summaries[0] })
})

export const runBot = Effect.fn("ChatSummarizer.run")(function*(driver: ChatDriver, provider: SummaryProvider, options: BotOptions = {}) {
  const max = options.maxMessages ?? 500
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
      Effect.catch(() => Effect.succeed(serviceFailure)),
      // Do not retry sends blindly: a rejected send may already have reached the chat.
      Effect.flatMap((text) => driver.reply(job.message, text)),
      Effect.catch(() => Effect.logWarning("Could not deliver a chat summary reply"))
    ))
  // Finite feeds drain on success. A disconnect error or interruption cancels both sides.
  yield* Effect.all([feed, work], { concurrency: 2, discard: true })
})
