import { DateTime } from "effect"
import type { Summary } from "./core.js"
import { replyText } from "./reply-text.js"
import { uiLanguage, type UiLanguage } from "./language.js"

export interface SummaryReport {
  readonly language: string
  /** UTC epoch milliseconds as in HistoryQuery. */
  readonly window: { readonly kind: "count"; readonly requestedCount: number; readonly before: number } |
    { readonly kind: "time"; readonly since: number; readonly before: number }
  readonly included: number
  readonly coverage: { readonly complete: boolean; readonly note: string }
  /** Present when older eligible rows were not searched due to the configured rolling-window cap. */
  readonly truncated?: { readonly limit: number }
  readonly summary: Summary | null
}

const labels = {
  en: { title: "Chat summary", included: "Messages included", partial: "History may be incomplete", events: "Events", people: "Participants", topics: "Discussions", agreement: "Agreement", open: "Unresolved", empty: "No messages were available in this window." },
  tr: { title: "Sohbet özeti", included: "İncelenen mesaj", partial: "Geçmiş eksik olabilir", events: "Olaylar", people: "Katılımcılar", topics: "Konular", agreement: "Uzlaşı", open: "Açık kalanlar", empty: "Bu aralıkta incelenecek mesaj yok." },
  sv: { title: "Chattsammanfattning", included: "Antal meddelanden", partial: "Historiken kan vara ofullständig", events: "Händelser", people: "Deltagare", topics: "Diskussioner", agreement: "Enighet", open: "Olösta frågor", empty: "Inga meddelanden fanns i intervallet." },
  es: { title: "Resumen del chat", included: "Mensajes incluidos", partial: "El historial puede estar incompleto", events: "Eventos", people: "Participantes", topics: "Debates", agreement: "Acuerdo", open: "Cuestiones pendientes", empty: "No hay mensajes disponibles en este intervalo." }
} satisfies Record<UiLanguage, object>
const symbols = { title: "💬", included: "💬", partial: "⚠ ◌", events: "📅", people: "👥", topics: "💭", agreement: "✓", open: "?", empty: "∅" }

/** Only the renderer may add line breaks or styling. Keep literal punctuation in plain text. */
const inline = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim()
interface Style {
  text(value: string): string
  heading(value: string): string
  detail(value: string): string
}
const plain = (s: string) => s
const plainStyle: Style = { text: plain, heading: plain, detail: plain }

export function renderSummary(report: SummaryReport, style: Style = plainStyle): string {
  const ui = uiLanguage(report.language), l = ui ? labels[ui] : symbols
  const w = report.window, safe = (s: string) => style.text(inline(s))
  const utc = (t: number) => DateTime.formatIso(DateTime.makeUnsafe(t))
  const scope = w.kind === "count" ? `${report.included}/${w.requestedCount}` : `${report.included} · ${utc(w.since)} → ${utc(w.before)}`
  const lines = [style.heading(l.title), style.detail(`${l.included}: ${scope}`)]
  if (report.truncated) lines.push(style.detail(replyText(report.language).limitedHistory(report.truncated.limit)))
  else if (!report.coverage.complete) lines.push(style.detail(l.partial))
  const s = report.summary
  if (!s) return [...lines, l.empty].join("\n")
  const section = (name: string, rows: string[]) => { if (rows.length) lines.push("", style.heading(name), ...rows) }
  const bullets = (items: readonly string[]) => items.map(safe).filter(Boolean).map(item => "• " + item)
  section(l.events, bullets(s.events))
  section(l.people, s.participants.flatMap(person => {
    const contributions = bullets(person.contributions)
    return contributions.length ? [style.heading(safe(person.speaker)), ...contributions] : []
  }))
  section(l.topics, s.discussions.flatMap(topic => {
    const body = bullets(topic.points)
    if (topic.agreement.trim()) body.push(`${l.agreement}: ${safe(topic.agreement)}`)
    if (topic.disagreementOrUncertainty.trim()) body.push(`${l.open}: ${safe(topic.disagreementOrUncertainty)}`)
    return body.length ? [style.heading(safe(topic.topic)), ...body] : []
  }))
  return lines.join("\n")
}
