import { Effect, Schema } from "effect"
import { replyText } from "./reply-text.js"

export interface TranscriptRecord {
  readonly time: string
  readonly speaker: string
  readonly text: string
}
export interface AnswerInput {
  readonly question: string
  readonly messages: readonly TranscriptRecord[]
}
export interface AnswerVerification {
  readonly question: string
  readonly answer: string
  /** Whole source messages, not just excerpts: a quote can leave out a negation. */
  readonly evidence: readonly (TranscriptRecord & { readonly quote: string })[]
}
export const AnswerSchema = Schema.Struct({
  found: Schema.Boolean,
  language: Schema.String,
  answer: Schema.String,
  evidence: Schema.Array(Schema.Struct({ message: Schema.Int, quote: Schema.String })),
  refused: Schema.optionalKey(Schema.Boolean)
})
export type Answer = typeof AnswerSchema.Type
export const MAX_QUESTION_CHARS = 2_000
const decodeAnswer = Schema.decodeUnknownEffect(AnswerSchema, { onExcessProperty: "error" })

interface RetryWindow { readonly kind: "count" | "time"; readonly max: number; readonly next?: string }
function notFound(input: AnswerInput, window: RetryWindow, language: string) {
  const ui = replyText(language), notice = ui.notFound(input.messages.length)
  if (!window.next) return window.kind === "count" ? `${notice} ${ui.atLimit(window.max)}` : notice
  return `${notice} ${window.kind === "time" ? ui.moreTime : ui.moreMessages}\n/ask ${window.next} ${input.question}`
}

function fitsInput(input: AnswerInput, maxChars: number) {
  // Don't allocate an arbitrarily large encoded copy just to reject it.
  let size = input.question.length
  for (const record of input.messages) {
    size += record.time.length + record.speaker.length + record.text.length
    if (size > maxChars) return false
  }
  return JSON.stringify(input).length <= maxChars
}

function citedSources(answer: Answer, records: readonly TranscriptRecord[]) {
  if (!answer.found || !answer.answer.trim() || answer.answer.length > 2000 ||
      !answer.evidence.length || answer.evidence.length > 3) return
  const sources: (TranscriptRecord & { quote: string })[] = []
  for (const { message, quote } of answer.evidence) {
    const record = records[message - 1]
    if (!record || !quote.trim() || quote.length > 300 || !record.text.includes(quote)) return
    // A previous bot command is not evidence that the premise of its question is true.
    if (/^(?:@\S+\s+)*\/(?:ask|summarize|help)(?:\s|$)/i.test(record.text.trimStart())) return
    sources.push({ ...record, quote })
  }
  return sources
}

export const answerQuestion = Effect.fn("ChatSummarizer.answer")(function*(
  query: (input: AnswerInput) => Effect.Effect<Answer, Error>, input: AnswerInput, window: RetryWindow,
  maxChars: number, language: string, verify?: (check: AnswerVerification) => Effect.Effect<boolean, Error>
) {
  const missing = () => notFound(input, window, language)
  if (!input.messages.length) return missing()
  if (!fitsInput(input, maxChars)) return replyText(language).askTooLarge
  // A JavaScript provider's result needs the same shape check as the default CLI's output.
  const result = yield* decodeAnswer(yield* query(input))
  if (result.refused === true) return replyText(language).refused
  const sources = citedSources(result, input.messages)
  if (!sources) return missing()
  const answer = result.answer.trim()
  const quotes = sources.map(s => `“${s.quote}” — ${s.speaker.slice(0, 120)}`)
  if (!verify) {
    // An extractive plugin can quote one whole message; unchecked prose must not introduce a new claim.
    const direct = sources.findIndex(s => s.text.trim() === answer && s.quote.trim() === answer)
    return direct < 0 ? missing() : quotes[direct]!
  }
  const check: AnswerVerification = { question: input.question, answer, evidence: sources }
  if (JSON.stringify(check).length > maxChars) return replyText(language).askTooLarge
  if ((yield* verify(check)) !== true) return missing()
  return [answer, ...quotes].join("\n")
})
