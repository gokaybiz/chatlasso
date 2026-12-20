import { Effect, Schema } from "effect"
import type { HistoryWindow, QuotedNeighborhood } from "../conversation/windows.js"
import type { DialogueContext, TranscriptRecord } from "./questions.js"
import type { ParticipantHint } from "./participants.js"
import type { ActivityIntent } from "./activity-reference.js"
import type { LanguageContext } from "../i18n/language.js"
import type { QuotedSubject } from "../interaction/quoted-task.js"
import type { AmbientContext } from "./questions.js"
import { MAX_ANSWER_CHARS } from "../conversation/reply.js"
import { omitInventedOrdinals, omitSourceMarkers } from "./source-markers.js"

export interface WindowScope {
  readonly window?: HistoryWindow
  /** A bounded, source-centered pair of reads; unlike a count, it has two independent bounds. */
  readonly neighborhood?: QuotedNeighborhood
  /** Inclusive UTC lower bound of a time window; a count has no fixed duration. */
  readonly start?: string
  readonly end: string
  readonly available: number
  readonly complete: boolean
}
export interface WindowFrame {
  readonly question: string
  readonly subject?: QuotedSubject
  readonly scope: WindowScope
  readonly dialogue?: DialogueContext
  readonly ambientContext?: AmbientContext
  readonly previousReply?: string
  readonly participantHints?: readonly ParticipantHint[]
  /** Public-only hint derived from an exact, verified native mention in this request. */
  readonly recentSpeaker?: ParticipantHint & { readonly available: boolean }
  /** Set only after the semantic planner selects the participant-assessment route. */
  readonly assessment?: true
  readonly requesterSenderHash?: string
  /** Existing whole-group leaderboard, offered as a choice, not a match for the user's intent. */
  readonly groupReport?: ActivityIntent
}
interface WindowNote { readonly start: number; readonly count: number; readonly text: string }
export type WindowPacket = { readonly frame: WindowFrame } & (
  | { readonly stage: "answer" | "observe"; readonly messages: readonly TranscriptRecord[]; readonly start?: number;
      /** A repair sees only selected original citations, never the rest of the window. */
      readonly basis?: "cited"; readonly notes?: never }
  | { readonly stage: "combine"; readonly notes: readonly WindowNote[]; readonly messages?: never; readonly start?: never; readonly basis?: never }
)
export const WindowRouteSchema = Schema.Literals(["passages", "window", "groupReport", "recentSpeaker"])
export const WindowDraftSchema = Schema.Struct({ status: Schema.Literals(["ok", "insufficient", "refused"]), text: Schema.String })
export type WindowRoute = typeof WindowRouteSchema.Type
export type WindowDraft = typeof WindowDraftSchema.Type
export interface WindowReasoner {
  plan(frame: WindowFrame, language?: LanguageContext): Effect.Effect<WindowRoute, Error>
  write(packet: WindowPacket, language?: LanguageContext): Effect.Effect<WindowDraft, Error>
  check(packet: WindowPacket, proposal: string, language?: LanguageContext): Effect.Effect<boolean, Error>
}
const decodeDraft = Schema.decodeUnknownEffect(WindowDraftSchema, { onExcessProperty: "error" })
export const decodeWindowRoute = Schema.decodeUnknownEffect(WindowRouteSchema)
const reserve = (max: number) => Math.min(MAX_ANSWER_CHARS + 24, Math.floor(max / 4))
type Outcome = { readonly kind: "answer"; readonly text: string } | { readonly kind: "refused" | "tooLarge" }
  | { readonly kind: "missing"; readonly inspected: number } | { readonly kind: "unverified"; readonly inspected: number }

/** Size each original exactly once, including escaping, separators and the actual packet header. */
export function windowBatches(frame: WindowFrame, messages: readonly TranscriptRecord[], max: number, headroom = reserve(max)) {
  const budget = max - headroom, batches: { start: number; messages: readonly TranscriptRecord[] }[] = []
  const limit = Math.min(320, Math.ceil(messages.length / 1_000) * 16)
  const base = JSON.stringify({ frame, stage: "observe", start: 1, messages: [] }).length - 1
  let first = 0, used = base + 1
  for (const [i, row] of messages.entries()) {
    const size = JSON.stringify(row).length
    if (used + (i > first ? 1 : 0) + size > budget) {
      if (first === i || batches.length + 1 >= limit) return
      batches.push({ start: first + 1, messages: messages.slice(first, i) })
      first = i; used = base + String(i + 1).length
      if (used + size > budget) return
    }
    used += (i > first ? 1 : 0) + size
  }
  if (first < messages.length) batches.push({ start: first + 1, messages: messages.slice(first) })
  return batches
}

// The same packet, including its scope and any restrictions, must support the exact proposed text.
export const writeChecked = Effect.fnUntraced(function*(reasoner: WindowReasoner, packet: WindowPacket, max: number,
  originals: readonly TranscriptRecord[] = packet.messages ?? []): Effect.fn.Return<Outcome, Error> {
  if (JSON.stringify(packet).length > max) return { kind: "tooLarge" }
  const draft = yield* decodeDraft(yield* reasoner.write(packet)), proposed = draft.text.trim()
  const unverified = () => ({ kind: "unverified" as const, inspected: packet.stage === "combine"
    ? packet.notes.reduce((n, batch) => n + batch.count, 0) : packet.messages.length })
  if (draft.status !== "ok") {
    if (proposed) return yield* Effect.fail(new Error("Unexpected text for a declined context response"))
    return draft.status === "refused" ? { kind: "refused" } : { kind: "missing", inspected: packet.stage === "combine"
      ? packet.notes.reduce((n, batch) => n + batch.count, 0) : packet.messages.length }
  }
  if (!proposed || proposed.length > MAX_ANSWER_CHARS) return yield* Effect.fail(new Error("Invalid grounded context response"))
  // Notes are internal. For a reader-facing reply, check the text after removing private citation decorations.
  const text = packet.stage === "observe" ? proposed : omitSourceMarkers(omitInventedOrdinals(proposed, originals),
    n => n >= 1 && n <= originals.length || originals.some(r => r.sourcePosition === n || r.replyToPosition === n),
    originals.flatMap(r => [r.text, r.speaker]))
  if (!text) return unverified()
  if (JSON.stringify({ ...packet, proposal: text }).length > max) return { kind: "tooLarge" }
  return (yield* reasoner.check(packet, text)) === true ? { kind: "answer", text } : unverified()
})

/** Transport plumbing only. All task-specific observations and the final answer are written by the model. */
export const reasonOverWindow = Effect.fn("ChatLasso.reasonOverWindow")(function*(reasoner: WindowReasoner, frame: WindowFrame,
  messages: readonly TranscriptRecord[], max: number): Effect.fn.Return<Outcome, Error> {
  const batches = windowBatches(frame, messages, max)
  if (!batches?.length) return { kind: "tooLarge" }
  if (batches.length === 1) return yield* writeChecked(reasoner, { frame, stage: "answer", start: 1, messages }, max)
  const notes: WindowNote[] = []
  for (const batch of batches) {
    const note = yield* writeChecked(reasoner, { frame, stage: "observe", ...batch }, max)
    if (note.kind === "unverified") return { ...note, inspected: batch.start - 1 + note.inspected }
    if (note.kind === "missing" && frame.assessment === true) {
      notes.push({ start: batch.start, count: batch.messages.length, text: "" })
      continue
    }
    if (note.kind === "missing") return { ...note, inspected: batch.start - 1 + note.inspected }
    if (note.kind !== "answer") return note // Never silently omit a batch or extrapolate from it.
    notes.push({ start: batch.start, count: batch.messages.length, text: note.text })
  }
  return yield* writeChecked(reasoner, { frame, stage: "combine", notes }, max, messages)
})
