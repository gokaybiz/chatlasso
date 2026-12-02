import { DateTime } from "effect"

export const MAX_MESSAGES = 20_000
const units = ["seconds", "minutes", "hours", "days", "weeks", "months", "years"] as const
type Unit = typeof units[number]
type TimeWindow = { readonly kind: "time"; readonly amount: number; readonly unit: Unit }
export type MessageWindow = { readonly kind: "count"; readonly count: number } | TimeWindow

/** Consume only the window prefix; the rest of a question retains its original spelling and whitespace. */
export function parseWindow(input: string, maxCount: number): { window: MessageWindow; rest: string } | undefined {
  const match = /^(\d+)([a-z]*)(?=\s|$)/i.exec(input)
  if (!match) return
  const amount = Number(match[1])
  if (!Number.isSafeInteger(amount) || amount <= 0) return
  const rest = input.slice(match[0].length).trimStart()
  const suffix = match[2]!
  const candidate = (suffix || /^\S+/.exec(rest)?.[0] || "").toLowerCase()
  const unit = suffix.toLowerCase() === "h" ? "hours" : units.find(u => candidate === u || candidate === u.slice(0, -1))
  if (unit) return { window: { kind: "time", amount, unit }, rest: suffix ? rest : rest.slice(candidate.length).trimStart() }
  if (!suffix && amount <= Math.min(maxCount, MAX_MESSAGES)) return { window: { kind: "count", count: amount }, rest }
}

/** Calendar arithmetic on the message's UTC instant, never on a worker's current clock. */
export function timeSince(anchor: DateTime.Utc, { amount, unit }: TimeWindow): number | undefined {
  const result = DateTime.toEpochMillis(DateTime.subtract(anchor, { [unit]: amount }))
  return Number.isFinite(result) ? result : undefined
}

export function largerWindow(window: MessageWindow, maxCount: number, anchor: DateTime.Utc): string | undefined {
  if (window.kind === "count") return window.count < maxCount ? String(Math.min(window.count * 2, maxCount)) : undefined
  const amount = window.amount * 2
  if (Number.isSafeInteger(amount) && timeSince(anchor, { ...window, amount }) !== undefined) return `${amount} ${window.unit}`
}
