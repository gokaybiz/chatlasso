import { Effect, Schema } from "effect"

/** Anonymous numeric speaker slots, not group identifiers. Indexes are local to this one small request. */
export interface TopicInput { readonly examples: readonly { readonly index: number; readonly speaker: number; readonly text: string; readonly senderHash?: string }[] }
export const TopicReportSchema = Schema.Struct({ topics: Schema.Array(Schema.Struct({ speaker: Schema.Int, label: Schema.String, examples: Schema.Array(Schema.Int) })) })
export type TopicReport = typeof TopicReportSchema.Type
const decode = Schema.decodeUnknownEffect(TopicReportSchema, { onExcessProperty: "error" })

/** Round-robin across speakers, distribute each speaker's examples across the window, leave counts out. */
function topicInput(samples: readonly (readonly { readonly text: string; readonly senderHash?: string }[])[], limit: number): TopicInput {
  const examples: { index: number; speaker: number; text: string }[] = []
  let chars = JSON.stringify({ examples }).length
  for (let slot = 0; slot < 6; slot++) for (const [i, texts] of samples.entries()) {
    const n = Math.min(6, texts.length)
    if (n < 2 || slot >= n) continue
    const sample = texts[Math.round(slot * (texts.length - 1) / (n - 1))]!
    const item = { index: examples.length + 1, speaker: i + 1, text: sample.text,
      ...(sample.senderHash && /^[0-9a-f]{8}$/iu.test(sample.senderHash) ? { senderHash: sample.senderHash.toLowerCase() } : {}) }, extra = JSON.stringify(item).length + (examples.length ? 1 : 0)
    if (chars + extra <= limit) { examples.push(item); chars += extra }
  }
  return { examples }
}

export const sampledTopics = Effect.fn("ChatSummarizer.sampledTopics")(function*(samples: readonly (readonly { readonly text: string; readonly senderHash?: string }[])[], maxChars: number, describe: (input: TopicInput) => Effect.Effect<TopicReport, Error>) {
  const input = topicInput(samples, Math.min(12_000, maxChars))
  const result = new Map<number, { label: string; examples: string[] }>()
  const ids = input.examples.map(e => e.speaker)
  if (new Set(ids).size === ids.length) return result // Not even two examples for one speaker.
  const report = yield* describe(input).pipe(Effect.flatMap(decode), Effect.catch(() => Effect.succeed(undefined)))
  for (const topic of report?.topics.slice(0, 20) ?? []) {
    const label = topic.label.trim()
    if (result.has(topic.speaker) || !label || label.length > 64 || /[\p{C}\n@*_~`]/u.test(label) || topic.examples.length < 2 || topic.examples.length > 4) continue
    const rows = [...new Set(topic.examples)].map(i => input.examples[i - 1])
    if (rows.length < 2 || !rows.every(e => e?.speaker === topic.speaker)) continue
    result.set(topic.speaker, { label, examples: rows.slice(0, 2).map(e => e!.text) })
  }
  return result
})
