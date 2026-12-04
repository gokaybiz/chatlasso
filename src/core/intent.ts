import { Schema } from "effect"
import { MAX_NOTE_CHARS } from "./memory.js"
import { MAX_UTTERANCE_CHARS } from "./message.js"
import { parseWindow, type MessageWindow } from "./windows.js"

export const IntentPlanSchema = Schema.Struct({
  kind: Schema.Literals(["chat", "summary", "ask", "remember", "recall", "forget", "help", "clarify", "refuse"]),
  window: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String)
})
export type IntentPlan = typeof IntentPlanSchema.Type
const decodePlan = Schema.decodeUnknownSync(IntentPlanSchema, { onExcessProperty: "error" })

export interface HistoryIntent {
  readonly kind: "summary" | "ask"
  readonly window: MessageWindow
  /** A defaulted window may inherit the cutoff of the delivered reply. */
  readonly explicitWindow: boolean
}
export type ResolvedIntent =
  | { readonly kind: "chat" | "recall" | "help" | "clarify" | "refuse" }
  | HistoryIntent
  | { readonly kind: "remember" | "forget"; readonly text: string }

/** Validate an untrusted semantic proposal and reduce it to a closed host-side action. */
export function resolveIntent(plan: unknown, utterance: string, max: number): ResolvedIntent | undefined {
  if (typeof utterance !== "string" || !utterance.trim() || utterance.length > MAX_UTTERANCE_CHARS || !Number.isSafeInteger(max) || max < 1) return
  let decoded: IntentPlan
  try {
    decoded = decodePlan(plan)
  } catch { return }

  if (decoded.kind === "summary" || decoded.kind === "ask") {
    if (decoded.text !== null) return
    const window: MessageWindow | undefined = decoded.window === null
      ? { kind: "count", count: Math.min(50, max) } : parseWindow(decoded.window, max)
    return window && { kind: decoded.kind, window, explicitWindow: decoded.window !== null }
  }
  if (decoded.kind === "remember" || decoded.kind === "forget") {
    const text = decoded.text
    if (decoded.window !== null || text === null || text.length === 0 || text.length > MAX_NOTE_CHARS || text.includes("\0") || text !== text.trim() || !utterance.includes(text)) return
    return { kind: decoded.kind, text }
  }
  if (decoded.window !== null || decoded.text !== null) return
  return { kind: decoded.kind }
}
