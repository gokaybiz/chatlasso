import type { StatementSync } from "node:sqlite"
import { MAX_MESSAGES } from "../../../core/conversation/windows.js"
import { isControlText, type ChatMessage } from "../../../core/message.js"
import type { HistoryPage, HistoryQuery } from "../../../core/ports/capabilities.js"
import { openHistoryDatabase } from "../../storage/account-history-database.js"
import { humanId, type Authors } from "./config.js"
import { directThreadOf, groupId, messageId, peerAuthor, speakerKey, threadOf, userPeerId } from "./messages.js"
import type { HistoryReader, NativeMessage } from "./native.js"

export class TelegramHistory {
  private readonly db
  private readonly insert: StatementSync
  private readonly sent: StatementSync
  private readonly original: StatementSync
  private readonly window: StatementSync
  readonly pseudonymKey: Uint8Array
  constructor(directory: string, private readonly account: string,
    private readonly addressed?: (text: string) => boolean) {
    this.db = openHistoryDatabase(directory, account)
    try {
      this.db.exec(`CREATE TABLE IF NOT EXISTS pseudonym_key(slot INTEGER PRIMARY KEY CHECK(slot=1), key BLOB NOT NULL CHECK(length(key)=32));
        INSERT OR IGNORE INTO pseudonym_key VALUES(1,randomblob(32));
        CREATE TABLE IF NOT EXISTS events(peer TEXT NOT NULL,thread TEXT NOT NULL,id INTEGER NOT NULL,ts INTEGER NOT NULL,
        role TEXT NOT NULL,author TEXT,name TEXT,body TEXT,parent INTEGER,PRIMARY KEY(peer,id));
        CREATE INDEX IF NOT EXISTS event_window ON events(peer,thread,ts DESC,id DESC) WHERE role='original';
        CREATE INDEX IF NOT EXISTS event_parent ON events(peer,thread,parent) WHERE parent IS NOT NULL;`)
      const key = this.db.prepare("SELECT key FROM pseudonym_key WHERE slot=1").get()?.key
      if (!(key instanceof Uint8Array) || key.byteLength !== 32) throw new Error("Telegram archive key is invalid.")
      this.pseudonymKey = key
      this.insert = this.db.prepare("INSERT OR IGNORE INTO events(peer,thread,id,ts,role,author,name,body,parent) VALUES(?,?,?,?,?,?,?,?,?)")
      this.sent = this.db.prepare("SELECT 1 FROM events WHERE peer=? AND thread=? AND id=? AND role='sent'")
      this.db.function("is_addressed", { deterministic: true }, body => typeof body === "string" && this.addressed?.(body) ? 1 : 0)
      this.db.function("is_control_text", { deterministic: true }, body => typeof body === "string" && isControlText(body) ? 1 : 0)
      this.original = this.db.prepare("SELECT 1 FROM events WHERE peer=? AND thread=? AND id=? AND author=? AND role='original' AND NOT is_addressed(body)")
      this.window = this.db.prepare(`SELECT id,ts,author,name,body,parent FROM events WHERE peer=? AND thread=? AND role='original'
        AND (? IS NULL OR author IN (SELECT value FROM json_each(?))) AND id<? AND ts<=? AND (? IS NULL OR ts>=?) AND (? IS NULL OR ts<?)
        AND NOT is_addressed(body) ORDER BY ts DESC,id DESC LIMIT ?`)
    } catch (error) { this.db.close(); throw error }
  }
  remember(m: ChatMessage, author: string, tracked = false, provisional = false) {
    const control = tracked || isControlText(m.text) || this.addressed?.(m.text) ||
      (m.replyToId !== undefined && this.sent.get(m.chatId, m.threadId, Number(m.replyToId)) !== undefined)
    const role = control ? "control" : provisional ? "pending" : "original"
    const { changes } = this.insert.run(m.chatId, m.threadId, Number(m.id), m.timestamp, role,
      role === "control" ? null : author, role === "original" ? m.speakerName ?? null : null, role === "original" ? m.text : null,
      m.replyToId ? Number(m.replyToId) : null)
    return changes === 1 ? role : undefined
  }
  recordDirect(m: ChatMessage, author: string) {
    this.db.prepare("UPDATE events SET role='original',author=?,name=?,body=? WHERE peer=? AND thread=? AND id=? AND ts=? AND author=? AND role='pending'")
      .run(author,m.speakerName ?? null,m.text,m.chatId,m.threadId,Number(m.id),m.timestamp,author)
  }
  invalidateOriginal(m: ChatMessage, author: string) {
    this.db.prepare("UPDATE events SET role='edited',author=NULL,name=NULL,body=NULL,parent=NULL WHERE peer=? AND thread=? AND id=? AND ts=? AND author=? AND role IN ('original','pending')")
      .run(m.chatId,m.threadId,Number(m.id),m.timestamp,author)
  }
  hasId(chat: string, id: number) {
    return this.db.prepare("SELECT 1 FROM events WHERE peer=? AND id=?").get(chat, id) !== undefined
  }
  hasOriginal(m: ChatMessage, author: string) {
    return this.original.get(m.chatId, m.threadId, Number(m.id), author) !== undefined
  }
  markSent(m: ChatMessage, id: string) {
    if (this.insert.run(m.chatId, m.threadId, Number(id), m.timestamp, "sent", null, null, null, null).changes !== 1)
      throw new Error("Conflicting outgoing Telegram message ID.")
    // A native update may have arrived before its parent's send acknowledgement. It is not evidence.
    this.db.prepare("UPDATE events SET role='control',author=NULL,name=NULL,body=NULL WHERE peer=? AND thread=? AND parent=? AND role IN ('original','pending')")
      .run(m.chatId, m.threadId, Number(id))
  }
  quotedOriginal(root: ChatMessage, id: string, authors: Authors): ChatMessage | undefined {
    if (!/^[1-9][0-9]*$/u.test(id) || !/^[1-9][0-9]*$/u.test(root.id)) return
    const grant = authors === "*" ? null : JSON.stringify([...authors])
    const row = this.db.prepare(`SELECT id,ts,author,name,body,parent FROM events WHERE peer=? AND thread=? AND id=?
      AND role='original' AND author IS NOT NULL AND author<>'' AND id<? AND ts<=?
      AND author<>? AND substr(author,1,1) BETWEEN '1' AND '9' AND author NOT GLOB '*[^0-9]*'
      AND (? IS NULL OR author IN (SELECT value FROM json_each(?))) AND NOT is_addressed(body) AND NOT is_control_text(body)`)
      .get(root.chatId, root.threadId, Number(id), Number(root.id), root.timestamp, this.account, grant, grant)
    if (!row || typeof row.body !== "string" || !row.body.trim() || isControlText(row.body) || typeof row.author !== "string") return
    const name = typeof row.name === "string" ? row.name : null
    const key = speakerKey(this.pseudonymKey, this.account, root.chatId, row.author)
    return { chatId: root.chatId, threadId: root.threadId, id: String(row.id), sequence: Number(row.id), timestamp: Number(row.ts),
      isDirect: root.isDirect, historical: true, fromSelf: false, mentionsSelf: false, text: row.body,
      speaker: name || "👤", speakerName: name, speakerKey: key, senderHash: key.slice(0, 8),
      ...(row.parent === null ? {} : { replyToId: String(row.parent) }) }
  }
  select(root: ChatMessage, q: HistoryQuery, authors: Authors): HistoryPage {
    const grant = authors === "*" ? null : JSON.stringify([...authors])
    const rows = this.window.all(root.chatId, root.threadId, grant, grant, Number(root.id), root.timestamp,
      q.since ?? null, q.since ?? null, q.until ?? null, q.until ?? null, q.limit)
    return { complete: false, messages: rows.reverse().map(row => {
      const name = typeof row.name === "string" ? row.name : null
      const key = speakerKey(this.pseudonymKey, this.account, root.chatId, String(row.author))
      return { chatId: root.chatId, threadId: root.threadId, id: String(row.id), sequence: Number(row.id), timestamp: Number(row.ts),
        isDirect: root.isDirect, historical: true, fromSelf: false, mentionsSelf: false, text: String(row.body),
        speaker: name || "👤", speakerName: name, speakerKey: key, senderHash: key.slice(0, 8), ...(row.parent === null ? {} : { replyToId: String(row.parent) }) }
    }) }
  }
  close() { this.db.close() }
}

/** An in-flight SDK call is not cancellable. Never wait beyond the caller/session/deadline or consume a late result. */
function whileActive<A>(promise: Promise<A>, signal: AbortSignal): Promise<A> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error("Telegram history read ended."))
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop()
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
  })
}

/** Filter headers before touching a returned body, even if an SDK search returns a non-matching row. */
function inPeer(m: NativeMessage, author: string | undefined, root: ChatMessage) {
  const actor = peerAuthor(m)
  if (m.className !== "Message" || !messageId(m.id) || m.id >= Number(root.id) || !actor || !humanId(actor) || (author !== undefined && actor !== author) ||
      m.date < 0 || !Number.isSafeInteger(m.date) || !Number.isSafeInteger(m.date * 1000)) return false
  const group = groupId(m.peerId), peer = group ?? userPeerId(m.peerId)
  if (peer !== root.chatId || root.isDirect !== !group) return false
  return (group ? threadOf(group, m.replyTo) : directThreadOf(peer, m.id, m.replyTo))?.threadId === root.threadId
}

const MAX_PAGES = 240, PAGE_SIZE = 100, MAX_AUTHORS = 32
export async function readTelegramHistory(store: TelegramHistory, root: ChatMessage, query: HistoryQuery, authors: Authors,
  reader: HistoryReader | undefined, signal: AbortSignal, check: () => void, parse: (m: NativeMessage) => ChatMessage | undefined): Promise<HistoryPage> {
  const q = { ...query, limit: Math.min(query.limit, MAX_MESSAGES + (query.since === undefined ? 0 : 1)) }
  check()
  const select = () => store.select(root, q, authors)
  if (!reader) return select() // trusted custom transport with no native page capability
  const scope = AbortSignal.any([signal, reader.lifetime]), budget = AbortSignal.any([scope, AbortSignal.timeout(q.limit > 1000 ? 45_000 : 10_000)])
  await whileActive(reader.verify(), budget); budget.throwIfAborted(); check()
  const cached = select()
  if (cached.messages.length === q.limit || (authors !== "*" && authors.size > MAX_AUTHORS)) return cached
  // Visit authors in rounds from the same frozen cutoff, not just the first author who fills the count.
  const cursors = (authors === "*" ? [undefined] : [...authors]).map(author => ({ author, offset: Number(root.id), found: 0 }))
  const maxPages = Math.min(MAX_PAGES, (Math.ceil(q.limit / PAGE_SIZE) + 4) * cursors.length)
  for (let pages = 0; cursors.length && pages < maxPages && !budget.aborted; pages++) {
    const cursor = cursors.shift()!, take = Math.min(PAGE_SIZE, q.limit - cursor.found)
    let rows: readonly NativeMessage[]
    try { rows = await whileActive(reader.page(cursor.author, cursor.offset, take, q.until, budget), budget) }
    catch { continue } // Unavailable sender/page: retain known authorized originals. Never widen the search.
    scope.throwIfAborted(); check()
    if (budget.aborted) break
    let oldest = cursor.offset, passedSince = false
    for (const m of rows.slice(0, take)) {
      if (!inPeer(m, cursor.author, root) || m.id >= oldest) continue
      oldest = m.id
      const time = m.date * 1000
      if (q.since !== undefined && time < q.since) { passedSince = true; continue }
      if (time > root.timestamp || (q.until !== undefined && time >= q.until)) continue
      const record = parse(m)
      if (record) {
        const actor = peerAuthor(m)!
        const saved = store.remember(record, actor)
        if (saved === "original" || saved === undefined && store.hasOriginal(record, actor)) cursor.found++
      }
    }
    if (!passedSince && rows.length === take && oldest < cursor.offset && cursor.found < q.limit) cursors.push({ ...cursor, offset: oldest })
  }
  scope.throwIfAborted(); check()
  return select()
}
