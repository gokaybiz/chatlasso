import { isControlText, messageBody, type ChatMessage } from "../message.js"
import type { HistoryPage, HistoryQuery } from "../ports/capabilities.js"
import { inHistoryBounds } from "./windows.js"

export const validHistoryQuery = (q: HistoryQuery) => !!q && Number.isSafeInteger(q.limit) && q.limit > 0 &&
  (q.since === undefined || Number.isSafeInteger(q.since)) && (q.until === undefined || Number.isSafeInteger(q.until))

/** Recheck both portable and low-level readers. Scope/provenance precede any access to a message body. */
export function scopeHistory(rows: Iterable<ChatMessage>, request: ChatMessage, query: HistoryQuery, complete: boolean,
  isAddressed?: (text: string) => boolean): HistoryPage {
  const unique = new Map<string, ChatMessage>()
  for (const row of rows) {
    if (!row || row.chatId !== request.chatId || row.threadId !== request.threadId || row.isDirect !== request.isDirect ||
        row.fromSelf !== false || row.selfOrigin !== undefined || typeof row.historical !== "boolean" ||
        typeof row.id !== "string" || !row.id || row.id === request.id || typeof row.speaker !== "string" ||
        !Number.isSafeInteger(row.timestamp) || Math.abs(row.timestamp) > 8_640_000_000_000_000 ||
        (row.sequence !== undefined && !Number.isSafeInteger(row.sequence)) || row.revision !== undefined || !inHistoryBounds(row, request, query.since, query.until)) {
      complete = false // A nonconforming reader may have displaced an eligible original before its limit.
      continue
    }
    const text = row.text
    if (typeof text !== "string" || !text.trim() ||
        (row.mentionsSelf && row.textWithoutSelfMention !== undefined && typeof row.textWithoutSelfMention !== "string") ||
        isControlText(text) || (row.mentionsSelf && isControlText(messageBody(row))) || isAddressed?.(text)) {
      complete = false
      continue
    }
    unique.set(row.id, row)
  }
  const messages = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-query.limit)
  return { messages, complete: complete === true }
}
