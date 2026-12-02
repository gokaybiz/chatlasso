import { Effect } from "effect"
import type { Summary, SummaryProvider } from "./core.js"
import type { TranscriptRecord } from "./questions.js"
import type { LanguageContext } from "./language.js"
import { MAX_MESSAGES } from "./windows.js"

/** Pack whole records in order, accounting for both brackets and every JSON separator. */
function pack<A>(items: readonly A[], size: (item: A) => number, maxChars: number, maxGroups: number) {
  const groups: A[][] = []
  let group: A[] = [], length = 2
  for (const item of items) {
    const n = size(item)
    if (n + 2 > maxChars) return
    if (length + n + (group.length ? 1 : 0) > maxChars) {
      groups.push(group)
      if (groups.length >= maxGroups) return
      group = []; length = 2
    }
    length += n + (group.length ? 1 : 0)
    group.push(item)
  }
  if (group.length) groups.push(group)
  return groups
}

/** Undefined means the window cannot fit the size/call budget, not a partial summary. */
export const summarizeRecords = Effect.fn("ChatSummarizer.batches")(function*(
  records: readonly TranscriptRecord[], provider: SummaryProvider, maxChars: number, language: LanguageContext = { language: "en" }
) {
  // The budget includes merges: 16 calls per started 1,000 eligible originals, up to the shared ceiling.
  const callBudget = 16 * Math.max(1, Math.ceil(Math.min(records.length, MAX_MESSAGES) / 1_000))
  // Leave at least one call for the final synthesis if more than one map call is needed.
  const batches = pack(records, r => r.text.length + r.speaker.length > maxChars ? Infinity : JSON.stringify(r).length,
    maxChars, callBudget - 1)
  if (!batches?.length) return
  if (batches.length === 1) return yield* provider.summarize(JSON.stringify(batches[0]), language)
  if (!provider.merge) return
  let summaries: Summary[] = []
  for (const batch of batches) summaries.push(yield* provider.summarize(JSON.stringify(batch), language))
  let remaining = callBudget - batches.length
  while (summaries.length > 1) {
    const groups = pack(summaries, s => JSON.stringify(s).length, maxChars, summaries.length)
    if (!groups) return
    const merges = groups.filter(g => g.length > 1).length
    if (!merges || merges + (groups.length > 1 ? 1 : 0) > remaining) return
    const next: Summary[] = []
    for (const group of groups) next.push(group.length === 1 ? group[0]! : yield* provider.merge(group, language))
    remaining -= merges
    summaries = next
  }
  return summaries[0]
})
