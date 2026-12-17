import { DateTime } from "effect"
import type { ChatMessage } from "../message.js"

export const MAX_MESSAGES = 20_000
export const DEFAULT_HISTORY_MESSAGES = 100
export const MAX_AUTOMATIC_HISTORY_MESSAGES = 500
const units = ["seconds", "minutes", "hours", "days", "weeks", "months", "years"] as const
type Unit = typeof units[number]
type TimeWindow = { readonly kind: "time"; readonly amount: number; readonly unit: Unit }
export type CalendarWindow = { readonly kind: "dates"; readonly since: number; readonly until: number }
export interface QuotedNeighborhood {
  readonly kind: "quoted-neighborhood"
  readonly sourceTime: number
  readonly since: number
  readonly until: number
  readonly beforeLimit: number
  readonly afterLimit: number
}
export type MessageWindow = { readonly kind: "count"; readonly count: number } | TimeWindow
export type HistoryWindow = MessageWindow | CalendarWindow

export interface IntentClockContext {
  readonly instant: string
  readonly timeZone: string
  readonly local: string
}

export const intentClockContext = (anchor: number): IntentClockContext | undefined => {
  if (!Number.isFinite(anchor)) return
  const date = new Date(anchor)
  if (!Number.isFinite(date.getTime())) return
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (!timeZone) return
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date)
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return { instant: date.toISOString(), timeZone, local: `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}` }
}

/** Resolve strict local wall-clock bounds, rejecting gaps, folds, invalid dates and future endpoints. */
export function parseLocalInterval(input: string, anchor: number, timeZone: string): CalendarWindow | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\.\.(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|now)$/u.exec(input)
  if (!match || !Number.isFinite(anchor)) return
  const resolve = (text: string): number | undefined => {
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/u.test(text)) return
    const [day, clock] = text.split("T") as [string, string]
    const [year, month, date] = day.split("-").map(Number), [hour, minute] = clock.split(":").map(Number)
    const nominal = Date.UTC(year!, month! - 1, date!, hour!, minute!)
    if (new Date(nominal).toISOString().slice(0, 16) !== text) return
    const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    const matches: number[] = []
    for (let candidate = nominal - 16 * 60 * 60_000; candidate <= nominal + 16 * 60 * 60_000; candidate += 60_000) {
      const p = Object.fromEntries(format.formatToParts(new Date(candidate)).map(part => [part.type, part.value]))
      if (`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` === text) matches.push(candidate)
    }
    return matches.length === 1 ? matches[0] : undefined
  }
  const since = resolve(match[1]!)
  const until = match[2] === "now" ? anchor : resolve(match[2]!)
  if (since === undefined || until === undefined || since >= until || since > anchor || until > anchor) return
  return { kind: "dates", since, until }
}

/** Parse a complete normalized UTC date or inclusive range; the returned upper bound is exclusive. */
export function parseCalendarWindow(input: string, anchor: number): CalendarWindow | undefined {
  const value = input.trim()
  const match = /^(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?$/u.exec(value)
  if (!match) return
  const day = (text: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) return
    const parsed = DateTime.make(`${text}T00:00:00.000Z`)
    if (parsed._tag !== "Some" || DateTime.formatIsoDate(parsed.value) !== text || DateTime.toEpochMillis(parsed.value) > anchor) return
    return parsed.value
  }
  const from = day(match[1]!), through = day(match[2] ?? match[1]!)
  if (!from || !through || match[1]! > (match[2] ?? match[1]!)) return
  return { kind: "dates", since: DateTime.toEpochMillis(from), until: DateTime.toEpochMillis(DateTime.add(through, { days: 1 })) }
}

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
