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
export const AnswerSchema = Schema.Struct({
  found: Schema.Boolean,
  language: Schema.String,
  answer: Schema.String,
  evidence: Schema.Array(Schema.Struct({ message: Schema.Int, quote: Schema.String }))
})
export type Answer = typeof AnswerSchema.Type
export const MAX_QUESTION_CHARS = 2_000
const decodeAnswer = Schema.decodeUnknownEffect(AnswerSchema, { onExcessProperty: "error" })

function notFound(input: AnswerInput, count: number, max: number, language?: string) {
  // With no messages we don't ask a model just to translate a status notice.
  const turkish = language ? /^tr(?:-|$)/i.test(language) :
    /(?:^|\s)(?:neden|niye|niçin|nasıl|nasil|kim|hangi|nerede|kaç|kac|ne)(?=\s|[?!.]|$)/iu.test(input.question)
  const n = input.messages.length
  const notice = turkish ? `İncelediğim ${n} mesajda bu sorunun yanıtını bulamadım.` :
    `I couldn't find an answer in the ${n} available ${n === 1 ? "message" : "messages"} I checked.`
  if (count >= max) return notice + (turkish ? ` Mesaj sınırına (${max}) ulaşıldı.` : ` The message limit (${max}) has been reached.`)
  const hint = turkish ? "Daha fazla mesajla tekrar deneyin:" : "Try a larger message count:"
  return `${notice} ${hint}\n/ask ${Math.min(max, count * 2)} ${input.question}`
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

function citedAnswer(answer: Answer, records: readonly TranscriptRecord[]) {
  if (!answer.found || !answer.answer.trim() || answer.answer.length > 2000 ||
      !answer.evidence.length || answer.evidence.length > 3) return
  const excerpts: string[] = []
  for (const { message, quote } of answer.evidence) {
    const record = records[message - 1]
    if (!record || !quote.trim() || quote.length > 300 || !record.text.includes(quote)) return
    // A previous bot command is not evidence that the premise of its question is true.
    if (/^(?:@\S+\s+)*\/(?:ask|summarize|help)(?:\s|$)/i.test(record.text.trimStart())) return
    excerpts.push(`“${quote}” — ${record.speaker.slice(0, 120)}`)
  }
  return [answer.answer.trim(), ...excerpts].join("\n")
}

export const answerQuestion = Effect.fn("ChatSummarizer.answer")(function*(
  query: (input: AnswerInput) => Effect.Effect<Answer, Error>, input: AnswerInput,
  count: number, max: number, maxChars: number
) {
  if (!input.messages.length) return notFound(input, count, max)
  if (!fitsInput(input, maxChars)) return "That question window is too large to check safely. Try /ask with a smaller message count."
  // A JavaScript provider's result needs the same shape check as the default CLI's output.
  const result = yield* decodeAnswer(yield* query(input))
  return citedAnswer(result, input.messages) ?? notFound(input, count, max, result.language)
})
