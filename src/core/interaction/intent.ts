import { Option, Schema } from "effect"
import { MAX_NOTE_CHARS } from "../ports/memory.js"
import { MAX_UTTERANCE_CHARS } from "../message.js"
import { decideSummaryScope, type SummaryDecision, type SummarySlot } from "../summary/scope.js"
import { parseWindow, type MessageWindow } from "../conversation/windows.js"

export const IntentPlanSchema = Schema.Struct({
  kind: Schema.Literals(["chat", "summary", "ask", "remember", "recall", "forget", "countCharacters", "countWords", "countLetter", "readLink", "help", "clarify", "refuse"]),
  window: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  needle: Schema.optional(Schema.NullOr(Schema.String))
})
export type IntentPlan = typeof IntentPlanSchema.Type
const decodePlan = Schema.decodeUnknownOption(IntentPlanSchema, { onExcessProperty: "error" })
export const intentInput = (utterance: string, missing?: SummarySlot["missing"]) =>
  missing === undefined ? { utterance } : { utterance, missingSummaryArgument: missing }

export interface AskIntent {
  readonly kind: "ask"
  readonly window: MessageWindow
  /** A defaulted window may inherit the cutoff of the delivered reply. */
  readonly explicitWindow: boolean
}
export type ResolvedIntent =
  | { readonly kind: "chat" | "recall" | "help" | "clarify" | "refuse" }
  | SummaryDecision | AskIntent
  | { readonly kind: "remember" | "forget"; readonly text: string }
  | { readonly kind: "countCharacters" | "countWords"; readonly text: string }
  | { readonly kind: "countLetter"; readonly text: string; readonly needle: string }
  | { readonly kind: "readLink"; readonly text: string }

/** Validate an untrusted semantic proposal and reduce it to a closed host-side action. */
export function resolveIntent(plan: unknown, utterance: string, max: number, anchor: number, pending?: SummarySlot): ResolvedIntent | undefined {
  if (typeof utterance !== "string" || !utterance.trim() || utterance.length > MAX_UTTERANCE_CHARS || !Number.isSafeInteger(max) || max < 1) return
  const proposal = decodePlan(plan)
  if (Option.isNone(proposal)) return
  const decoded = proposal.value
  if ((decoded.window !== null && decoded.window.length > MAX_UTTERANCE_CHARS) ||
      (decoded.text !== null && decoded.text.length > MAX_UTTERANCE_CHARS)) return

  if (decoded.kind === "summary") {
    // Unused bounded text on an unscoped proposal cannot supply or authorize a summary window.
    if (decoded.window === null) return decideSummaryScope(null, max, anchor, pending)
    return decoded.text === null ? decideSummaryScope(decoded.window, max, anchor, pending) : undefined
  }
  if (pending) return // an argument reply can never switch operations
  if (decoded.kind === "ask") {
    if (decoded.text !== null) return
    const window: MessageWindow | undefined = decoded.window === null
      ? { kind: "count", count: Math.min(50, max) } : parseWindow(decoded.window, max)
    return window && { kind: decoded.kind, window, explicitWindow: decoded.window !== null }
  }
  if (["countCharacters", "countWords", "countLetter", "readLink"].includes(decoded.kind)) {
    if (decoded.window !== null || decoded.text === null || decoded.needle !== undefined && decoded.needle !== null) {
      if (decoded.kind !== "countLetter" || decoded.window !== null || decoded.text === null || typeof decoded.needle !== "string") return
    }
    if (decoded.kind === "countLetter") {
      const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(decoded.needle ?? "")]
      if (segments.length !== 1 || !decoded.needle || !utterance.includes(decoded.text) || !utterance.includes(decoded.needle)) return
      return { kind: "countLetter", text: decoded.text, needle: decoded.needle }
    }
    if (decoded.needle !== undefined && decoded.needle !== null) return
    if (!decoded.text || !utterance.includes(decoded.text)) return
    return { kind: decoded.kind, text: decoded.text } as ResolvedIntent
  }
  if (decoded.needle !== undefined && decoded.needle !== null) return
  if (decoded.kind === "remember" || decoded.kind === "forget") {
    const text = decoded.text
    if (decoded.window !== null || text === null || text.length === 0 || text.length > MAX_NOTE_CHARS || text.includes("\0") || text !== text.trim() || !utterance.includes(text)) return
    return { kind: decoded.kind, text }
  }
  if (decoded.window !== null || decoded.text !== null) return
  if (decoded.kind === "countCharacters" || decoded.kind === "countWords" || decoded.kind === "countLetter" || decoded.kind === "readLink") return
  return { kind: decoded.kind }
}
