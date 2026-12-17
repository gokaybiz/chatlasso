import { createHash } from "node:crypto"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import { inspectPrivateDatabase } from "../../storage/sqlite-file-safety.js"
import { accountHistoryFilename, openHistoryDatabase } from "../../storage/account-history-database.js"
import { type BaileysEventMap, type WAMessageKey } from "@whiskeysockets/baileys"
import type { ChatMessage, HistoryPage, HistoryQuery } from "../../../core/bot.js"
import { MAX_MESSAGES } from "../../../core/conversation/windows.js"
import { validHistoryQuery } from "../../../core/conversation/history.js"
import { isControlText } from "../../../core/message.js"
import type { Socket } from "./transport.js"
import { directPeer, stableLid } from "./identity.js"

const PAGE_SIZE = 128
const LARGE_PAGE_SIZE = 512
const MAX_PAGES = Math.ceil((MAX_MESSAGES + 1) / PAGE_SIZE)
const WEEK_MS = 7 * 24 * 60 * 60 * 1000
interface Anchor { key: WAMessageKey; timestamp: number }

// This adapter only opens its own v1 layout: rowids, the primary key and the full index are part of the contract.
const tableDDL = `CREATE TABLE messages(chat TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL,
  speaker_key TEXT, speaker_name TEXT, body TEXT NOT NULL, reply_to_id TEXT, PRIMARY KEY(chat,id))`
const indexDDL = "CREATE INDEX chat_time ON messages(chat,ts)"
const normalizeDDL = (sql: string) => sql.trim().toUpperCase().replace(/\s+/gu, " ").replace(/\s*([(),])\s*/gu, "$1")

function validateNativeArchive(db: DatabaseSync) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version
  const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all()
  const matches = (i: number, sql: string) => typeof objects[i]?.sql === "string" && normalizeDDL(objects[i].sql) === normalizeDDL(sql)
  if (version !== 1 || objects.length !== 2 || !matches(0, indexDDL) || !matches(1, tableDDL))
    throw new Error("WhatsApp history uses an unsupported schema; no migration or compatibility fallback is available")
}

export class HistoryStore {
  private readonly db: DatabaseSync
  private readonly insert: StatementSync
  private readonly linkMissing: StatementSync
  private readonly nameMissing: StatementSync
  private readonly labelMissing: StatementSync
  private readonly knownSpeakerName: StatementSync
  private readonly applyPublicNameStatement: StatementSync
  private readonly unresolvedSpeakersStatement: StatementSync
  private readonly newest: StatementSync
  private readonly countMatching: StatementSync
  private readonly oldest: StatementSync
  private readonly quote: StatementSync

  constructor(directory: string, accountId: string, isNameAddress?: (text: string) => boolean) {
    const stableAccount = stableLid(accountId)
    if (!stableAccount) throw new Error("WhatsApp history requires a canonical native account LID")
    // Inspect a clean file read-only or recover a private snapshot before touching the original.
    const filename = accountHistoryFilename(stableAccount)
    const exists = inspectPrivateDatabase(directory, filename, validateNativeArchive)
    // Relinking another account in the same profile must never reuse the previous account's transcript.
    this.db = openHistoryDatabase(directory, stableAccount)
    try {
      const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0)
      const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name)
      if (!exists && version === 0 && tables.length === 0) {
        this.db.exec("BEGIN IMMEDIATE")
        try {
          this.db.exec(`${tableDDL}; ${indexDDL}; PRAGMA user_version=1; COMMIT`)
        } catch (error) {
          try { this.db.exec("ROLLBACK") } catch { /* preserve the schema error */ }
          throw error
        }
      } else {
        validateNativeArchive(this.db)
      }
      // Preparing statements completes validation before the store becomes usable.
      this.insert = this.db.prepare("INSERT OR IGNORE INTO messages(chat,id,ts,speaker_key,speaker_name,body,reply_to_id) VALUES(?,?,?,?,?,?,?)")
      this.linkMissing = this.db.prepare(`UPDATE messages SET reply_to_id=? WHERE chat=? AND id=? AND ts=? AND body=?
        AND body<>'' AND reply_to_id IS NULL AND speaker_key IS ?`)
      this.nameMissing = this.db.prepare(`UPDATE messages SET speaker_name=? WHERE chat=? AND id=? AND ts=? AND body=? AND body<>'' AND speaker_key=? AND speaker_name IS NULL`)
      this.labelMissing = this.db.prepare(`UPDATE messages SET speaker_name=? WHERE chat=? AND speaker_key=? AND speaker_name IS NULL
        AND body<>'' AND (ts<? OR (ts=? AND rowid<?))`)
      this.knownSpeakerName = this.db.prepare(`SELECT speaker_name FROM messages WHERE chat=? AND speaker_key=? AND speaker_name IS NOT NULL
        ORDER BY ts DESC,rowid DESC LIMIT 1`)
      this.applyPublicNameStatement = this.db.prepare(`UPDATE messages SET speaker_name=? WHERE chat=? AND speaker_key=?
        AND speaker_name IS NULL AND body<>''`)
      this.unresolvedSpeakersStatement = this.db.prepare(`SELECT DISTINCT speaker_key FROM messages WHERE chat=? AND speaker_name IS NULL AND speaker_key IS NOT NULL AND body<>''`)
      // Empty bodies are ID receipts, not chat history (including for pagination anchors).
      const prior = "chat=? AND (ts<? OR (ts=? AND rowid<?)) AND body<>''"
      // Old caches may contain peer commands as text. Exclude those before LIMIT, not after paging.
      this.db.function("is_control_text", { deterministic: true }, body => typeof body === "string" && isControlText(body) ? 1 : 0)
      const named = isNameAddress ? " AND NOT is_name_address(body)" : ""
      if (isNameAddress) this.db.function("is_name_address", { deterministic: true }, body => typeof body === "string" && isNameAddress(body) ? 1 : 0)
      const eligible = `${prior} AND ts>=? AND id<>?${named} AND CASE WHEN instr(body,'/') THEN NOT is_control_text(body) ELSE 1 END`
      this.newest = this.db.prepare(`SELECT rowid AS seq,id,ts,speaker_key,speaker_name,COALESCE(speaker_name,'Participant') AS speaker,body,reply_to_id FROM messages WHERE ${eligible}
        ORDER BY ts DESC,rowid DESC LIMIT ?`)
      this.countMatching = this.db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM messages WHERE ${eligible} LIMIT ?)`)
      this.oldest = this.db.prepare(`SELECT ts,id FROM messages WHERE ${prior} ORDER BY ts,rowid LIMIT 1`)
      this.quote = this.db.prepare(`SELECT rowid AS seq,id,ts,speaker_key,speaker_name,body,reply_to_id FROM messages
        WHERE chat=? AND id=? AND speaker_key IS NOT NULL AND length(speaker_key)=64 AND speaker_key NOT GLOB '*[^0-9a-f]*'
        AND body<>'' AND (ts<? OR (ts=? AND rowid<?))
        AND CASE WHEN instr(body,'/') THEN NOT is_control_text(body) ELSE 1 END${named}`)
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  private insertOnce(chatId: string, id: string, timestamp: number, speakerKey: string | null, speakerName: string | null, body: string, replyToId: string | null = null) {
    const { changes, lastInsertRowid } = this.insert.run(chatId, id, timestamp, speakerKey, speakerName, body, replyToId)
    return changes === 1 ? Number(lastInsertRowid) : undefined
  }
  /** Public labels are scoped to this authenticated account archive, room, and exact verified speaker key. */
  speakerName(chatId: string, speakerKey: string) {
    if (!/^[0-9a-f]{64}$/u.test(speakerKey)) return undefined
    const row = this.knownSpeakerName.get(chatId, speakerKey)
    return typeof row?.speaker_name === "string" && row.speaker_name.trim() ? row.speaker_name : undefined
  }
  /** Persist native public names only onto archived originals for exact room/author keys. */
  applyPublicNames(chatId: string, names: ReadonlyMap<string, string>) {
    let changed = 0
    for (const [speakerKey, name] of names) {
      if (!/^[0-9a-f]{64}$/u.test(speakerKey) || !name.trim()) continue
      changed += Number(this.applyPublicNameStatement.run(name.trim(), chatId, speakerKey).changes)
    }
    return changed
  }
  unresolvedSpeakers(chatId: string) {
    return this.unresolvedSpeakersStatement.all(chatId).map(row => row.speaker_key)
      .filter((key): key is string => typeof key === "string" && /^[0-9a-f]{64}$/u.test(key))
  }
  remember(m: ChatMessage) {
    const replyToId = m.replyToId && m.text.trim() ? m.replyToId : null
    const inserted = this.insertOnce(m.chatId, m.id, m.timestamp, m.speakerKey ?? null, m.speakerName ?? null, m.text, replyToId)
    if (m.speakerKey && m.speakerName) {
      if (inserted === undefined) this.nameMissing.run(m.speakerName, m.chatId, m.id, m.timestamp, m.text, m.speakerKey)
      else this.labelMissing.run(m.speakerName, m.chatId, m.speakerKey, m.timestamp, m.timestamp, inserted)
    }
    if (inserted === undefined && replyToId) this.linkMissing.run(replyToId, m.chatId, m.id, m.timestamp, m.text, m.speakerKey ?? null)
    return inserted
  }
  /** Promote only an intact provisional DM row bound to this verified author's private hash. */
  confirmDirect(m: ChatMessage) {
    if (!m.isDirect || m.fromSelf || m.revision || !m.speakerKey) return false
    const result = this.db.prepare("UPDATE messages SET body=?,speaker_key=?,speaker_name=?,reply_to_id=? WHERE chat=? AND id=? AND rowid=? AND ts=? AND body='' AND speaker_key=?")
      .run(m.text,m.speakerKey,m.speakerName ?? null,m.replyToId ?? null,m.chatId,m.id,m.sequence ?? 0,m.timestamp,m.speakerKey)
    return result.changes === 1
  }
  /** Reserve a provisional DM ID with its privacy-preserving verified-author binding. */
  reserveDirect(m: ChatMessage) {
    if (!m.isDirect || m.fromSelf || m.historical || !m.speakerKey) return
    return this.insertOnce(m.chatId, m.id, m.timestamp, m.speakerKey, null, "")
  }
  /** Reserve a message ID in arrival order without retaining its speaker or text. */
  reserveId(chatId: string, id: string, timestamp: number) {
    return this.insertOnce(chatId, id, timestamp, null, null, "")
  }
  hasId(chatId: string, id: string) {
    return this.db.prepare("SELECT 1 AS found FROM messages WHERE chat=? AND id=? LIMIT 1").get(chatId, id) !== undefined
  }
  nextSequence() {
    return Number(this.db.prepare("SELECT COALESCE(MAX(rowid),0)+1 AS next FROM messages").get()!.next)
  }
  invalidateOriginal(message: ChatMessage) {
    this.db.prepare(`UPDATE messages SET body='',speaker_key=NULL,speaker_name=NULL,reply_to_id=NULL
      WHERE chat=? AND id=? AND ts=? AND rowid=? AND speaker_key IS ?`)
      .run(message.chatId, message.id, message.timestamp, message.sequence ?? 0, message.speakerKey ?? null)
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
  quotedOriginal(request: ChatMessage): ChatMessage | undefined {
    const sequence = request.sequence
    if (!request.replyToId || request.historical || typeof sequence !== "number" || !Number.isSafeInteger(sequence)) return
    const row = this.quote.get(request.chatId, request.replyToId, request.timestamp, request.timestamp, sequence)
    if (!row || typeof row.body !== "string" || !row.body.trim() || isControlText(row.body) || typeof row.speaker_key !== "string" || !/^[0-9a-f]{64}$/u.test(row.speaker_key)) return
    const speakerKey = String(row.speaker_key)
    return { chatId: request.chatId, threadId: request.chatId, id: String(row.id), timestamp: Number(row.ts), sequence: Number(row.seq),
      speaker: typeof row.speaker_name === "string" ? row.speaker_name : "Participant", speakerName: typeof row.speaker_name === "string" ? row.speaker_name : null,
      speakerKey, senderHash: createHash("sha256").update(speakerKey).digest("hex").slice(0, 8), text: row.body,
      fromSelf: false, historical: true, isDirect: request.isDirect, mentionsSelf: false,
      ...(typeof row.reply_to_id === "string" ? { replyToId: row.reply_to_id } : {}) }
  }
  select(m: ChatMessage, query: HistoryQuery): ChatMessage[] {
    const rows = this.newest.all(...this.bounds(m, query)).reverse().map(row => ({
      chatId: m.chatId, threadId: m.chatId, timestamp: Number(row.ts), sequence: Number(row.seq), id: String(row.id),
      ...(typeof row.reply_to_id === "string" ? { replyToId: row.reply_to_id } : {}),
      speaker: String(row.speaker), speakerKey: typeof row.speaker_key === "string" ? row.speaker_key : null,
      speakerName: typeof row.speaker_name === "string" ? row.speaker_name : null,
      ...(typeof row.speaker_key === "string" ? { senderHash: createHash("sha256").update(String(row.speaker_key)).digest("hex").slice(0, 8) } : {}),
      text: String(row.body), historical: true, isDirect: m.isDirect, mentionsSelf: false, fromSelf: false
    }))
    return rows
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
    const room = anchor.key.remoteJid
    if (!room) continue
    if ((room.endsWith("@lid") ? directPeer(key) : key.remoteJid) !== room) continue
    inRoom = true
    if (!key.id || visited.has(key.id)) continue
    const timestamp = Number(messageTimestamp) * 1000
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > anchor.timestamp) continue
    // Baileys history is newest first. At equal seconds use the last unseen native key.
    if (!cursor || timestamp <= cursor.timestamp) {
      cursor = { key: { remoteJid: room, id: key.id, fromMe: key.fromMe === true }, timestamp }
    }
  }
  if (!inRoom && (event.messages.length || (event.chats.length && !event.chats.some(c => c.id === anchor.key.remoteJid)))) return
  return { cursor }
}

// An acknowledgement is a request ID, not a page. An empty correlated page is different from a timeout.
function requestPage(socket: Socket, anchor: Anchor, count: number, signal: AbortSignal, waitMs: number,
  visited: ReadonlySet<string>, check: () => void): Promise<PageStep | undefined> {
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
      signal.throwIfAborted(); check()
      return socket.fetchMessageHistory(count, anchor.key, anchor.timestamp)
    }).then(id => {
      if (finished) return
      expected = id
      if (!id || early.has(id)) finish(early.get(id))
    }, cancel)
  })
}

export async function readHistory(store: HistoryStore, socket: Socket, request: ChatMessage, key: WAMessageKey,
  query: HistoryQuery, signal: AbortSignal, waitMs: number, check: () => void = () => {}): Promise<HistoryPage> {
  signal.throwIfAborted(); check()
  if (!validHistoryQuery(query)) throw new Error("Invalid WhatsApp history query")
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
    const step = await requestPage(socket, anchor, Math.min(pageSize, limit - covered), signal, Math.min(pageWait, timeLeft), visited, check)
    signal.throwIfAborted(); check()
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
