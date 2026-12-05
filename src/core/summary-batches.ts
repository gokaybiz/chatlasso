import { Effect, Schema } from "effect"
import type { SummaryProvider } from "./bot.js"
import type { TranscriptRecord } from "./questions.js"
import type { LanguageContext } from "./language.js"
import { MAX_MESSAGES } from "./windows.js"
import { extractSummary, hasSummaryContent, SummarySchema, type Summary } from "./summary-content.js"

const decodeSummary = Schema.decodeUnknownEffect(SummarySchema, { onExcessProperty: "error" })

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
  if (batches.length > 1 && !provider.merge) return
  let remaining = callBudget, usedRepair = false
  const excerpts = () => extractSummary(records, language.language)
  const checked = Effect.fnUntraced(function*(generate: (repair?: "repair-empty") => Effect.Effect<Summary, Error>, reserved: number) {
    remaining--
    const first = yield* generate().pipe(Effect.flatMap(decodeSummary))
    if (hasSummaryContent(first)) return first
    if (usedRepair || remaining <= reserved) return null
    usedRepair = true; remaining--
    const repaired = yield* generate("repair-empty").pipe(Effect.flatMap(decodeSummary), Effect.catch(() => Effect.succeed(null)))
    return repaired && hasSummaryContent(repaired) ? repaired : null
  })

  let summaries: Summary[] = []
  for (const [i, batch] of batches.entries()) {
    const input = JSON.stringify(batch), pendingMaps = batches.length - i - 1
    const summary = yield* checked(flag => provider.summarize(input, language, flag), pendingMaps + Number(batches.length > 1))
    if (!summary) return excerpts()
    summaries.push(summary)
  }
  while (summaries.length > 1) {
    const groups = pack(summaries, s => JSON.stringify(s).length, maxChars, summaries.length)
    let pending = groups?.filter(g => g.length > 1).length ?? 0
    const finalReserve = Number((groups?.length ?? 0) > 1)
    // A corrective call must never displace synthesis or turn a recoverable empty body into a size refusal.
    if (!groups || !pending || pending + finalReserve > remaining) return usedRepair ? excerpts() : undefined
    const next: Summary[] = []
    for (const group of groups) {
      if (group.length === 1) { next.push(group[0]!); continue }
      const summary = yield* checked(flag => provider.merge!(group, language, flag), --pending + finalReserve)
      if (!summary) return excerpts()
      next.push(summary)
    }
    summaries = next
  }
  return summaries[0]
})
