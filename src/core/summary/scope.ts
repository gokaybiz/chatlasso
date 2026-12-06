import { DateTime, Option } from "effect"
import { parseWindow, timeSince, type MessageWindow } from "../conversation/windows.js"

export type SummaryWindow = MessageWindow | { readonly kind: "dates"; readonly since: number; readonly until: number }
export type SummarySlot =
  | { readonly missing: "scope" }
  | { readonly missing: "start"; readonly end: string }
  | { readonly missing: "end"; readonly start: string }
export type SummaryDecision = { readonly kind: "summary"; readonly window: SummaryWindow }
  | { readonly kind: "summary-needs-input"; readonly slot: SummarySlot }
export const needsScope = (slot: SummarySlot): SummaryDecision => ({ kind: "summary-needs-input", slot })

// Parse only a normalized argument or a complete literal in a known slot, never a fresh utterance.
const dayPattern = /^\d{4}-\d{2}-\d{2}$/u
function utcDay(text: string, anchor: number) {
  if (!dayPattern.test(text)) return
  const day = DateTime.make(text + "T00:00:00.000Z")
  if (Option.isSome(day) && DateTime.formatIsoDate(day.value) === text && DateTime.toEpochMillis(day.value) <= anchor) return day.value
}

// A malformed count, duration or ISO date isn't free text for a model to reinterpret as a different scope.
export const numericScopeLiteral = (text: string) => /^(?:[+\d.-][\d.\s+-]*(?:s(?:econds?)?|minutes?|h(?:ours?)?|days?|weeks?|months?|years?)?|\d+e[+-]?\d+|0x[\da-f]+)$/iu.test(text.trim())

/** Validate the entire scope; undefined means invalid or not canonical, never a default. */
export function decideSummaryScope(value: string | null, max: number, anchor: number,
  slot: SummarySlot = { missing: "scope" }): SummaryDecision | undefined {
  if (value === null) return needsScope(slot)
  let input = value.trim()
  const relative = parseWindow(input, max)
  if (relative) {
    if (relative.kind === "time") {
      const now = DateTime.make(anchor)
      if (Option.isNone(now) || timeSince(now.value, relative) === undefined) return
    }
    return { kind: "summary", window: relative }
  }
  const yearless = /^--(\d{2}-\d{2})\.\.--(\d{2}-\d{2})$/u.exec(input)
  if (yearless) {
    const root = DateTime.make(anchor)
    if (Option.isNone(root)) return
    const year = DateTime.formatIsoDate(root.value).slice(0, 4)
    input = `${year}-${yearless[1]}..${year}-${yearless[2]}`
  }
  const single = dayPattern.test(input)
  const pair = /^(\d{4}-\d{2}-\d{2})?\.\.(\d{4}-\d{2}-\d{2})?$/u.exec(input)
  if (!single && !pair?.[1] && !pair?.[2]) return
  const start = (single && slot.missing !== "end" ? input : pair?.[1]) ?? (slot.missing === "end" ? slot.start : "")
  const end = (single && slot.missing === "end" ? input : pair?.[2]) ?? (slot.missing === "start" ? slot.end : "")
  const from = utcDay(start, anchor), through = utcDay(end, anchor)
  if ((start && !from) || (end && !through)) return
  if (!from) return needsScope({ missing: "start", end })
  if (!through) return needsScope({ missing: "end", start })
  if (start > end) return
  return { kind: "summary", window: { kind: "dates", since: DateTime.toEpochMillis(from),
    until: DateTime.toEpochMillis(DateTime.add(through, { days: 1 })) } }
}
