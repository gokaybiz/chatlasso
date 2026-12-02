import { Effect, Schema } from "effect"
import type { ParticipantHint } from "./participants.js"
import { replyText } from "./reply-text.js"

export interface TranscriptRecord {
  readonly time: string; readonly speaker: string; readonly text: string
  /** Original 1-based position when showing a selection; gaps are not an adjacent exchange. */
  readonly sourcePosition?: number
}
export interface AnswerInput {
  readonly question: string
  readonly messages: readonly TranscriptRecord[]
  /** Query-scoped matches from original speaker labels; untrusted data, never filters. */
  readonly participantHints?: readonly ParticipantHint[]
}
export const EvidenceSelectionSchema = Schema.Struct({ refused: Schema.Boolean, messages: Schema.Array(Schema.Int) })
export type EvidenceSelection = typeof EvidenceSelectionSchema.Type
const decodeSelection = Schema.decodeUnknownEffect(EvidenceSelectionSchema, { onExcessProperty: "error" })
export interface AnswerVerification {
  readonly question: string
  readonly answer: string
  /** Whole source messages, not just excerpts: a quote can leave out a negation. */
  readonly evidence: readonly (TranscriptRecord & { readonly quote: string })[]
  readonly participantHints?: readonly ParticipantHint[]
}
export const AnswerSchema = Schema.Struct({
  found: Schema.Boolean, language: Schema.String, answer: Schema.String,
  evidence: Schema.Array(Schema.Struct({ message: Schema.Int, quote: Schema.String })), refused: Schema.optionalKey(Schema.Boolean)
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

/** Budget the JSON envelope once; each complete record is serialized once during planning. */
function batchStarts(records: readonly TranscriptRecord[], overhead: number, max: number) {
  const starts = [0]
  let used = overhead
  for (const [i, record] of records.entries()) {
    if (record.text.length + record.time.length + record.speaker.length > max - overhead) return
    const length = JSON.stringify(record).length
    if (overhead + length > max) return
    const comma = used === overhead ? 0 : 1
    if (used + comma + length > max) { starts.push(i); used = overhead + length }
    else used += comma + length
  }
  return starts
}

/** Retain every selected original; fill spare capacity with adjacent context, including across batch boundaries. */
function evidenceRecords(records: readonly TranscriptRecord[], indices: ReadonlySet<number>, overhead: number, max: number) {
  const picked = new Map<number, TranscriptRecord>()
  let used = overhead
  function add(i: number) {
    if (i < 0 || i >= records.length || picked.has(i)) return true
    const row = { ...records[i]!, sourcePosition: i + 1 }
    const size = JSON.stringify(row).length + (picked.size ? 1 : 0)
    if (used + size > max) return false
    used += size; picked.set(i, row); return true
  }
  const ordered = [...indices].sort((a, b) => a - b)
  for (const i of ordered) if (!add(i)) return
  for (const i of ordered) {
    const first = /[?？]\s*$/u.test(records[i]!.text) ? 1 : -1
    add(i + first); add(i - first)
  }
  return [...picked.values()].sort((a, b) => a.sourcePosition! - b.sourcePosition!)
}

function citedSources(answer: Answer, records: readonly TranscriptRecord[]) {
  if (!answer.found || !answer.answer.trim() || answer.answer.length > 2000 || !answer.evidence.length || answer.evidence.length > 3) return
  const sources: (TranscriptRecord & { quote: string })[] = []
  for (const { message, quote } of answer.evidence) {
    const record = records[message - 1]
    if (!record || !quote.trim() || quote.length > 300 || !record.text.includes(quote)) return
    if (/^(?:@\S+\s+)*\/(?:ask|summarize|help)(?:\s|$)/i.test(record.text.trimStart())) return
    sources.push({ ...record, ...(answer.evidence.length > 1 ? { sourcePosition: record.sourcePosition ?? message } : {}), quote })
  }
  return sources
}

interface QuestionService {
  answer(input: AnswerInput): Effect.Effect<Answer, Error>
  verify?(check: AnswerVerification): Effect.Effect<boolean, Error>
  select?(input: AnswerInput): Effect.Effect<EvidenceSelection, Error>
}
export const answerQuestion = Effect.fn("ChatSummarizer.answer")(function*(
  service: QuestionService, input: AnswerInput, window: RetryWindow, maxChars: number, language: string
) {
  const ui = replyText(language), missing = () => notFound(input, window, language)
  const records = input.messages
  if (!records.length) return missing()
  // Use the entire window's name resolution even in batches containing only third-party accounts.
  const identity = input.participantHints ? { participantHints: input.participantHints } : {}
  const request = (messages: readonly TranscriptRecord[]): AnswerInput => ({ question: input.question, messages, ...identity })
  const overhead = JSON.stringify(request([])).length
  const starts = batchStarts(records, overhead, maxChars)
  if (!starts) return ui.askTooLarge
  let context = records
  if (starts.length > 1) {
    const candidates = new Set<number>()
    for (const [i, start] of starts.entries()) {
      const batch = records.slice(start, starts[i + 1]), data = request(batch)
      if (service.select) {
        const result = yield* decodeSelection(yield* service.select(data))
        if (result.refused) return ui.refused
        if (new Set(result.messages).size !== result.messages.length || result.messages.some(n => n < 1 || n > batch.length)) return ui.askFailed
        for (const n of result.messages) candidates.add(start + n - 1)
      } else {
        // Legacy providers may select candidates with their original per-batch quotations, never generated prose.
        const result = yield* decodeAnswer(yield* service.answer(data))
        if (result.refused === true) return ui.refused
        if (citedSources(result, batch)) for (const { message } of result.evidence) candidates.add(start + message - 1)
      }
    }
    if (!candidates.size) return missing()
    const selected = evidenceRecords(records, candidates, overhead, maxChars)
    if (!selected) return ui.evidenceTooLarge
    context = selected
  }
  const result = yield* decodeAnswer(yield* service.answer(request(context)))
  if (result.refused === true) return ui.refused
  const sources = citedSources(result, context)
  if (!sources) return missing()
  const answer = result.answer.trim(), quotes = sources.map(s => `“${s.quote}” — ${s.speaker.slice(0, 120)}`)
  if (!service.verify) {
    const direct = sources.findIndex(s => s.text.trim() === answer && s.quote.trim() === answer)
    return direct < 0 ? missing() : quotes[direct]!
  }
  const check: AnswerVerification = { question: input.question, answer, evidence: sources, ...identity }
  if (JSON.stringify(check).length > maxChars) return ui.evidenceTooLarge
  if ((yield* service.verify(check)) !== true) return missing()
  return [answer, ...quotes].join("\n")
})
