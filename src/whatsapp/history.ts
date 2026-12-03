import { createHash } from "node:crypto"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { jidNormalizedUser, type BaileysEventMap, type WAMessageKey } from "@whiskeysockets/baileys"
import type { ChatMessage, HistoryPage, HistoryQuery } from "../core.js"
import { MAX_MESSAGES } from "../windows.js"
import { isChatCommand } from "../question-context.js"
import type { Socket } from "./socket.js"
import { participantTag, unlinkedTag } from "./messages.js"

const PAGE_SIZE = 128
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
    this.db.function("is_chat_command", { deterministic: true }, body => typeof body === "string" && isChatCommand(body) ? 1 : 0)
    const named = isNameAddress ? " AND NOT is_name_address(body)" : ""
    if (isNameAddress) this.db.function("is_name_address", { deterministic: true }, body => typeof body === "string" && isNameAddress(body) ? 1 : 0)
    const eligible = `${prior} AND ts>=? AND id<>?${named} AND CASE WHEN instr(body,'/') THEN NOT is_chat_command(body) ELSE 1 END`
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
  private bounds(m: ChatMessage, { since = 0, limit }: HistoryQuery) {
    return [m.chatId, m.timestamp, m.timestamp, m.sequence ?? 0, since, m.id, limit] as const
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
      if (row.speaker.endsWith(legacy)) {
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
      const knownSender = tag && tag !== unlinkedTag(m.chatId, row.id) && tag !== sharedTag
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

// Baileys returns a request ID, not rows. Register first because the phone's reply can race the acknowledgement.
function requestPage(socket: Socket, anchor: Anchor, count: number, signal: AbortSignal, waitMs: number): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    let expected: string | undefined, finished = false
    const earlyIds = new Set<string>()
    function received(event: BaileysEventMap["messaging-history.set"]) {
      const id = event.peerDataRequestSessionId
      if (!id || (event.messages.length && !event.messages.some(m => m.key.remoteJid === anchor.key.remoteJid))) return
      if (id === expected) finish(true)
      else if (!expected && earlyIds.size < 32) earlyIds.add(id)
    }
    function finish(ok: boolean) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
      socket.ev.off("messaging-history.set", received)
      resolve(ok)
    }
    const cancel = () => finish(false)
    const timer = setTimeout(cancel, waitMs)
    socket.ev.on("messaging-history.set", received)
    signal.addEventListener("abort", cancel, { once: true })
    Promise.resolve().then(() => socket.fetchMessageHistory(count, anchor.key, anchor.timestamp)).then(id => {
      expected = id
      if (!id || earlyIds.has(id)) finish(Boolean(id))
    }, cancel)
  })
}

export async function readHistory(store: HistoryStore, socket: Socket, request: ChatMessage, key: WAMessageKey,
  query: HistoryQuery, signal: AbortSignal, waitMs: number): Promise<HistoryPage> {
  signal.throwIfAborted()
  let rows = store.count(request, query)
  let anchor = store.anchor(request, key)
  let coverage = "Available WhatsApp text only; linked-device history can have gaps."
  const timeRange = query.since !== undefined
  // Allow enough full pages for the window (and a time-range overflow row), without extending the deadline.
  const windowLimit = Math.min(query.limit, MAX_MESSAGES + (timeRange ? 1 : 0))
  const maxPages = Math.max(timeRange ? 40 : 5, Math.ceil(windowLimit / PAGE_SIZE))
  const deadline = performance.now() + 5 * waitMs
  for (let page = 0; rows < query.limit; page++) {
    if (query.since !== undefined && anchor.timestamp <= query.since) break
    const timeLeft = deadline - performance.now()
    if (timeLeft <= 0 || page >= maxPages) {
      coverage = "Only available WhatsApp text was included; the history retrieval budget was reached."
      break
    }
    const count = Math.min(PAGE_SIZE, query.limit - rows)
    const confirmed = await requestPage(socket, anchor, count, signal, Math.min(waitMs, timeLeft))
    signal.throwIfAborted()
    // History events are ingested independently, including uncorrelated sync batches.
    rows = store.count(request, query)
    const next = store.anchor(request, key)
    if (!confirmed || next.key.id === anchor.key.id) {
      coverage = "Only available WhatsApp text was included; older history was unavailable or made no progress."
      break
    }
    anchor = next
  }
  return { messages: store.select(request, query), complete: false, coverage }
}
