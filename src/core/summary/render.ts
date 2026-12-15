import { DateTime } from "effect"
import { copyFor, replyText } from "../i18n/catalog.js"
import { hasSummaryContent, hasVisibleSummaryText, summaryLine, type Summary } from "./content.js"

export interface SummaryReport {
  readonly language: string
  /** UTC epoch milliseconds as in HistoryQuery. */
  readonly window: { readonly kind: "count"; readonly requestedCount: number; readonly before: number } |
    { readonly kind: "time"; readonly since: number; readonly before: number }
  readonly included: number
  readonly coverage: { readonly complete: boolean; readonly note: string }
  /** Present when older eligible rows were not searched due to the configured time-window cap. */
  readonly truncated?: { readonly limit: number }
  readonly summary: Summary | null
}

interface Style {
  text(value: string): string
  /** Formatting for model-authored prose, distinct from escaped source labels. */
  prose?(value: string): string
  heading(value: string): string
  detail(value: string): string
}
const plain = (s: string) => s
const plainStyle: Style = { text: plain, heading: plain, detail: plain }

export function renderSummary(report: SummaryReport, style: Style = plainStyle): string {
  const l = copyFor(report.language).summary
  const w = report.window, safe = (s: string) => style.prose ? style.prose(summaryLine(s)) : style.text(summaryLine(s))
  const utc = (t: number) => DateTime.formatIso(DateTime.makeUnsafe(t))
  const scope = w.kind === "count" ? `${report.included}/${w.requestedCount}` : `${report.included} · ${utc(w.since)} → ${utc(w.before)}`
  const details = [style.detail(`${l.included}: ${scope}`)]
  if (report.truncated) details.push(style.detail(replyText(report.language).limitedHistory(report.truncated.limit)))
  const s = report.summary
  if (report.included === 0) return [style.heading(l.title), ...details, l.empty].join("\n")
  if (!s || !hasSummaryContent(s)) throw new Error("Cannot render a nonempty window without summary content")
  if (s.events.length === 1 && !s.participants.length && !s.discussions.length) {
    return [safe(s.events[0]!), ...details].join("\n")
  }
  const lines = [style.heading(l.title), ...details]
  const section = (name: string, rows: string[]) => { if (rows.length) lines.push("", style.heading(name), ...rows) }
  const bullets = (items: readonly string[]) => items.filter(hasVisibleSummaryText).map(item => "• " + safe(item))
  const headed = (name: string, body: string[]) => body.length && hasVisibleSummaryText(name) ? [style.heading(style.text(summaryLine(name))), ...body] : body
  section(l.events, bullets(s.events))
  section(l.people, s.participants.flatMap(person => {
    const contributions = bullets(person.contributions)
    return headed(person.speaker, contributions)
  }))
  section(l.topics, s.discussions.flatMap(topic => {
    const body = bullets(topic.points)
    if (hasVisibleSummaryText(topic.agreement)) body.push(`${l.agreement}: ${safe(topic.agreement)}`)
    if (hasVisibleSummaryText(topic.disagreementOrUncertainty)) body.push(`${l.open}: ${safe(topic.disagreementOrUncertainty)}`)
    return headed(topic.topic, body)
  }))
  return lines.join("\n")
}
