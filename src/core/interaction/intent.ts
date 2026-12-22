import { DateTime, Option, Schema } from "effect"
import { ActivityIntentSchema, type ActivityIntent } from "../evidence/activity-reference.js"
import { MAX_NOTE_CHARS } from "../ports/memory.js"
import { MAX_UTTERANCE_CHARS } from "../message.js"
import { hasLetterOperands } from "./count-text.js"
import { decideSummaryScope, type SummaryDecision, type SummarySlot } from "../summary/scope.js"
import { DEFAULT_HISTORY_MESSAGES, parseCalendarWindow, parseLocalInterval, parseWindow, timeSince, type HistoryWindow, type IntentClockContext } from "../conversation/windows.js"

export const IntentPlanSchema = Schema.Struct({
  kind: Schema.Literals(["chat", "summary", "ask", "remember", "listNotes", "recall", "forget", "countCharacters", "countWords", "countLetter", "readLink", "weather", "calculate", "project", "privateIdentity", "help", "clarify", "refuse"]),
  window: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  activity: Schema.optional(Schema.NullOr(ActivityIntentSchema)),
  needle: Schema.optional(Schema.NullOr(Schema.String)),
  // Optional for custom providers; the built-in generation contract requires the field.
  replyLanguage: Schema.optional(Schema.NullOr(Schema.String))
})
export type IntentPlan = typeof IntentPlanSchema.Type
const decodePlan = Schema.decodeUnknownOption(IntentPlanSchema, { onExcessProperty: "error" })
export function decodeIntentPlan(plan: unknown): IntentPlan | undefined {
  const decoded = decodePlan(plan)
  return Option.isSome(decoded) ? decoded.value : undefined
}
export interface IntentParentContext {
  /** Confirmed bot exchange, offered only to interpret the current request. */
  readonly question: string
  readonly response: string
  readonly clarifications?: import("../calculation.js").CalculationParent["clarifications"]
}
export const intentInput = (utterance: string, missing?: SummarySlot["missing"], parent?: IntentParentContext, clock?: IntentClockContext, addressedForm?: string) => ({
  utterance,
  ...(addressedForm && { addressedForm }),
  ...(missing !== undefined && { missingSummaryArgument: missing }),
  ...(parent && { parentContext: parent }),
  ...(clock && { clock })
})

export interface AskIntent {
  readonly kind: "ask"
  readonly window: HistoryWindow
  /** A defaulted window may inherit the cutoff of the delivered reply. */
  readonly explicitWindow: boolean
  readonly activity?: ActivityIntent
}
export type ResolvedIntent =
  | { readonly kind: "chat" | "listNotes" | "recall" | "project" | "help" | "clarify" | "refuse" }
  | SummaryDecision | AskIntent
  | { readonly kind: "remember" | "forget"; readonly text: string }
  | { readonly kind: "countCharacters" | "countWords"; readonly text: string }
  | { readonly kind: "countLetter"; readonly text: string; readonly needle: string }
  | { readonly kind: "readLink"; readonly text: string }
  | { readonly kind: "weather" | "calculate" | "privateIdentity" }

/** Validate an untrusted semantic proposal and reduce it to a closed host-side action. */
export function resolveIntent(plan: unknown, utterance: string, max: number, anchor: number, pending?: SummarySlot, clock?: IntentClockContext): ResolvedIntent | undefined {
  const decoded = decodeIntentPlan(plan)
  return decoded && resolveDecodedIntent(decoded, utterance, max, anchor, pending, clock)
}

/** Reduce an already strictly decoded proposal without re-reading untrusted fields. */
export function resolveDecodedIntent(decoded: IntentPlan, utterance: string, max: number, anchor: number, pending?: SummarySlot, clock?: IntentClockContext): ResolvedIntent | undefined {
  if (typeof utterance !== "string" || !utterance.trim() || utterance.length > MAX_UTTERANCE_CHARS || !Number.isSafeInteger(max) || max < 1) return
  if ((decoded.window !== null && decoded.window.length > MAX_UTTERANCE_CHARS) ||
      (decoded.text !== null && decoded.text.length > MAX_UTTERANCE_CHARS) ||
      (decoded.needle !== undefined && decoded.needle !== null && decoded.needle.length > MAX_UTTERANCE_CHARS)) return
  if (decoded.kind !== "countLetter" && decoded.needle !== undefined && decoded.needle !== null) return
  if (decoded.kind === "privateIdentity") {
    return decoded.window === null && decoded.text === null && decoded.activity == null ? { kind: "privateIdentity" } : undefined
  }

  if (decoded.kind !== "ask" && decoded.activity != null) return
  if (decoded.kind === "summary") {
    // Unused bounded text on an unscoped proposal cannot supply or authorize a summary window.
    if (decoded.window === null) return decideSummaryScope(null, max, anchor, pending)
    return decoded.text === null ? decideSummaryScope(decoded.window, max, anchor, pending, clock) : undefined
  }
  if (pending) return // an argument reply can never switch operations
  if (decoded.kind === "ask") {
    if (decoded.text !== null) return
    const window: HistoryWindow | undefined = decoded.window === null
      ? { kind: "count", count: Math.min(DEFAULT_HISTORY_MESSAGES, max) } : parseWindow(decoded.window, max) ?? parseCalendarWindow(decoded.window, anchor) ?? (clock ? parseLocalInterval(decoded.window, anchor, clock.timeZone) : undefined)
    if (window?.kind === "time") {
      const cutoff = DateTime.make(anchor)
      if (Option.isNone(cutoff) || timeSince(cutoff.value, window) === undefined) return
    }
    return window && { kind: decoded.kind, window, explicitWindow: decoded.window !== null,
      ...(decoded.activity && { activity: decoded.activity }) }
  }
  if (decoded.kind === "countLetter") {
    if (pending || decoded.window !== null || !decoded.text || typeof decoded.needle !== "string" || !decoded.needle) return
    if (!hasLetterOperands(utterance, decoded.text, decoded.needle)) return
    return { kind: "countLetter", text: decoded.text, needle: decoded.needle }
  }
  if (decoded.kind === "countCharacters" || decoded.kind === "countWords" || decoded.kind === "readLink") {
    if (pending || decoded.window !== null || !decoded.text || !utterance.includes(decoded.text)) return
    return { kind: decoded.kind, text: decoded.text }
  }
  if (decoded.kind === "remember" || decoded.kind === "forget") {
    const text = decoded.text
    if (decoded.window !== null || text === null || text.length === 0 || text.length > MAX_NOTE_CHARS || text.includes("\0") || text !== text.trim() || !utterance.includes(text)) return
    return { kind: decoded.kind, text }
  }
  if (decoded.window !== null || decoded.text !== null) return
  if (decoded.kind === "calculate" && decoded.needle !== null) return
  if (decoded.kind === "weather" && decoded.needle != null) return
  return { kind: decoded.kind }
}
