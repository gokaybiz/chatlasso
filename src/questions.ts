import { Effect, Schema } from "effect"
import type { ParticipantHint } from "./participants.js"
import { batchStarts, evidenceRecords, isChatCommand } from "./question-context.js"
import { botReply, replyText, type BotReply } from "./reply-text.js"
import { fitDialogue } from "./dialogue.js"
import { omitSourceMarkers } from "./source-markers.js"

export interface TranscriptRecord {
  readonly time: string; readonly speaker: string; readonly text: string
  /** Optional model-only pseudonym, explicitly supplied by a trusted driver. */
  readonly senderHash?: string
  /** Original 1-based position when showing a selection; gaps are not an adjacent exchange. */
  readonly sourcePosition?: number
  /** 1-based position of an explicitly replied-to original in the selected window. */
  readonly replyToPosition?: number
  /** Locally established relations on a native continuation; never based on a display name. */
  readonly byCurrentRequester?: true
  readonly citedInPreviousAnswer?: true
  readonly activityRank?: number
}
export interface DialogueTurn {
  readonly utterance: string
  readonly author: string
  readonly authorSenderHash?: string
  readonly authorIsCurrent?: boolean
  /** Group-local match to a displayed row, when known. Neither field is inferred from a name. */
  readonly authorActivityRank?: number
  readonly hasCitations?: true
  readonly reply: string
}
export interface DialogueContext {
  readonly turns: readonly DialogueTurn[]
  readonly latestUtterance: string
  readonly currentRequester: string
  readonly currentRequesterSenderHash?: string
  /** Published counts may resolve references to rows, not claims about what someone said. */
  readonly activity?: { readonly total: number; readonly focus?: number; readonly top?: number; readonly topics?: boolean; readonly rows: readonly {
    readonly rank: number; readonly label: string; readonly count: number; readonly share?: string; readonly named: boolean; readonly senderHash?: string; readonly isCurrentRequester?: true
  }[] }
}
export interface FollowUpInput {
  readonly latestUtterance: string
  readonly dialogue: DialogueContext
  readonly priorVerifiedSourcesAvailable: boolean
}
export const MAX_QUESTION_CHARS = 2_000
const nonblankText = (limit: number) => Schema.String.check(Schema.isMaxLength(limit), Schema.isPattern(/\S/u))
const reportRank = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))
const FollowUpPlanSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["context", "clarify"]), answer: nonblankText(1_000), focus: Schema.optionalKey(reportRank) }),
  Schema.Struct({ kind: Schema.Literal("reuse") }),
  Schema.Struct({ kind: Schema.Literal("search"), question: nonblankText(MAX_QUESTION_CHARS) }),
  Schema.Struct({ kind: Schema.Literal("activity"), top: reportRank, topics: Schema.Boolean })
])
export type FollowUpPlan = typeof FollowUpPlanSchema.Type
export const decodeFollowUpPlan = Schema.decodeUnknownEffect(FollowUpPlanSchema, { onExcessProperty: "error" })
export interface FollowUpVerification { readonly kind: "context" | "clarify"; readonly question: string; readonly answer: string; readonly dialogue: DialogueContext; readonly focus?: number }
export interface AnswerInput {
  readonly question: string
  /** A quoted previous bot response helps interpret a clarification; never source evidence. */
  readonly previousReply?: string
  /** Bounded native branch conversation context; not evidence for transcript claims. */
  readonly dialogue?: DialogueContext
  readonly messages: readonly TranscriptRecord[]
  /** Query-scoped matches from original speaker labels; untrusted data, never filters. */
  readonly participantHints?: readonly ParticipantHint[]
}
export const EvidenceSelectionSchema = Schema.Struct({ refused: Schema.Boolean, messages: Schema.Array(Schema.Int) })
export type EvidenceSelection = typeof EvidenceSelectionSchema.Type
const decodeSelection = Schema.decodeUnknownEffect(EvidenceSelectionSchema, { onExcessProperty: "error" })
export interface AnswerVerification {
  readonly question: string
  readonly previousReply?: string
  readonly dialogue?: DialogueContext
  readonly answer: string
  /** Whole source messages, not just excerpts: a quote can leave out a negation. */
  readonly evidence: readonly (TranscriptRecord & { readonly quote: string })[]
  readonly participantHints?: readonly ParticipantHint[]
}
export const AnswerSchema = Schema.Struct({
  found: Schema.Boolean, language: Schema.String, answer: Schema.String,
  evidence: Schema.Array(Schema.Struct({ message: Schema.Int, quote: Schema.String })), refused: Schema.optionalKey(Schema.Boolean)
})
export const GeneralAnswerSchema = Schema.Struct({
  status: Schema.Literals(["answered", "unknown", "refused"]), answer: Schema.String
})
export type GeneralAnswer = typeof GeneralAnswerSchema.Type
export type Answer = typeof AnswerSchema.Type
const decodeAnswer = Schema.decodeUnknownEffect(AnswerSchema, { onExcessProperty: "error" })
interface RetryWindow { readonly kind: "count" | "time"; readonly max: number; readonly next?: string }
function notFound(input: AnswerInput, window: RetryWindow, language: string) {
  const ui = replyText(language), notice = ui.notFound(input.messages.length)
  if (!window.next) return window.kind === "count" ? `${notice} ${ui.atLimit(window.max)}` : notice
  return `${notice} ${window.kind === "time" ? ui.moreTime : ui.moreMessages}\n/ask ${window.next} ${input.question}`
}

/** A wrong local index is repairable only by a unique whole original, and only before semantic verification. */
function citedSources(answer: Answer, records: readonly TranscriptRecord[], repairWindow?: readonly TranscriptRecord[]) {
  if (!answer.found || !answer.answer.trim() || answer.answer.length > 2000 || !answer.evidence.length || answer.evidence.length > 3) return
  const sources: (TranscriptRecord & { quote: string })[] = [], positions: number[] = []
  for (const { message, quote } of answer.evidence) {
    let i = message - 1
    if (!records[i] || !quote.trim() || quote.length > 300) return
    if (!records[i]!.text.includes(quote)) {
      if (!repairWindow || repairWindow.filter(r => r.text === quote).length !== 1) return
      const neighbor = [i - 1, i + 1].find(n => records[n]?.text === quote)
      if (neighbor === undefined) return
      i = neighbor
    }
    const record = records[i]!
    if (isChatCommand(record.text)) return
    positions.push(record.sourcePosition ?? i + 1)
    sources.push({ ...record, ...(answer.evidence.length > 1 ? { sourcePosition: record.sourcePosition ?? i + 1 } : {}), quote })
  }
  return { sources, positions }
}

interface QuestionService {
  answer(input: AnswerInput): Effect.Effect<Answer, Error>
  verify?(check: AnswerVerification): Effect.Effect<boolean, Error>
  select?(input: AnswerInput): Effect.Effect<EvidenceSelection, Error>
}
interface QuestionReply extends BotReply { readonly sourcePositions?: readonly number[] }
export interface PriorEvidence { readonly positions: readonly number[]; readonly referenceOnly: boolean }
export const answerQuestion = Effect.fn("ChatSummarizer.answer")(function*(
  service: QuestionService, input: AnswerInput, window: RetryWindow, maxChars: number, language: string, prior?: PriorEvidence
): Effect.fn.Return<QuestionReply, Error> {
  const ui = replyText(language), missing = () => botReply(notFound(input, window, language))
  const records = input.messages
  // The addressed answer is about these specific originals. Never silently substitute a different
  // message (even an identical body) for a missing citation, or claim to have searched the whole window.
  const search = prior?.referenceOnly ? prior.positions.map(n => ({ ...records[n - 1]!, sourcePosition: n })) : records
  if (!search.length) return prior?.referenceOnly ? botReply(ui.unconfirmed) : missing()
  const { messages: _, ...fields } = input
  const overheadOf = (candidate: typeof fields) => JSON.stringify({ ...candidate, messages: [] }).length
  // Reserve room for evidence; a long conversation must not force single-message selector calls.
  let questionContext = fitDialogue(fields, candidate => {
    const size = overheadOf(candidate)
    if (size > maxChars / 2) return false
    const plan = batchStarts(search, size, maxChars)
    return !!plan && (!prior?.referenceOnly || plan.length === 1)
  })
  const request = (messages: readonly TranscriptRecord[]): AnswerInput => ({ ...questionContext, messages })
  const overhead = overheadOf(questionContext)
  const starts = batchStarts(search, overhead, maxChars)
  if (!starts) return botReply(ui.askTooLarge)
  if (prior?.referenceOnly && starts.length > 1) return botReply(ui.evidenceTooLarge, "clarification")
  let context = search
  if (starts.length > 1) {
    const candidates = new Set<number>()
    for (const [i, start] of starts.entries()) {
      const batch = records.slice(start, starts[i + 1]), data = request(batch)
      if (service.select) {
        const result = yield* decodeSelection(yield* service.select(data))
        if (result.refused) return botReply(ui.refused)
        if (new Set(result.messages).size !== result.messages.length || result.messages.some(n => n < 1 || n > batch.length)) return botReply(ui.askFailed)
        for (const n of result.messages) candidates.add(start + n - 1)
      } else {
        // Legacy providers may select candidates with their original per-batch quotations, never generated prose.
        const result = yield* decodeAnswer(yield* service.answer(data))
        if (result.refused === true) return botReply(ui.refused)
        if (citedSources(result, batch)) for (const { message } of result.evidence) candidates.add(start + message - 1)
      }
    }
    const selectionFor = (fields: Omit<AnswerInput, "messages">) => evidenceRecords(input, candidates, overheadOf(fields), maxChars, prior?.positions)
    let selected = selectionFor(questionContext)
    if (!selected && questionContext.dialogue) {
      questionContext = fitDialogue(questionContext, fields => selectionFor(fields) !== undefined)
      selected = selectionFor(questionContext)
    }
    if (!selected) return botReply(ui.evidenceTooLarge, "clarification")
    if (!selected.length) return missing()
    context = selected
  }
  const result = yield* decodeAnswer(yield* service.answer(request(context)))
  if (result.refused === true) return botReply(ui.refused)
  const cited = citedSources(result, context, service.verify ? records : undefined)
  if (!cited) return result.found || prior?.referenceOnly ? botReply(ui.unconfirmed) : missing()
  const { sources, positions } = cited
  const proposed = result.answer.trim(), quotes = sources.map(s => `“${s.quote}” — ${s.speaker.slice(0, 120)}`)
  if (!service.verify) {
    const direct = sources.findIndex(s => s.text.trim() === proposed && s.quote.trim() === proposed)
    return direct < 0 ? botReply(ui.unconfirmed) : { ...botReply(quotes[direct]!, "answer"), sourcePositions: [positions[direct]!] }
  }
  const answer = omitSourceMarkers(proposed,
    n => n >= 1 && n <= context.length || context.some(r => r.sourcePosition === n || r.replyToPosition === n), sources.map(s => s.text))
  if (!answer) return botReply(ui.unconfirmed)
  const verifies = (candidate: typeof fields) => JSON.stringify({ ...candidate, answer, evidence: sources }).length <= maxChars
  const verificationContext = fitDialogue(questionContext, verifies)
  if (!verifies(verificationContext)) return botReply(ui.evidenceTooLarge, "clarification")
  const check: AnswerVerification = { ...verificationContext, answer, evidence: sources }
  if ((yield* service.verify(check)) !== true) return botReply(ui.unconfirmed)
  return { ...botReply([answer, ...quotes].join("\n"), "answer"), sourcePositions: positions }
})
