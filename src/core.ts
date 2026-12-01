import { Effect, Schema } from "effect"

export const SummarySchema = Schema.Struct({
  participants: Schema.Array(Schema.Struct({ speaker: Schema.String, contributions: Schema.Array(Schema.String) })),
  events: Schema.Array(Schema.String),
  discussions: Schema.Array(Schema.Struct({ topic: Schema.String, points: Schema.Array(Schema.String), agreement: Schema.String, disagreementOrUncertainty: Schema.String }))
})
export type Summary = typeof SummarySchema.Type

export interface ChatMessage {
  readonly chatId: string
  readonly threadId: string
  readonly id: string
  readonly timestamp: number
  readonly speaker: string
  readonly text: string
  readonly fromSelf: boolean
  readonly isDirect: boolean
  /** True only when the platform's native mention metadata targets this account. */
  readonly mentionsSelf: boolean
  /** Adapter-extracted exact self mention token; removed only after verification. */
  readonly selfMentionToken?: string
  readonly historical: boolean
}
export interface HistoryPage { readonly messages: readonly ChatMessage[]; readonly complete: boolean; readonly coverage?: string }
export interface ChatDriver {
  run(onMessage: (message: ChatMessage) => void): Effect.Effect<void, Error>
  history(chatId: string, threadId: string, before: number, limit: number): Effect.Effect<HistoryPage, Error>
  reply(chatId: string, quotedMessageId: string, text: string): Effect.Effect<void, Error>
}
export interface SummaryProvider { summarize(transcript: string): Effect.Effect<Summary, Error> }
export interface BotOptions { readonly now?: () => number; readonly maxMessages?: number; readonly maxTranscriptChars?: number }

const parseCommand = (m: ChatMessage): { count?: number; month?: true } | "usage" | undefined => {
  if (m.fromSelf || m.historical) return
  const text = m.text.trim()
  let body: string
  if (m.isDirect) body = text
  else {
    if (!m.mentionsSelf || !m.selfMentionToken) return
    const token = m.selfMentionToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    body = text.replace(new RegExp(token, "i"), " ").trim()
  }
  if (!/^\/summarize(?:\s|$)/i.test(body)) return
  const match = body.match(/^\/summarize(?:\s+(\S+))?\s*$/i)
  if (!match) return "usage"
  const arg = match[1]
  if (!arg) return "usage"
  if (/^1month$/i.test(arg)) return { month: true }
  if (/^\d+$/.test(arg)) {
    const count = Number(arg)
    return count >= 1 && count <= 500 ? { count } : "usage"
  }
  return "usage"
}

const monthStart = (request: number): number => {
  const date = new Date(request)
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  const previousMonth = new Date(Date.UTC(year, month - 1, 1))
  const day = Math.min(date.getUTCDate(), new Date(Date.UTC(previousMonth.getUTCFullYear(), previousMonth.getUTCMonth() + 1, 0)).getUTCDate())
  return Date.UTC(previousMonth.getUTCFullYear(), previousMonth.getUTCMonth(), day, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds())
}
const usage = "Usage: /summarize <1-500|1month>. In groups, mention this account using its native mention."

export const runBot = (driver: ChatDriver, provider: SummaryProvider, options: BotOptions = {}): Effect.Effect<void, Error> => Effect.gen(function*() {
  const seen = new Set<string>()
  const maxMessages = options.maxMessages ?? 500
  const maxChars = options.maxTranscriptChars ?? 60_000
  let commandQueue: Promise<void> = Promise.resolve()
  yield* driver.run((message) => {
    if (message.fromSelf || message.historical) return
    const key = `${message.chatId}\0${message.threadId}\0${message.id}`
    if (seen.has(key)) return
    seen.add(key)
    if (seen.size > 20_000) seen.clear()
    const command = parseCommand(message)
    if (!command) return
    const process = Effect.gen(function*() {
      if (command === "usage") return yield* driver.reply(message.chatId, message.id, usage)
      const limit = command.month ? maxMessages : Math.min(command.count!, maxMessages)
      const before = message.timestamp
      const start = command.month ? monthStart(before) : Number.NEGATIVE_INFINITY
      const page = yield* driver.history(message.chatId, message.threadId, before, limit)
      const boundary = start
      const unique = new Map<string, ChatMessage>()
      for (const item of page.messages) {
        if (item.chatId !== message.chatId || item.threadId !== message.threadId || item.fromSelf || item.timestamp >= before || item.timestamp < boundary) continue
        unique.set(item.id, item)
      }
      const allEligible = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id))
      const history = allEligible.slice(command.month ? -maxMessages : -limit)
      const range = command.month ? `${new Date(start).toISOString()} through ${new Date(before).toISOString()} (end exclusive)` : `last ${command.count} eligible messages before ${new Date(before).toISOString()}`
      if (history.length === 0) return yield* driver.reply(message.chatId, message.id, JSON.stringify({ window: { requested: range, included: 0 }, coverage: { complete: page.complete, note: page.coverage ?? "no eligible messages available" }, summary: null }))
      const transcript = history.map((item) => `[${new Date(item.timestamp).toISOString()}] ${item.speaker}: ${item.text}`).join("\n")
      if (transcript.length > maxChars) return yield* driver.reply(message.chatId, message.id, "That history window is too large to summarize safely. Try a smaller count or date range.")
      const result = yield* provider.summarize(transcript).pipe(Effect.catch(() => Effect.fail(new Error("Summary provider failed"))))
      const complete = page.complete && !(command.month && allEligible.length > maxMessages)
      const text = JSON.stringify({
        window: { requested: range, included: history.length },
        coverage: { complete, note: complete ? "" : (page.coverage ?? "history could be incomplete or exceed the configured retrieval cap") },
        summary: result
      })
      yield* driver.reply(message.chatId, message.id, text)
    }).pipe(Effect.catch(() => driver.reply(message.chatId, message.id, "Unable to complete this summary request. Check local service configuration and try again.")))
    commandQueue = commandQueue.then(() => Effect.runPromise(process)).catch(() => undefined)
  })
})
