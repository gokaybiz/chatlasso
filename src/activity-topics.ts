import { Effect, Schema } from "effect"
import { canonicalHash } from "./sender-privacy.js"
import { omitSourceMarkers } from "./source-markers.js"

/** Speaker slots and evidence indexes are local to this sample; senderHash is an optional scoped model hint. */
export interface TopicInput { readonly examples: readonly { readonly index: number; readonly speaker: number; readonly text: string; readonly senderHash?: string }[] }
export const TopicReportSchema = Schema.Struct({ topics: Schema.Array(Schema.Struct({ speaker: Schema.Int, label: Schema.String, examples: Schema.Array(Schema.Int) })) })
export type TopicReport = typeof TopicReportSchema.Type
const decode = Schema.decodeUnknownEffect(TopicReportSchema, { onExcessProperty: "error" })

/** Round-robin across speakers, distribute each speaker's examples across the window, leave counts out. */
function topicInput(samples: readonly (readonly { readonly text: string; readonly senderHash?: string }[])[], limit: number): TopicInput {
  const examples: TopicInput["examples"][number][] = []
  let chars = JSON.stringify({ examples }).length
  for (let slot = 0; slot < 6; slot++) for (const [i, texts] of samples.entries()) {
    const n = Math.min(6, texts.length)
    if (n < 2 || slot >= n) continue
    const sample = texts[Math.round(slot * (texts.length - 1) / (n - 1))]!
    const senderHash = canonicalHash(sample.senderHash)
    const item = { index: examples.length + 1, speaker: i + 1, text: sample.text, ...(senderHash && { senderHash }) }
    const extra = JSON.stringify(item).length + (examples.length ? 1 : 0)
    if (chars + extra <= limit) { examples.push(item); chars += extra }
  }
  return { examples }
}

const numbers = (s: string) => s.normalize("NFKC").match(/\p{Nd}+/gu) ?? []
const wholeWords = (s: string) => " " + (s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(" ") + " "

function publicTopicLabel(raw: string, examples: readonly string[], sampleCount: number) {
  const mentioned = new Set(examples.flatMap(numbers))
  const isSlot = (n: number) => n >= 1 && n <= sampleCount
  const label = omitSourceMarkers(raw, n => isSlot(n) || !mentioned.has(String(n)), examples)
  const values = numbers(label)
  // Digits in metadata do not substantiate a numeric topic. "Route 42" needs 42, not 142.
  if (!label || label.length > 64 || !/\p{L}/u.test(label) || !values.every(n => mentioned.has(n))) return
  // Prefer a local phrase unless an ambiguous low number is part of an actual topic ("Formula 1").
  const subject = wholeWords(label)
  if (values.some(n => isSlot(Number(n))) && !examples.some(s => wholeWords(s).includes(subject))) return
  return label
}

export const sampledTopics = Effect.fn("ChatSummarizer.sampledTopics")(function*(samples: readonly (readonly { readonly text: string; readonly senderHash?: string }[])[], maxChars: number, describe: (input: TopicInput) => Effect.Effect<TopicReport, Error>) {
  const input = topicInput(samples, Math.min(12_000, maxChars))
  const result = new Map<number, { label: string; examples: string[] }>()
  const ids = input.examples.map(e => e.speaker)
  if (new Set(ids).size === ids.length) return result // Not even two examples for one speaker.
  const report = yield* describe(input).pipe(Effect.flatMap(decode), Effect.catch(() => Effect.succeed(undefined)))
  for (const topic of report?.topics.slice(0, 20) ?? []) {
    if (result.has(topic.speaker) || topic.label.length > 128 || /[\p{C}@*_~`]/u.test(topic.label) || topic.examples.length < 2 || topic.examples.length > 4) continue
    const rows = [...new Set(topic.examples)].map(i => input.examples[i - 1])
    if (rows.length < 2 || !rows.every(e => e?.speaker === topic.speaker)) continue
    const examples = rows.map(e => e!.text)
    const label = publicTopicLabel(topic.label, examples, input.examples.length)
    if (label) result.set(topic.speaker, { label, examples: examples.slice(0, 2) })
  }
  return result
})
