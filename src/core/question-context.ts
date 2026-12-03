import { normalizedWords } from "./participants.js"
import type { AnswerInput, TranscriptRecord } from "./questions.js"

// Only a platform-verified self mention may substitute the driver's cleaned text.
export const commandBody = (m: { text: string; mentionsSelf: boolean; commandText?: string }) =>
  (m.mentionsSelf ? m.commandText ?? m.text : m.text).trim()

/** Normalizing a native mention must not hide a public @handle from a pre-limit archive filter. */
export const matchesAddress = (body: string, original: string, test?: (s: string) => boolean) =>
  test !== undefined && (test(body) || (body !== original && test(original)))

export const isChatCommand = (text: string) => /^(?:@\S+\s+)*\/(?:ask|summarize|help)(?:\s|$)/i.test(text.trimStart())

/** Resolve native IDs only after the driver and core have scoped, sorted, and capped this window. */
export function withReplyLinks(records: readonly TranscriptRecord[], messages: readonly { id: string; replyToId?: string }[]) {
  const linked = [...records], prior = new Map<string, number>()
  for (const [i, message] of messages.entries()) {
    if (isChatCommand(records[i]!.text)) continue
    const parent = message.replyToId === undefined ? undefined : prior.get(message.replyToId)
    if (parent !== undefined) {
      linked[parent] = { ...linked[parent]!, sourcePosition: parent + 1 }
      linked[i] = { ...records[i]!, sourcePosition: i + 1, replyToPosition: parent + 1 }
    }
    prior.set(message.id, i)
  }
  return linked
}

// Only the model wire needs explicit local labels. SummaryProvider plugins still receive original records.
const indexed = (record: TranscriptRecord, index: number) => ({ ...record, index })
export const questionWireInput = (input: AnswerInput) => ({ ...input, messages: input.messages.map((r, i) => indexed(r, i + 1)) })
export const appendedSize = (row: TranscriptRecord, index: number) => JSON.stringify(indexed(row, index)).length + (index > 1 ? 1 : 0)

export function batchStarts(records: readonly TranscriptRecord[], overhead: number, max: number) {
  const starts = [0]
  let used = overhead, count = 0
  for (const [i, row] of records.entries()) {
    if (row.text.length + row.speaker.length + row.time.length > max - overhead) return
    let size = appendedSize(row, count + 1)
    if (used + size > max) {
      if (!count) return
      starts.push(i); used = overhead; count = 0; size = appendedSize(row, 1)
      if (used + size > max) return
    }
    used += size; count++
  }
  return starts
}

// A reporter may name the subject only in the body, even if nobody has a matching speaker label.
// Keep rare exact query terms as retrieval clues, not identities or proof. Common words must not flood the context.
const MAX_TEXT_CLUES = 32
function textClues(question: string, records: readonly TranscriptRecord[]) {
  const terms = new Map<string, number[]>()
  for (const word of normalizedWords(question)) if (word.length >= 3 && /\p{L}/u.test(word)) terms.set(word, [])
  if (!terms.size) return []
  for (const [i, r] of records.entries()) {
    if (isChatCommand(r.text)) continue
    for (const word of normalizedWords(r.text)) {
      const hits = terms.get(word)
      if (hits && hits.length <= MAX_TEXT_CLUES && hits.at(-1) !== i) hits.push(i)
    }
  }
  const clues = new Set<number>()
  for (const hits of [...terms.values()].filter(h => h.length <= MAX_TEXT_CLUES).sort((a, b) => a.length - b.length)) {
    for (const i of hits.reverse()) { clues.add(i); if (clues.size === MAX_TEXT_CLUES) return [...clues] }
  }
  return [...clues]
}

/** Keep selected originals and their one-hop native exchanges first. Never substitute generated summaries. */
export function evidenceRecords(input: AnswerInput, indices: ReadonlySet<number>, overhead: number, max: number, priorPositions: readonly number[] = []) {
  const records = input.messages, picked = new Map<number, TranscriptRecord>()
  let used = overhead
  function add(i: number) {
    if (i < 0 || i >= records.length || picked.has(i) || isChatCommand(records[i]!.text)) return true
    const row = { ...records[i]!, sourcePosition: i + 1 }
    // Sorting later cannot change the total size of the local labels 1..n.
    const size = appendedSize(row, picked.size + 1)
    if (used + size > max) return false
    used += size; picked.set(i, row); return true
  }
  const selected = new Set([...indices].filter(i => !isChatCommand(records[i]!.text)))
  for (const i of selected) if (!add(i)) return
  function linkNeighbors(seeds: ReadonlySet<number>, required: boolean) {
    for (const [i, row] of records.entries()) {
      if (row.replyToPosition === undefined) continue
      const parent = row.replyToPosition - 1
      if (seeds.has(i) && !add(parent) && required) return false
      if (seeds.has(parent) && !add(i) && required) return false
    }
    return true
  }
  function adjacent(i: number) {
    const first = /[?？]\s*$/u.test(records[i]!.text) ? 1 : -1
    add(i + first); add(i - first)
  }
  if (!linkNeighbors(selected, true)) return
  // A prior citation can resolve “that”. It cannot displace evidence selected for a new question.
  for (const position of priorPositions) add(position - 1)
  for (const i of [...selected].sort((a, b) => a - b)) adjacent(i)
  const clues = new Set<number>()
  const matches = textClues(input.question, records)
  for (const i of matches) if (add(i)) clues.add(i)
  if (matches.length && !picked.size) return // Even a single matching original plus its position would not fit.
  linkNeighbors(clues, false)
  for (const i of clues) adjacent(i)
  return [...picked.values()].sort((a, b) => a.sourcePosition! - b.sourcePosition!)
}
