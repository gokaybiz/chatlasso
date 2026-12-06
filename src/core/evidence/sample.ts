import { appendedSize } from "./question-context.js"
import { isControlText } from "../message.js"
import type { TranscriptRecord } from "./questions.js"

/** Visit both ends, then interval midpoints breadth-first. A tight budget must not imply a chronological prefix. */
function* spread<T>(values: readonly T[]) {
  if (!values.length) return
  yield values[0]!
  if (values.length < 2) return
  yield values[values.length - 1]!
  const intervals = [[1, values.length - 2]] as [number, number][]
  for (let i = 0; i < intervals.length; i++) {
    const [lo, hi] = intervals[i]!
    if (lo > hi) continue
    const mid = Math.floor((lo + hi) / 2)
    yield values[mid]!
    if (lo < mid) intervals.push([lo, mid - 1])
    if (mid < hi) intervals.push([mid + 1, hi])
  }
}

/** Bounded subset of selected originals plus native one-hop context; never excerpts or generated summaries.
 * `overhead` is the numbered request with an empty messages array, including the actual compacted dialogue and scope. */
export function evidenceSample(records: readonly TranscriptRecord[], candidates: ReadonlySet<number>, overhead: number, max: number) {
  if (overhead >= max) return
  const children = new Map<number, number[]>()
  for (const [i, row] of records.entries()) {
    const p = row.replyToPosition
    if (p === undefined || p < 1 || p > i || isControlText(row.text)) continue
    const siblings = children.get(p - 1)
    if (siblings) siblings.push(i); else children.set(p - 1, [i])
  }

  const picked = new Map<number, TranscriptRecord>()
  const sizes = new Map<number, { row: TranscriptRecord; firstSize: number }>()
  let used = overhead
  function addGroup(indices: readonly number[]) {
    let next = used, slot = picked.size
    for (const i of indices) {
      if (picked.has(i)) continue
      let cached = sizes.get(i)
      if (!cached) {
        const row = { ...records[i]!, sourcePosition: i + 1 }
        cached = { row, firstSize: appendedSize(row, 1) }; sizes.set(i, cached)
      }
      // Beyond slot 1: a comma plus the extra digits of the local index. Their total is invariant under sorting.
      next += cached.firstSize + (++slot > 1 ? String(slot).length : 0)
      if (next > max) return false
    }
    for (const i of indices) if (!picked.has(i)) picked.set(i, sizes.get(i)!.row)
    used = next
    return true
  }

  for (const seed of spread([...candidates].sort((a, b) => a - b))) {
    const row = records[seed]
    if (!row || isControlText(row.text)) continue
    const p = row.replyToPosition
    if (p !== undefined) {
      if (p >= 1 && p <= seed && !isControlText(records[p - 1]!.text)) addGroup([p - 1, seed])
      continue
    }
    const replies = children.get(seed)
    if (replies) {
      // Prefer a selected response. One oversized sibling need not rule out a shorter real exchange.
      if (!replies.some(i => candidates.has(i) && addGroup([seed, i]))) {
        replies.some(i => !candidates.has(i) && addGroup([seed, i]))
      }
    } else {
      // Many conversations have no native quotes. Keep neighboring selected lines together when
      // possible, without inventing a reply link or displacing either line's native exchange.
      const step = /[?？]\s*$/u.test(row.text) ? 1 : -1
      const paired = [seed + step, seed - step].some(i => candidates.has(i) && records[i] &&
        records[i]!.replyToPosition === undefined && !children.has(i) && !isControlText(records[i]!.text) && addGroup([seed, i]))
      if (!paired) addGroup([seed])
    }
  }
  if (picked.size) return [...picked.values()].sort((a, b) => a.sourcePosition! - b.sourcePosition!)
}
