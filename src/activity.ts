import { Effect } from "effect"
import type { ChatMessage } from "./core.js"
import { sampledTopics, type TopicInput, type TopicReport } from "./activity-topics.js"
import { uiLanguage } from "./language.js"
import { normalizedWords } from "./participants.js"

interface ActivityIntent { readonly topics: boolean; readonly top: number }

/** Recognize a distribution across speakers, not every question containing 'percentage' or 'top'. */
export function activityIntent(question: string): ActivityIntent | undefined {
  const q = normalizedWords(question).join(" ")
  const people = /\b(?:who|each|participants?|members?|speakers?|users?|kim\w*|kisi\w*|katilimci\w*|uye\w*|deltagar\w*|vem|participantes?|quien\w*|miembr\w*)\b/u.test(q)
  const messages = /\b(?:messages?|posts?|mesaj\w*|meddelande\w*|mensajes?)\b/u.test(q)
  const activity = /\b(?:participation|activity|active|aktif\w*|katilim\w*|aktiv\w*|actividad|activ[oa]s?|participacion)\b/u.test(q.replace(/\bkatilimci\w*\b/gu, ""))
  const rank = /\b(?:share\w*|percent\w*|counts?|how many|most|rank\w*|top|leaderboard|yuzde\w*|oran\w*|sirala\w*|kac|ne kadar|en (?:cok|aktif)|andel\w*|flest|mest|porcentaje\w*|mas)\b/u.test(q) || question.includes("%")
  const topics = people && /\b(?:topics?|subjects?|konu\w*|amne\w*|temas?)\b/u.test(q) && /\b(?:each|which|who|per|hangi|kim\w*|varje|cada)\b/u.test(q)
  const perSpeaker = people || /\b(?:by speaker|leaderboard|grup\w*|group|top \d+|ilk \d+)\b/u.test(q)
  if (!topics && !(perSpeaker && rank && (activity || messages))) return
  const requested = [...q.matchAll(/\b(?:top|ilk|topp)\s+(\d+)\b/gu)].at(-1)?.[1]
  return { topics, top: requested ? Math.max(1, Math.min(10, Number(requested))) : 10 }
}

/** Only carry a leaderboard forward for an actual ranking refinement; a quoted new question is not a rerun. */
export function followupActivity(original: string, clarification: string): ActivityIntent | undefined {
  const explicit = activityIntent(clarification)
  if (explicit) return explicit
  const root = activityIntent(original)
  if (!root) return
  const words = normalizedWords(clarification).join(" ")
  const top = /^(?:(?:sadece|yalnizca|only|just|show|show me|give me) )*(?:(?:ilk|top|topp) )?(\d+)(?: (?:kisi\w*|katilimci\w*|goster\w*|olsun|lutfen|people|speakers|participants|please|only))*$/u.exec(words)
  if (top) return { ...root, top: Math.min(10, Math.max(1, Number(top[1]))) }
  if (/^(?:(?:sadece|yalnizca|only|just) (?:yuzde\w*|oran\w*|sayi\w*|percentages|counts)|(?:counts|percentages) only)$/u.test(words)) return { ...root, topics: false }
}

const labels = {
  tr: { title: "Katılım", messages: "mesaj", topics: "Konu örnekleri (mesajlardan; kişisel ilgi alanı çıkarımı değil)", other: "Diğer", unknown: "Göndereni belli olmayan", sparse: "tekrarlanan ifade yok", example: "ör." },
  en: { title: "Participation", messages: "messages", topics: "Topic examples from sampled messages, not personal interests", other: "Others", unknown: "Unattributed", sparse: "no recurring phrase", example: "e.g." },
  sv: { title: "Deltagande", messages: "meddelanden", topics: "Ämnesexempel från ett urval av meddelanden", other: "Övriga", unknown: "Okänd avsändare", sparse: "inget återkommande uttryck", example: "t.ex." },
  es: { title: "Participación", messages: "mensajes", topics: "Ejemplos de temas en una muestra de mensajes", other: "Resto", unknown: "Sin remitente identificado", sparse: "sin expresión repetida", example: "p. ej." }
}
const symbols = { title: "👥", messages: "💬", topics: "💬 ≤48 / 👤", other: "…", unknown: "👤?", sparse: "—", example: "💬" }
const inline = (s: string, limit: number) => s.slice(0, limit).replace(/[\p{C}\s]+/gu, " ").replace(/[*_`~@]/gu, "").trim()
const stop = new Set(normalizedWords("the and for that this with from have were they them their about into what which when where who how you your are was has had not but all can will just today said discuss ile için gibi daha veya olan olarak konu konular hangi nedir nasıl bir bu şu ve da de mi ne kim çok var yok diye sonra önce evet hayır bence zaten böyle şöyle şöyleki şimdi biraz bugün kadar hakkında konuşalım konuşuyoruz benim senin bizim sizin değil bunu buna yine aynı yani mesaj abi tamam güzel ben sen biz siz ama hem için att och det den med som till inte har finns para por una uno las los del que con como hoy"))
type Phrase = { term: string; count: number; example: string }
const keyFor = (m: ChatMessage) => m.speakerKey === null ? null : m.speakerKey === undefined ? `label:${m.speaker}` : `key:${m.speakerKey}`
interface Group { key: string; label: string; count: number; seen: number; sampled: number; excerpts: string[]; phrases: Map<string, Phrase> }
const SAMPLE = 48

// Sample throughout the selected time span, not just the first messages or the first vocabulary learned.
function collectPhrases(messages: readonly ChatMessage[], ranked: readonly Group[], language: string) {
  const selected = new Map(ranked.map(g => [g.key, g]))
  const prevalence = new Map<string, number>()
  for (const m of messages) {
    const key = keyFor(m), group = key === null ? undefined : selected.get(key)
    if (!group) continue
    const n = Math.min(SAMPLE, group.count), index = group.seen++
    if (index !== Math.round(group.sampled * (group.count - 1) / Math.max(1, n - 1))) continue
    group.sampled++
    const example = inline(m.text.slice(0, 320).replace(/(?:https?:\/\/|www\.)\S+|@\S+/giu, " "), 110)
    if (example) group.excerpts.push(example)
    const sample = example.toLocaleLowerCase(language === "tr" ? "tr" : "en")
    const terms = new Set<string>()
    let previous = "", end = 0
    for (const match of sample.matchAll(/[\p{L}\p{M}]+/gu)) {
      const word = match[0]
      if (word.length < 3 || word.length > 32 || stop.has(normalizedWords(word)[0]!)) { previous = ""; continue }
      terms.add(word)
      if (previous && /^\s+$/u.test(sample.slice(end, match.index))) terms.add(`${previous} ${word}`)
      previous = word; end = match.index + word.length
    }
    for (const term of terms) {
      const item = group.phrases.get(term)
      if (item) item.count++
      else { group.phrases.set(term, { term, count: 1, example }); prevalence.set(term, (prevalence.get(term) ?? 0) + 1) }
    }
  }
  return prevalence
}

/** The model never computes the ranking. Topic labels are optional, bounded and attributable to one speaker. */
export const activityReport = Effect.fn("ChatSummarizer.activity")(function*(intent: ActivityIntent, messages: readonly ChatMessage[], language: string,
  describe?: (input: TopicInput) => Effect.Effect<TopicReport, Error>, maxChars = 12_000) {
  const groups = new Map<string, Group>()
  let unattributed = 0
  for (const m of messages) {
    const key = keyFor(m)
    if (key === null) { unattributed++; continue }
    const existing = groups.get(key)
    if (existing) { existing.count++; if (m.speakerName) existing.label = inline(m.speakerName, 64) || existing.label; continue }
    groups.set(key, { key, label: inline(m.speakerName || m.speaker, 64) || "👤", count: 1, seen: 0, sampled: 0, excerpts: [], phrases: new Map() })
  }
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "en") || a.key.localeCompare(b.key, "en"))
  const ranked = sorted.slice(0, intent.top), total = messages.length, code = uiLanguage(language), ui = code ? labels[code] : symbols
  const pct = new Intl.NumberFormat(code ?? "en", { style: "percent", maximumFractionDigits: 1 })
  const amount = (count: number) => `${count} (${pct.format(count / total)})`
  const labelCounts = new Map<string, number>(), ordinal = new Map<string, number>()
  for (const group of sorted) labelCounts.set(group.label, (labelCounts.get(group.label) ?? 0) + 1)
  const prevalence = intent.topics ? collectPhrases(messages, ranked, language) : undefined
  const themes = prevalence && describe ? yield* sampledTopics(ranked.map(g => g.excerpts), maxChars, describe) : undefined
  const lines = [`${ui.title} · ${total} ${ui.messages}`]
  if (prevalence && total) lines.push(ui.topics)
  for (const [i, g] of ranked.entries()) {
    const num = (ordinal.get(g.label) ?? 0) + 1; ordinal.set(g.label, num)
    const name = labelCounts.get(g.label)! > 1 ? `${g.label} (${num})` : g.label
    lines.push(`${i + 1}. ${name}: ${amount(g.count)}`)
    if (!prevalence) continue
    const theme = themes?.get(i + 1)
    if (theme) { lines.push(`   ${theme.label} · ${ui.example} ${theme.examples.map(s => `“${s}”`).join(" / ")}`); continue }
    // Repetition in distinct messages is required. Prefer phrases specific to this speaker over shared filler.
    const score = (p: Phrase) => p.count / prevalence.get(p.term)!
    const choices = [...g.phrases.values()].filter(p => p.count >= 2).sort((a, b) => score(b) - score(a) || Number(b.term.includes(" ")) - Number(a.term.includes(" ")) || a.term.localeCompare(b.term))
    const first = choices[0]
    if (!first) { lines.push(`   ${ui.sparse}`); continue }
    const words = new Set(first.term.split(" ")), next = choices.find(p => p.term.split(" ").every(w => !words.has(w)))
    lines.push(`   ${[first, ...(next ? [next] : [])].map(p => `“${p.term}”`).join(", ")} · ${ui.example} “${first.example}”`)
  }
  if (ranked.length < sorted.length) lines.push(`${ui.other} (${sorted.length - ranked.length}): ${amount(total - unattributed - ranked.reduce((n, g) => n + g.count, 0))}`)
  if (unattributed) lines.push(`${ui.unknown}: ${amount(unattributed)}`)
  return lines.join("\n")
})
