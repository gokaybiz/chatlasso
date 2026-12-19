import { mkdirSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { openPrivateDatabase } from "./sqlite-file-safety.js"
import { Effect } from "effect"
import { MAX_NOTE_CHARS, MAX_NOTES, publicMemoryLabel, type MemoryScope, type MemoryStore } from "../../core/ports/memory.js"

const validKey = (value: string) => typeof value === "string" && !!value.trim() && value.length <= 512 && !value.includes("\0")
const validScope = (scope: MemoryScope) => validKey(scope.namespace) && validKey(scope.chatId) && validKey(scope.threadId)
const validNote = (text: string) => typeof text === "string" && !!text.trim() && text.length <= MAX_NOTE_CHARS && !text.includes("\0")

/** A lazy private SQLite note store. Every operation opens and closes its own connection. */
export function makeSqliteNoteStore(directory: string): MemoryStore {
  const withDatabase = <A>(run: (db: DatabaseSync) => A): Effect.Effect<A, Error> => Effect.try({
    try: () => {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const db = openPrivateDatabase(directory, "memory.sqlite")
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS notes (
            namespace TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL,
            author TEXT NOT NULL, text TEXT NOT NULL,
            saved_by_label TEXT, source_label TEXT, source_time INTEGER,
            PRIMARY KEY(namespace, chat, thread, author, text)
          );
          CREATE INDEX IF NOT EXISTS notes_scope ON notes(namespace, chat, thread);`)
        const columns = new Set((db.prepare("PRAGMA table_info(notes)").all() as { name: string }[]).map(column => column.name))
        db.exec("BEGIN IMMEDIATE")
        try {
          if (!columns.has("saved_by_label")) db.exec("ALTER TABLE notes ADD COLUMN saved_by_label TEXT")
          if (!columns.has("source_label")) db.exec("ALTER TABLE notes ADD COLUMN source_label TEXT")
          if (!columns.has("source_time")) db.exec("ALTER TABLE notes ADD COLUMN source_time INTEGER")
          if (!columns.has("row_token")) db.exec("ALTER TABLE notes ADD COLUMN row_token TEXT")
          db.exec("COMMIT")
        } catch (error) {
          try { db.exec("ROLLBACK") } catch { /* transaction may already have ended */ }
          throw error
        }
        return run(db)
      } finally {
        db.close()
      }
    },
    catch: () => new Error("Memory store operation failed")
  })

  const list: MemoryStore["list"] = scope => {
    if (!validScope(scope)) return Effect.fail(new Error("Invalid memory scope"))
    return withDatabase(db => db.prepare("SELECT text,saved_by_label,source_label,source_time FROM notes WHERE namespace=? AND chat=? AND thread=? ORDER BY rowid")
      .all(scope.namespace, scope.chatId, scope.threadId).map(row => ({ text: String(row.text),
        ...(typeof row.saved_by_label === "string" && { savedByLabel: row.saved_by_label }),
        ...(typeof row.source_label === "string" && { sourceLabel: row.source_label }),
        ...(typeof row.source_time === "number" && { sourceTime: row.source_time }) })))
  }
  const add: MemoryStore["add"] = (scope, author, text, provenance) => {
    if (!validScope(scope) || !validKey(author) || !validNote(text) || text !== text.trim()) return Effect.fail(new Error("Invalid memory entry"))
    return withDatabase(db => {
      db.exec("BEGIN IMMEDIATE")
      try {
        const existing = db.prepare("SELECT 1 FROM notes WHERE namespace=? AND chat=? AND thread=? AND author=? AND text=?")
          .get(scope.namespace, scope.chatId, scope.threadId, author, text)
        if (existing) { db.exec("COMMIT"); return "duplicate" as const }
        const count = db.prepare("SELECT count(*) AS n FROM notes WHERE namespace=? AND chat=? AND thread=?")
          .get(scope.namespace, scope.chatId, scope.threadId) as { n: number }
        if (count.n >= MAX_NOTES) { db.exec("COMMIT"); return "full" as const }
        const savedByLabel = provenance?.savedByLabel
        const sourceLabel = provenance?.sourceLabel
        const sourceTime = provenance?.sourceTime
        const validLabel = (label: unknown) => label === undefined || typeof label === "string" && publicMemoryLabel(label) === label
        if (!validLabel(savedByLabel) || !validLabel(sourceLabel) || sourceTime !== undefined && (!Number.isSafeInteger(sourceTime) || Math.abs(sourceTime) > 8_640_000_000_000_000)) {
          db.exec("ROLLBACK"); throw new Error("Invalid memory provenance")
        }
        db.prepare("INSERT INTO notes(namespace,chat,thread,author,text,saved_by_label,source_label,source_time,row_token) VALUES(?,?,?,?,?,?,?,?,hex(randomblob(16)))")
          .run(scope.namespace, scope.chatId, scope.threadId, author, text, savedByLabel ?? null, sourceLabel ?? null, sourceTime ?? null)
        db.exec("COMMIT")
        return "added" as const
      } catch (error) {
        try { db.exec("ROLLBACK") } catch { /* transaction may already have ended */ }
        throw error
      }
    })
  }
  const forget: MemoryStore["forget"] = (scope, author, text) => {
    if (!validScope(scope) || !validKey(author) || !validNote(text)) return Effect.fail(new Error("Invalid memory entry"))
    return withDatabase(db => db.prepare("DELETE FROM notes WHERE namespace=? AND chat=? AND thread=? AND author=? AND text=?")
      .run(scope.namespace, scope.chatId, scope.threadId, author, text).changes === 1)
  }
  const listOwned: MemoryStore["listOwned"] = (scope, author) => {
    if (!validScope(scope) || !validKey(author)) return Effect.fail(new Error("Invalid memory scope"))
    return withDatabase(db => db.prepare("SELECT text FROM notes WHERE namespace=? AND chat=? AND thread=? AND author=? ORDER BY rowid LIMIT ?")
      .all(scope.namespace, scope.chatId, scope.threadId, author, MAX_NOTES).map(row => ({ text: String(row.text) })))
  }
  const groupDeletionCandidate: NonNullable<MemoryStore["groupDeletionCandidate"]> = (scope, text) => {
    if (!validScope(scope) || !validNote(text)) return Effect.fail(new Error("Invalid memory entry"))
    const namespace = scope.namespace, chat = scope.chatId, thread = scope.threadId, exactText = text
    return withDatabase(db => {
      const rows = db.prepare("SELECT author,saved_by_label,row_token FROM notes WHERE namespace=? AND chat=? AND thread=? AND text=? LIMIT 2")
        .all(namespace, chat, thread, exactText) as { author: unknown; saved_by_label: unknown; row_token: unknown }[]
      if (rows.length !== 1) return undefined
      const row = rows[0]!
      if (typeof row.author !== "string" || !validKey(row.author) ||
          row.saved_by_label !== null && (typeof row.saved_by_label !== "string" || row.saved_by_label !== "" && publicMemoryLabel(row.saved_by_label) !== row.saved_by_label) ||
          row.row_token !== null && (typeof row.row_token !== "string" || !/^[0-9A-F]{32}$/u.test(row.row_token))) return undefined
      const author = row.author, savedByLabel = row.saved_by_label as string | null, rowToken = row.row_token as string | null
      return { author, unlabeled: savedByLabel === null || savedByLabel === "", removeIfUnchanged: () => withDatabase(current => {
        const deleted = current.prepare(`DELETE FROM notes WHERE namespace=? AND chat=? AND thread=? AND author=? AND text=?
          AND saved_by_label IS ? AND row_token IS ?
          AND (SELECT count(*) FROM notes WHERE namespace=? AND chat=? AND thread=? AND text=?)=1`)
          .run(namespace, chat, thread, author, exactText, savedByLabel, rowToken,
            namespace, chat, thread, exactText)
        return deleted.changes === 1
      }) }
    })
  }
  return { list, add, forget, listOwned, groupDeletionCandidate }
}

/** Stable public factory name retained for chat-lasso/adapters/storage/sqlite-memory. */
export const makeSqliteMemory = makeSqliteNoteStore
