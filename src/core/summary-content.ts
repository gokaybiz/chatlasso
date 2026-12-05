import { Schema } from "effect"
import { uiLanguage, type UiLanguage } from "./language.js"
import type { TranscriptRecord } from "./questions.js"

export const SummarySchema = Schema.Struct({
  participants: Schema.Array(Schema.Struct({ speaker: Schema.String, contributions: Schema.Array(Schema.String) })),
  events: Schema.Array(Schema.String),
  discussions: Schema.Array(Schema.Struct({
    topic: Schema.String, points: Schema.Array(Schema.String), agreement: Schema.String, disagreementOrUncertainty: Schema.String
  }))
})
export type Summary = typeof SummarySchema.Type

/** Only the renderer may add line breaks or styling. Keep literal punctuation in source material. */
export const summaryLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim()
export const hasVisibleSummaryText = (s: string) =>
  /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(s.replace(/\p{Default_Ignorable_Code_Point}/gu, ""))

export function hasSummaryContent(summary: Summary): boolean {
  const visible = hasVisibleSummaryText
  return summary.events.some(visible) || summary.participants.some(person => person.contributions.some(visible)) ||
    summary.discussions.some(topic => topic.points.some(visible) || visible(topic.agreement) || visible(topic.disagreementOrUncertainty))
}

const labels = {
  en: ["Excerpts from the chat", "The selected messages have no visible text."],
  tr: ["Sohbetten alıntılar", "Seçilen mesajlarda görünür metin yok."],
  sv: ["Citat från chatten", "De valda meddelandena har ingen synlig text."],
  es: ["Fragmentos del chat", "Los mensajes seleccionados no tienen texto visible."]
} as const satisfies Record<UiLanguage, readonly [string, string]>

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  let end = max
  // Do not split a surrogate pair; prefer a word boundary near the end of the excerpt.
  if (/[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--
  const space = text.lastIndexOf(" ", end)
  return text.slice(0, space >= end * 0.7 ? space : end).trimEnd()
}

const wordSegments = new Intl.Segmenter(undefined, { granularity: "word" })

/** A labelled extract, never generated conclusions. Choose one distinct source per chronological band. */
export function extractSummary(records: readonly TranscriptRecord[], language: string): Summary {
  const ui = uiLanguage(language)
  const [label, unreadable] = ui ? labels[ui] : ["❝…❞ · Excerpts", "💬 ∅ 🔤"]
  const candidates: { quote: string; score: number }[] = [], seen = new Set<string>()
  for (const row of records) {
    // Clip only after the first visible character, not inside a long run of invisible padding.
    const text = summaryLine(row.text).replace(/^[\p{Default_Ignorable_Code_Point}\s]+/u, "")
    if (!text) continue
    const excerpt = clip(text, 220), key = excerpt.normalize("NFC").toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    // Prefer self-contained statements over acknowledgements or bare links if there are any.
    const words = new Set<string>()
    for (const part of wordSegments.segment(key.replace(/https?:\/\/\S+/giu, ""))) if (part.isWordLike) words.add(part.segment)
    const speaker = summaryLine(row.speaker), shortName = clip(speaker, 48)
    const name = hasVisibleSummaryText(shortName) ? shortName + (shortName !== speaker ? "…" : "") : "💬"
    const cut = excerpt !== text
    candidates.push({ quote: `${name}: “${excerpt}”${cut ? " […]" : ""}`,
      score: Math.min(words.size, 16) * 2 + Number(!cut) })
  }
  if (!candidates.length) return { participants: [], events: [unreadable], discussions: [] }
  const statements = candidates.filter(row => row.score >= 6) // three distinct words, when available
  const pool = statements.length ? statements : candidates, count = Math.min(4, pool.length)
  const points: string[] = []
  for (let band = 0; band < count; band++) {
    const start = Math.floor(band * pool.length / count), end = Math.floor((band + 1) * pool.length / count)
    let best = pool[start]!
    for (let i = start + 1; i < end; i++) if (pool[i]!.score >= best.score) best = pool[i]!
    points.push(best.quote)
  }
  return { participants: [], events: [], discussions: [{ topic: label, points, agreement: "", disagreementOrUncertainty: "" }] }
}
