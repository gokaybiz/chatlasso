import { Effect, Schema } from "effect"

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
  evidence: Schema.Array(Schema.Struct({ message: Schema.Int, quote: Schema.String }))
})
export type Answer = typeof AnswerSchema.Type
export const MAX_QUESTION_CHARS = 2_000
const decodeAnswer = Schema.decodeUnknownEffect(AnswerSchema, { onExcessProperty: "error" })

interface RetryWindow { readonly kind: "count" | "time"; readonly max: number; readonly next?: string }
function notFound(input: AnswerInput, window: RetryWindow, language?: string) {
  // With no messages we don't ask a model just to translate a status notice.
  const turkish = language ? /^tr(?:-|$)/i.test(language) :
    /(?:^|\s)(?:neden|niye|niçin|nasıl|nasil|kim|hangi|nerede|kaç|kac|ne)(?=\s|[?!.]|$)/iu.test(input.question)
  const n = input.messages.length
  const notice = turkish ? `İncelediğim ${n} mesajda bu sorunun yanıtını bulamadım.` :
    `I couldn't find an answer in the ${n} available ${n === 1 ? "message" : "messages"} I checked.`
  if (!window.next) return window.kind === "time" ? notice : notice + (turkish
    ? ` Mesaj sınırına (${window.max}) ulaşıldı.` : ` The message limit (${window.max}) has been reached.`)
  const hint = window.kind === "time" ? (turkish ? "Daha geniş bir zaman aralığıyla tekrar deneyin:" : "Try a longer time range:") :
    (turkish ? "Daha fazla mesajla tekrar deneyin:" : "Try a larger message count:")
  return `${notice} ${hint}\n/ask ${window.next} ${input.question}`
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
  query: (input: AnswerInput) => Effect.Effect<Answer, Error>, input: AnswerInput,
  window: RetryWindow, maxChars: number, verify?: (check: AnswerVerification) => Effect.Effect<boolean, Error>
) {
  if (!input.messages.length) return notFound(input, window)
  if (!fitsInput(input, maxChars)) return "That question window is too large to check safely. Try /ask with a smaller count or shorter time range."
  // A JavaScript provider's result needs the same shape check as the default CLI's output.
  const result = yield* decodeAnswer(yield* query(input))
  const sources = citedSources(result, input.messages)
  const missing = () => notFound(input, window, result.language)
  if (!sources) return missing()
  const answer = result.answer.trim()
  const quotes = sources.map(s => `“${s.quote}” — ${s.speaker.slice(0, 120)}`)
  if (!verify) {
    // An extractive plugin can quote one whole message; unchecked prose must not introduce a new claim.
    const direct = sources.findIndex(s => s.text.trim() === answer && s.quote.trim() === answer)
    return direct < 0 ? missing() : quotes[direct]!
  }
  const check: AnswerVerification = { question: input.question, answer, evidence: sources }
  if (JSON.stringify(check).length > maxChars) return "The cited messages are too large to verify safely. Try /ask with a smaller count or shorter time range."
  if ((yield* verify(check)) !== true) return missing()
  return [answer, ...quotes].join("\n")
})
