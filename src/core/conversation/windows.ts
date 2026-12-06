import { DateTime } from "effect"
import type { ChatMessage } from "../message.js"

export const MAX_MESSAGES = 20_000
const units = ["seconds", "minutes", "hours", "days", "weeks", "months", "years"] as const
type Unit = typeof units[number]
type TimeWindow = { readonly kind: "time"; readonly amount: number; readonly unit: Unit }
export type MessageWindow = { readonly kind: "count"; readonly count: number } | TimeWindow

type Position = Pick<ChatMessage, "timestamp" | "sequence">
/** A calendar end is exclusive. The original request further limits every window, even at equal timestamps. */
export function inHistoryBounds(row: Position, root: Position, since?: number, until?: number): boolean {
  return (since === undefined || row.timestamp >= since) && (until === undefined || row.timestamp < until) &&
    (row.timestamp < root.timestamp || (row.timestamp === root.timestamp && row.sequence !== undefined &&
      root.sequence !== undefined && row.sequence < root.sequence))
}

/** Validate the entire scope field of a semantic plan. This never parses a user's question. */
export function parseWindow(input: string, maxCount: number): MessageWindow | undefined {
  const match = /^(\d+)(?:\s*([a-z]+))?$/i.exec(input.trimEnd())
  if (!match) return
  const amount = Number(match[1])
  if (!Number.isSafeInteger(amount) || amount <= 0) return
  const suffix = match[2]?.toLowerCase()
  if (!suffix) return amount <= Math.min(maxCount, MAX_MESSAGES) ? { kind: "count", count: amount } : undefined
  const unit = suffix === "h" ? "hours" : units.find(u => suffix === u || suffix === u.slice(0, -1))
  if (unit) return { kind: "time", amount, unit }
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
