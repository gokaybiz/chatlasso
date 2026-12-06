import { createHash } from "node:crypto"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { jidNormalizedUser, type BaileysEventMap, type WAMessageKey } from "@whiskeysockets/baileys"
import type { ChatMessage, HistoryPage, HistoryQuery } from "../../../core/bot.js"
import { MAX_MESSAGES } from "../../../core/conversation/windows.js"
import { isControlText } from "../../../core/message.js"
import type { Socket } from "./transport.js"
import { participantTag, unlinkedTag } from "./messages.js"

const PAGE_SIZE = 128
const LARGE_PAGE_SIZE = 512
const MAX_PAGES = Math.ceil((MAX_MESSAGES + 1) / PAGE_SIZE)
const WEEK_MS = 7 * 24 * 60 * 60 * 1000
interface Anchor { key: WAMessageKey; timestamp: number }

export class HistoryStore {
  private readonly db: DatabaseSync
  private readonly insert: StatementSync
  private readonly linkMissing: StatementSync
  private readonly nameMissing: StatementSync
  private readonly newest: StatementSync
  private readonly countMatching: StatementSync
  private readonly oldest: StatementSync

  constructor(directory: string, accountId: string, isNameAddress?: (text: string) => boolean) {
    // Relinking another account in the same profile must never reuse the previous account's transcript.
    const account = createHash("sha256").update(jidNormalizedUser(accountId)).digest("hex")
    const file = join(directory, `history-${account}.sqlite`)
    this.db = new DatabaseSync(file)
    chmodSync(file, 0o600)
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS messages(chat TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL,
        speaker TEXT NOT NULL, body TEXT NOT NULL, reply_to_id TEXT, PRIMARY KEY(chat,id));
      CREATE INDEX IF NOT EXISTS chat_time ON messages(chat,ts);`)
    const columns = this.db.prepare("PRAGMA table_info(messages)").all()
    if (!columns.some(column => column.name === "reply_to_id")) this.db.exec("ALTER TABLE messages ADD COLUMN reply_to_id TEXT")
    this.insert = this.db.prepare("INSERT OR IGNORE INTO messages(chat,id,ts,speaker,body,reply_to_id) VALUES(?,?,?,?,?,?)")
    this.linkMissing = this.db.prepare(`UPDATE messages SET reply_to_id=? WHERE chat=? AND id=? AND ts=? AND body=?
      AND body<>'' AND reply_to_id IS NULL AND (speaker=? OR substr(speaker, -11)=?)`)
    this.nameMissing = this.db.prepare(`UPDATE messages SET speaker=? WHERE chat=? AND id=? AND ts=? AND body=? AND body<>'' AND speaker=?`)
    // Empty bodies are ID receipts, not chat history (including for pagination anchors).
    const prior = "chat=? AND (ts<? OR (ts=? AND rowid<?)) AND body<>''"
    // Old caches may contain peer commands as text. Exclude those before LIMIT, not after paging.
    this.db.function("is_control_text", { deterministic: true }, body => typeof body === "string" && isControlText(body) ? 1 : 0)
    const named = isNameAddress ? " AND NOT is_name_address(body)" : ""
    if (isNameAddress) this.db.function("is_name_address", { deterministic: true }, body => typeof body === "string" && isNameAddress(body) ? 1 : 0)
    const eligible = `${prior} AND ts>=? AND id<>?${named} AND CASE WHEN instr(body,'/') THEN NOT is_control_text(body) ELSE 1 END`
    this.newest = this.db.prepare(`SELECT rowid AS seq,id,ts,speaker,body,reply_to_id FROM messages WHERE ${eligible}
      ORDER BY ts DESC,rowid DESC LIMIT ?`)
    this.countMatching = this.db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM messages WHERE ${eligible} LIMIT ?)`)
    this.oldest = this.db.prepare(`SELECT ts,id FROM messages WHERE ${prior} ORDER BY ts,rowid LIMIT 1`)
  }
  private insertOnce(chatId: string, id: string, timestamp: number, speaker: string, body: string, replyToId: string | null = null) {
    const { changes, lastInsertRowid } = this.insert.run(chatId, id, timestamp, speaker, body, replyToId)
    return changes === 1 ? Number(lastInsertRowid) : undefined
  }
  remember(m: ChatMessage) {
    const replyToId = m.replyToId && m.text.trim() ? m.replyToId : null
    const inserted = this.insertOnce(m.chatId, m.id, m.timestamp, m.speaker, m.text, replyToId)
    if (inserted === undefined && m.speakerKey && m.speakerName && m.speaker === `${m.speakerName} [${m.speakerKey}]` &&
        m.speakerKey !== unlinkedTag(m.chatId, m.id) && m.speakerKey !== participantTag(m.chatId, m.chatId)) {
      // A history copy may omit names present on the live envelope. Fill the exact nameless original only.
      this.nameMissing.run(m.speaker, m.chatId, m.id, m.timestamp, m.text, `Participant [${m.speakerKey}]`)
    }
    if (inserted === undefined && replyToId) {
      // Enrich an exact redelivery without changing its text, sequence, sender, or first known link.
      const senderTag = / \[[0-9a-f]{8}\]$/u.exec(m.speaker)?.[0] ?? null
      this.linkMissing.run(replyToId, m.chatId, m.id, m.timestamp, m.text, m.speaker, senderTag)
    }
    return inserted
  }
  /** Reserve a message ID in arrival order without retaining its speaker or text. */
  reserveId(chatId: string, id: string, timestamp: number) {
    return this.insertOnce(chatId, id, timestamp, "", "")
  }
  private bounds(m: ChatMessage, { since = 0, until, limit }: HistoryQuery) {
    const before = until === undefined ? m.timestamp : Math.min(until, m.timestamp)
    // Date ends exclude the entire boundary instant. Only the original request has a sequence tie-breaker.
    const sequence = until !== undefined && until <= m.timestamp ? 0 : m.sequence ?? 0
    return [m.chatId, before, before, sequence, since, m.id, limit] as const
  }
  count(m: ChatMessage, query: HistoryQuery): number {
    return Number(this.countMatching.get(...this.bounds(m, query))!.n)
  }
  select(m: ChatMessage, query: HistoryQuery): ChatMessage[] {
    const rows = this.newest.all(...this.bounds(m, query)).reverse().map(row => ({
      chatId: m.chatId, threadId: m.chatId, timestamp: Number(row.ts), sequence: Number(row.seq), id: String(row.id),
      ...(typeof row.reply_to_id === "string" ? { replyToId: row.reply_to_id } : {}),
      speaker: String(row.speaker), text: String(row.body), historical: true, isDirect: m.isDirect, mentionsSelf: false, fromSelf: false
    }))
    const names = new Map<string, string | null>()
    // Older versions hashed the group JID when the participant was unknown. That shared tag is never a sender.
    const sharedTag = participantTag(m.chatId, m.chatId), legacy = ` [${sharedTag}]`
    for (const row of rows) {
      if (!m.isDirect && row.speaker.endsWith(legacy)) {
        row.speaker = row.speaker.slice(0, -legacy.length) + ` [${unlinkedTag(m.chatId, row.id)}]`
        continue
      }
      const label = /^(.+) \[([0-9a-f]{8})\]$/u.exec(row.speaker)
      if (!label || label[1] === "Participant") continue
      const key = label[2]!, previous = names.get(key)
      names.set(key, previous === undefined || previous === row.speaker ? row.speaker : null)
    }
    for (const row of rows) {
      const key = /^Participant \[([0-9a-f]{8})\]$/u.exec(row.speaker)?.[1]
      if (key) row.speaker = names.get(key) ?? row.speaker
    }
    return rows.map(row => {
      const name = row.speaker.replace(/ \[[0-9a-f]{8}\]$/u, "")
      const tag = / \[([0-9a-f]{8})\]$/u.exec(row.speaker)?.[1]
      const knownSender = tag && tag !== unlinkedTag(m.chatId, row.id) && (m.isDirect || tag !== sharedTag)
      return { ...row, ...(tag ? { speakerKey: knownSender ? tag : null } : {}), ...(knownSender ? { senderHash: tag } : {}), speakerName: name === "Participant" ? null : name }
    })
  }
  anchor(m: ChatMessage, fallback: WAMessageKey): Anchor {
    const row = this.oldest.get(m.chatId, m.timestamp, m.timestamp, m.sequence ?? 0)
    return row ? { key: { remoteJid: m.chatId, id: String(row.id), fromMe: false }, timestamp: Number(row.ts) } :
      { key: fallback, timestamp: m.timestamp }
  }
  close() { this.db.close() }
}

type HistoryEvent = BaileysEventMap["messaging-history.set"]
interface PageStep { readonly cursor?: Anchor }

/** Take a cursor from native keys, not from archived text. An image or duplicate can be the
 * last item on a full page. Only metadata from the requested group survives this call. */
function pageStep(event: HistoryEvent, anchor: Anchor, visited: ReadonlySet<string>): PageStep | undefined {
  let inRoom = false, cursor: Anchor | undefined
  for (const { key, messageTimestamp } of event.messages) {
    if (key.remoteJid !== anchor.key.remoteJid) continue
    inRoom = true
    if (!key.id || visited.has(key.id)) continue
    const timestamp = Number(messageTimestamp) * 1000
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > anchor.timestamp) continue
    // Baileys history is newest first. At equal seconds use the last unseen native key.
    if (!cursor || timestamp <= cursor.timestamp) {
      cursor = { key: { remoteJid: key.remoteJid, id: key.id, fromMe: key.fromMe === true }, timestamp }
    }
  }
  if (!inRoom && (event.messages.length || (event.chats.length && !event.chats.some(c => c.id === anchor.key.remoteJid)))) return
  return { cursor }
}

// An acknowledgement is a request ID, not a page. An empty correlated page is different from a timeout.
function requestPage(socket: Socket, anchor: Anchor, count: number, signal: AbortSignal, waitMs: number,
  visited: ReadonlySet<string>): Promise<PageStep | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise(resolve => {
    let expected: string | undefined, finished = false
    const early = new Map<string, PageStep>()
    function received(event: HistoryEvent) {
      const id = event.peerDataRequestSessionId
      if (!id || (expected && id !== expected)) return
      const step = pageStep(event, anchor, visited)
      if (!step) return
      if (id === expected) finish(step)
      else if (early.size < 32 || early.has(id)) {
        const previous = early.get(id)?.cursor
        if (!previous || (step.cursor && step.cursor.timestamp <= previous.timestamp)) early.set(id, step)
      }
    }
    function finish(step?: PageStep) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
      socket.ev.off("messaging-history.set", received)
      early.clear()
      resolve(step)
    }
    const cancel = () => finish()
    const timer = setTimeout(cancel, waitMs)
    socket.ev.on("messaging-history.set", received)
    signal.addEventListener("abort", cancel, { once: true })
    Promise.resolve().then(() => {
      signal.throwIfAborted()
      return socket.fetchMessageHistory(count, anchor.key, anchor.timestamp)
    }).then(id => {
      if (finished) return
      expected = id
      if (!id || early.has(id)) finish(early.get(id))
    }, cancel)
  })
}

export async function readHistory(store: HistoryStore, socket: Socket, request: ChatMessage, key: WAMessageKey,
  query: HistoryQuery, signal: AbortSignal, waitMs: number): Promise<HistoryPage> {
  signal.throwIfAborted()
  if (key.remoteJid !== request.chatId || key.id !== request.id || !key.id) throw new Error("History anchor does not match the request")
  const { since } = query
  const limit = Math.min(query.limit, MAX_MESSAGES + (since === undefined ? 0 : 1))
  const bounded = { ...query, limit }
  const available = store.count(request, bounded)
  let coverage = "Available WhatsApp text only; linked-device history can have gaps."
  const result = () => ({ messages: store.select(request, bounded), complete: false, coverage })
  if (available >= limit) return result()

  const large = limit > LARGE_PAGE_SIZE && (since === undefined || request.timestamp - since >= WEEK_MS)
  // Underfilled date ranges and large counts must traverse from the command: the cache may
  // have old and recent islands with a hole between them. Small counts can extend the local tail.
  const fromCommand = large || since !== undefined
  let anchor = fromCommand ? { key, timestamp: request.timestamp } : store.anchor(request, key)
  // Only retry a genuinely empty first page, from the newest eligible original known BEFORE
  // the request. An unrelated sync racing the acknowledgement must not supply a fallback key.
  const fallback = fromCommand && available > 0 ? store.select(request, { ...bounded, limit: 1 })[0] : undefined
  const pageSize = large ? LARGE_PAGE_SIZE : PAGE_SIZE
  const maxPages = large ? MAX_PAGES : Math.max(since === undefined ? 5 : 40, Math.ceil(limit / pageSize))
  const deadline = performance.now() + (large ? 48 : 5) * waitMs
  const pageWait = (large ? 4 : 1) * waitMs
  const visited = new Set<string>()
  let covered = fromCommand ? 0 : available
  for (let page = 0; covered < limit; page++) {
    // Since is inclusive; there may be more IDs in its exact second on the next page.
    if (since !== undefined && anchor.timestamp < since) break
    const timeLeft = deadline - performance.now()
    if (timeLeft <= 0 || page >= maxPages) {
      coverage = "Only available WhatsApp text was included; the history retrieval budget was reached."
      break
    }
    if (anchor.key.id) visited.add(anchor.key.id)
    const step = await requestPage(socket, anchor, Math.min(pageSize, limit - covered), signal, Math.min(pageWait, timeLeft), visited)
    signal.throwIfAborted()
    let next = step?.cursor
    if (!next && step && page === 0 && fallback && !visited.has(fallback.id)) {
      next = { key: { remoteJid: request.chatId, id: fallback.id, fromMe: false }, timestamp: fallback.timestamp }
    }
    if (!next) {
      coverage = "Only available WhatsApp text was included; older history was unavailable or made no progress."
      break
    }
    anchor = next
    // An older cached island must not satisfy the count until the cursor reaches it.
    covered = store.count(request, fromCommand ? { ...bounded, since: Math.max(since ?? 0, anchor.timestamp) } : bounded)
  }
  return result()
}
