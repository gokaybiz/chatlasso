import { Effect, Schema } from "effect"
import type { ParticipantHint } from "./participants.js"
import { batchStarts, evidenceRecords } from "./question-context.js"
import { isControlText, MAX_UTTERANCE_CHARS } from "../message.js"
import { evidenceSample } from "./sample.js"
import { botReply, MAX_ANSWER_CHARS, type BotReply } from "../conversation/reply.js"
import { replyText } from "../i18n/catalog.js"
import { fitDialogue } from "../conversation/dialogue.js"
import { groundedNotice } from "../i18n/grounded.js"
import { omitInventedOrdinals, omitSourceMarkers } from "./source-markers.js"
import { decodeWindowRoute, reasonOverWindow, writeChecked, type WindowFrame, type WindowReasoner, type WindowScope } from "./window-reasoning.js"
import type { ActivityIntent, ActivitySnapshot } from "./activity-reference.js"
import type { QuotedSubject } from "../interaction/quoted-task.js"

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
  /** Locally established exact stable-key match to the native-mention target. */
  readonly isRecentSpeakerOriginal?: true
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
  /** Trusted host mode marker; never an identity or source of group evidence. */
  readonly standalone?: true
  readonly currentRequesterSenderHash?: string
  /** Published counts may resolve references to rows, not claims about what someone said. */
  readonly activity?: { readonly total: number; readonly focus?: number; readonly top?: number; readonly topics?: boolean; readonly rows: readonly {
    readonly rank: number; readonly label: string; readonly count: number; readonly share?: string; readonly named: boolean; readonly senderHash?: string; readonly isCurrentRequester?: true
  }[] }
}
export interface FollowUpInput {
  readonly latestUtterance: string
  readonly subject?: QuotedSubject
  readonly dialogue: DialogueContext
  readonly ambientContext?: AmbientContext
  readonly priorVerifiedSourcesAvailable: boolean
}
const nonblankText = (limit: number) => Schema.String.check(Schema.isMaxLength(limit), Schema.isPattern(/\S/u))
const reportRank = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))
const FollowUpPlanSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["context", "clarify"]), answer: nonblankText(1_000), focus: Schema.optionalKey(reportRank) }),
  Schema.Struct({ kind: Schema.Literal("reuse") }),
  Schema.Struct({ kind: Schema.Literal("search"), question: nonblankText(MAX_UTTERANCE_CHARS) }),
  Schema.Struct({ kind: Schema.Literal("activity"), top: reportRank, topics: Schema.Boolean })
])
export type FollowUpPlan = typeof FollowUpPlanSchema.Type
export const decodeFollowUpPlan = Schema.decodeUnknownEffect(FollowUpPlanSchema, { onExcessProperty: "error" })
export interface FollowUpVerification { readonly kind: "context" | "clarify"; readonly question: string; readonly answer: string; readonly dialogue: DialogueContext; readonly ambientContext?: AmbientContext; readonly subject?: QuotedSubject; readonly focus?: number }
export const MAX_AMBIENT_MESSAGES = 100
export interface AmbientMessage {
  readonly speaker: string
  readonly role: "human" | "assistant"
  /** Packet-local pseudonym for a stable but unnamed human; never a native identity. */
  readonly senderRef?: string
  readonly text: string
  readonly replyToPosition?: number
}
export interface AmbientContext {
  readonly messages: readonly AmbientMessage[]
  readonly coverage: string
  readonly notes: readonly import("../ports/memory.js").MemoryEntry[]
}
export interface AnswerInput {
  readonly question: string
  /** Recent authorized conversation and shared notes; not transcript evidence or citation slots. */
  readonly ambientContext?: AmbientContext
  /** Verified public archive subject, separate from transcript evidence and citations. */
  readonly subject?: QuotedSubject
  /** Original UTC cutoff that admitted this window; not the reply's processing time. */
  readonly windowEnd?: string
  /** Known group-local sender of a root question. Continuations identify the requester in dialogue. */
  readonly requesterSenderHash?: string
  /** A quoted previous bot response helps interpret a clarification; never source evidence. */
  readonly previousReply?: string
  /** Bounded native branch conversation context; not evidence for transcript claims. */
  readonly dialogue?: DialogueContext
  readonly messages: readonly TranscriptRecord[]
  readonly windowScope?: WindowScope
  /** Query-scoped matches from original speaker labels; untrusted data, never filters. */
  readonly participantHints?: readonly ParticipantHint[]
  /** Public-only hint and trusted presence bit from an exact native mention for this request. */
  readonly recentSpeaker?: ParticipantHint & { readonly available: boolean }
  readonly exampleScope?: ExampleScope
}
export interface ExampleScope { readonly scanned: number; readonly candidates: number }
export type ExampleAnswerInput = AnswerInput & { readonly exampleScope: ExampleScope }
// This marker is explicit semantic evidence about the records shown, not a synonym for zero matches.
const discussionAbsent = Schema.optionalKey(Schema.Boolean)
export const EvidenceSelectionSchema = Schema.Struct({ refused: Schema.Boolean, messages: Schema.Array(Schema.Int), discussionAbsent })
export type EvidenceSelection = typeof EvidenceSelectionSchema.Type
const decodeSelection = Schema.decodeUnknownEffect(EvidenceSelectionSchema, { onExcessProperty: "error" })
export interface AnswerVerification {
  readonly question: string
  readonly subject?: QuotedSubject
  readonly windowEnd?: string
  readonly requesterSenderHash?: string
  readonly previousReply?: string
  readonly dialogue?: DialogueContext
  readonly ambientContext?: AmbientContext
  readonly answer: string
  /** Whole source messages, not just excerpts: a quote can leave out a negation. */
  readonly evidence: readonly (TranscriptRecord & { readonly quote: string })[]
  readonly participantHints?: readonly ParticipantHint[]
  readonly exampleScope?: ExampleScope
  readonly windowScope?: WindowScope
}
export const AnswerReviewSchema = Schema.Struct({
  verdict: Schema.Literals(["answer", "quotes", "insufficient"]), quotes: Schema.Array(Schema.Int)
})
export type AnswerReviewDecision = typeof AnswerReviewSchema.Type
const decodeAnswerReview = Schema.decodeUnknownEffect(AnswerReviewSchema, { onExcessProperty: "error" })
/** Slots select repair evidence from this verification request, not text to publish. Invalid output is a provider failure, not a miss. */
export function checkReview(decision: AnswerReviewDecision, evidence: AnswerVerification["evidence"]) {
  const slots = decision.quotes
  const valid = decision.verdict !== "quotes" ? slots.length === 0 :
    slots.length >= 1 && slots.length <= 3 && new Set(slots).size === slots.length &&
    slots.every(n => { const source = evidence[n - 1]; return source && source.text.trim() !== "" && source.text.length <= 300 })
  return valid ? Effect.succeed(decision) : Effect.fail(new Error("Invalid answer review slots"))
}
export const AnswerSchema = Schema.Struct({
  found: Schema.Boolean, language: Schema.String, answer: Schema.String,
  evidence: Schema.Array(Schema.Struct({ message: Schema.Int, quote: Schema.String })), refused: Schema.optionalKey(Schema.Boolean), discussionAbsent
})
export const GeneralAnswerSchema = Schema.Struct({
  status: Schema.Literals(["answered", "unknown", "refused", "calculate", "project"]), answer: Schema.String
})
export type GeneralAnswer = typeof GeneralAnswerSchema.Type
export type Answer = typeof AnswerSchema.Type
const decodeAnswer = Schema.decodeUnknownEffect(AnswerSchema, { onExcessProperty: "error" })
interface RetryWindow { readonly kind: "count" | "time"; readonly max: number; readonly next?: string }
function confirmsNoDiscussion(result: Answer): boolean {
  return result.discussionAbsent === true && !result.refused && !result.found && !result.evidence.length && !result.answer.trim()
}
function notFound(input: AnswerInput, window: RetryWindow, language: string, noDiscussion = false) {
  const ui = replyText(language), question = input.dialogue?.latestUtterance ?? input.question
  const notice = groundedNotice(noDiscussion ? "discussionAbsent" : "missing", question, input.messages.length, language)
  if (noDiscussion) return notice
  if (!window.next) return window.kind === "count" && input.messages.length >= window.max ? `${notice} ${ui.atLimit(window.max)}` : notice
  return `${notice} ${window.kind === "time" ? ui.moreTime : ui.moreMessages} ${window.next}`
}

/** Resolve only within the records actually supplied to the answerer. The window can veto a
 * repair for ambiguity, never supply a missing source (particularly on a citation-only follow-up). */
function citationSlot(n: number, quote: string, shown: readonly TranscriptRecord[], window?: readonly TranscriptRecord[]) {
  const local = n - 1
  const matches = shown[local]?.text.includes(quote)
  const absolute = shown.findIndex(r => r.sourcePosition === n && r.text.includes(quote))
  if (matches) return absolute < 0 || absolute === local ? local : undefined
  if (!window) return
  // Only an exact explicit window address, or a one-slot slip quoting the whole original.
  const neighbor = shown[local] && [local - 1, local + 1].find(i => shown[i]?.text === quote)
  const slot = absolute < 0 ? neighbor : absolute
  if (slot === undefined) return
  let occurrences = 0
  for (const original of window) if (original.text.includes(quote) && ++occurrences > 1) return
  if (occurrences === 1) return slot
}

function citedSources(answer: Answer, records: readonly TranscriptRecord[], repairWindow?: readonly TranscriptRecord[]) {
  if (!answer.found || !answer.answer.trim() || answer.answer.length > MAX_ANSWER_CHARS || !answer.evidence.length || answer.evidence.length > 3) return
  const sources: (TranscriptRecord & { quote: string })[] = [], positions: number[] = []
  for (const { message, quote } of answer.evidence) {
    if (!Number.isSafeInteger(message) || message < 1 || !quote.trim() || quote.length > 300) return
    const i = citationSlot(message, quote, records, repairWindow)
    if (i === undefined) return
    const record = records[i]!
    if (isControlText(record.text)) return
    positions.push(record.sourcePosition ?? i + 1)
    sources.push({ ...record, ...(answer.evidence.length > 1 ? { sourcePosition: record.sourcePosition ?? i + 1 } : {}), quote })
  }
  return { sources, positions }
}

interface QuestionService {
  answer?(input: AnswerInput): Effect.Effect<Answer, Error>
  verify?(check: AnswerVerification): Effect.Effect<boolean, Error>
  review?(check: AnswerVerification): Effect.Effect<AnswerReviewDecision, Error>
  select?(input: AnswerInput): Effect.Effect<EvidenceSelection, Error>
  answerExamples?(input: ExampleAnswerInput): Effect.Effect<Answer, Error>
  windowReasoner?: WindowReasoner
  groupReport?: { intent: ActivityIntent; render(): Effect.Effect<QuestionReply, Error> }
}
interface QuestionReply extends BotReply { readonly sourcePositions?: readonly number[]; readonly activity?: ActivitySnapshot; readonly retryableMissing?: true }
function windowFrame(fields: Omit<AnswerInput, "messages">, scope: WindowScope, max: number, groupReport?: ActivityIntent): WindowFrame {
  const frame = (value: typeof fields): WindowFrame => ({ question: value.question, scope,
    ...(value.subject && { subject: value.subject }), ...(value.dialogue && { dialogue: value.dialogue }), ...(value.ambientContext && { ambientContext: value.ambientContext }), ...(value.previousReply && { previousReply: value.previousReply }),
    ...(value.participantHints && { participantHints: value.participantHints }), ...(value.recentSpeaker && { recentSpeaker: value.recentSpeaker }), ...(value.requesterSenderHash && { requesterSenderHash: value.requesterSenderHash }),
    ...(groupReport && { groupReport }) })
  return frame(fitDialogue(fields, candidate => JSON.stringify(frame(candidate)).length <= max / 2))
}
export interface PriorEvidence { readonly positions: readonly number[]; readonly referenceOnly: boolean }
export const answerQuestion = Effect.fn("ChatLasso.answer")(function*(
  service: QuestionService, input: AnswerInput, window: RetryWindow, maxChars: number, language: string, prior?: PriorEvidence
): Effect.fn.Return<QuestionReply, Error> {
  const ui = replyText(language)
  const missing = (discussionAbsent = false) => ({ ...botReply(notFound(input, window, language, discussionAbsent)), retryableMissing: true as const })
  const records = input.messages
  // The addressed answer is about these specific originals. Never silently substitute a different
  // message (even an identical body) for a missing citation, or claim to have searched the whole window.
  const search = prior?.referenceOnly ? prior.positions.map(n => ({ ...records[n - 1]!, sourcePosition: n })) : records
  if (!search.length && prior?.referenceOnly) return botReply(ui.unconfirmed)
  if (!search.length && !(input.recentSpeaker && service.windowReasoner && input.windowScope)) return missing()
  const { messages: _, exampleScope: _incomingScope, ...fields } = input
  const reasoner = service.windowReasoner, scope = input.windowScope
  if (reasoner && scope && !prior?.referenceOnly) {
    const frame = windowFrame(fields, scope, maxChars, service.groupReport?.intent)
    if (JSON.stringify(frame).length > maxChars) return botReply(ui.askTooLarge)
    const route = yield* decodeWindowRoute(yield* reasoner.plan(frame))
    if (route === "groupReport") return service.groupReport ? yield* service.groupReport.render() : botReply(ui.askFailed)
    const missingRemarks = () => ({ ...botReply(ui.whichRemarks, "clarification"), retryableMissing: true as const })
    if (route === "recentSpeaker" && !frame.recentSpeaker?.available) return missingRemarks()
    if (!search.length) return missing()
    if (route === "window" || route === "recentSpeaker") {
      const routedFrame = route === "recentSpeaker" ? { ...frame, assessment: true as const } : frame
      const result = yield* reasonOverWindow(reasoner, routedFrame, search, maxChars)
      switch (result.kind) {
        case "answer": return botReply(result.text, "answer")
        case "missing": return route === "recentSpeaker" ? missingRemarks() : botReply(groundedNotice("unverified", input.dialogue?.latestUtterance ?? input.question, result.inspected, language))
        case "refused": return botReply(ui.refused)
        case "tooLarge": return botReply(ui.askTooLarge, "clarification")
        case "unverified": return botReply(groundedNotice("unverified", input.dialogue?.latestUtterance ?? input.question, result.inspected, language))
      }
    }
  }
  const answerWith = service.answer
  if (!answerWith) return botReply(ui.unsupported)
  const overheadOf = (candidate: Omit<AnswerInput, "messages">) => JSON.stringify({ ...candidate, messages: [] }).length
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
  let context = search, unboundCandidate = false, exampleScope: ExampleScope | undefined
  // A single call sees the whole search. In a split search, one possible mention or uncertain
  // batch vetoes a scope-wide negative, even if the final answerer sees no mention in its subset.
  let canReportAbsence = !prior?.referenceOnly
  const unverified = () => botReply(groundedNotice("unverified", input.dialogue?.latestUtterance ?? input.question,
    exampleScope ? context.length : search.length, language))
  if (starts.length > 1) {
    const candidates = new Set<number>()
    for (const [i, start] of starts.entries()) {
      const batch = records.slice(start, starts[i + 1]), data = request(batch)
      if (service.select) {
        const result = yield* decodeSelection(yield* service.select(data))
        if (result.refused) return botReply(ui.refused)
        if (new Set(result.messages).size !== result.messages.length || result.messages.some(n => n < 1 || n > batch.length)) return botReply(ui.askFailed)
        canReportAbsence &&= result.discussionAbsent === true && result.messages.length === 0
        for (const n of result.messages) candidates.add(start + n - 1)
      } else {
        // Legacy providers may select candidates with their original per-batch quotations, never generated prose.
        const result = yield* decodeAnswer(yield* answerWith(data))
        if (result.refused === true) return botReply(ui.refused)
        canReportAbsence &&= confirmsNoDiscussion(result)
        if (citedSources(result, batch)) for (const { message } of result.evidence) candidates.add(start + message - 1)
        else if (result.found || result.evidence.length) unboundCandidate = true
      }
    }
    const mapContext = questionContext
    const selectionFor = (fields: Omit<AnswerInput, "messages">) => evidenceRecords(input, candidates, overheadOf(fields), maxChars, prior?.positions)
    let selected = selectionFor(questionContext)
    if (!selected && questionContext.dialogue) {
      questionContext = fitDialogue(questionContext, fields => selectionFor(fields) !== undefined)
      selected = selectionFor(questionContext)
    }
    if (!selected && candidates.size && service.select && service.answerExamples && service.review) {
      const scope = { scanned: records.length, candidates: candidates.size }
      // Preserve the selector's conversation context if it leaves room for examples;
      // try the smaller version only when a whole exchange will not fit that way.
      for (const candidate of new Set([mapContext, questionContext])) {
        const scoped = { ...candidate, exampleScope: scope }
        selected = evidenceSample(records, candidates, overheadOf(scoped), maxChars)
        if (selected) { exampleScope = scope; questionContext = scoped; break }
      }
    }
    if (!selected) return botReply(ui.evidenceTooLarge, "clarification")
    if (!selected.length) return unboundCandidate ? unverified() : missing(canReportAbsence)
    context = selected
  }
  const data = request(context)
  const result = yield* decodeAnswer(yield* (exampleScope
    ? service.answerExamples!({ ...data, exampleScope }) : answerWith(data)))
  if (result.refused === true) return botReply(ui.refused)
  const cited = citedSources(result, context, service.verify || service.review ? records : undefined)
  if (!cited) {
    if (result.found || result.evidence.length || result.answer.trim() || unboundCandidate || prior?.referenceOnly) return unverified()
    if (exampleScope) return botReply(ui.exampleInsufficient, "clarification")
    return missing(canReportAbsence && confirmsNoDiscussion(result))
  }
  const publish = (lines: string[], sourcePositions: readonly number[]) => {
    if (exampleScope) lines.unshift(ui.sampleScope(exampleScope.scanned, context.length))
    return { ...botReply(lines.join("\n"), "answer"), sourcePositions }
  }
  const { sources, positions } = cited
  const proposed = result.answer.trim(), quotes = sources.map(s => `“${s.quote}” (${s.speaker.slice(0, 120)})`)
  if (!service.verify && !service.review) {
    const direct = sources.findIndex(s => s.text.trim() === proposed && s.quote.trim() === proposed)
    return direct < 0 ? unverified() : publish([quotes[direct]!], [positions[direct]!])
  }
  const answer = omitSourceMarkers(omitInventedOrdinals(proposed, records),
    n => n >= 1 && n <= context.length || context.some(r => r.sourcePosition === n || r.replyToPosition === n), sources.flatMap(s => [s.text, s.speaker]))
  if (!answer) return unverified()
  const verifies = (candidate: typeof fields) => JSON.stringify({ ...candidate, answer, evidence: sources }).length <= maxChars
  const verificationContext = fitDialogue(questionContext, verifies)
  if (!verifies(verificationContext)) return botReply(ui.evidenceTooLarge, "clarification")
  const check: AnswerVerification = { ...verificationContext, answer, evidence: sources }
  if (service.review) {
    const decision = yield* decodeAnswerReview(yield* service.review(check)).pipe(Effect.flatMap(value => checkReview(value, sources)))
    if (decision.verdict === "insufficient") return unverified()
    if (decision.verdict === "quotes") {
      if (!reasoner || !scope) return unverified()
      // Slots belong to the reviewer's evidence array; several excerpts can refer to one original.
      const byPosition = new Map<number, TranscriptRecord>()
      for (const n of decision.quotes) {
        const { quote: _excerpt, ...original } = sources[n - 1]!, sourcePosition = positions[n - 1]!
        byPosition.set(sourcePosition, { ...original, sourcePosition })
      }
      const shown = [...byPosition.values()].sort((a, b) => a.sourcePosition! - b.sourcePosition!)
      const frame = windowFrame(verificationContext, scope, maxChars)
      const repair = yield* writeChecked(reasoner, { frame, stage: "answer", basis: "cited", messages: shown }, maxChars)
      if (repair.kind !== "answer") return repair.kind === "refused" ? botReply(ui.refused) : unverified()
      return publish([repair.text], shown.map(r => r.sourcePosition!))
    }
  } else if ((yield* service.verify!(check)) !== true) return unverified()
  return publish([answer, ...quotes], positions)
})
