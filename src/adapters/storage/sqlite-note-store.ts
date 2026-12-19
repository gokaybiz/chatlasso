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
        db.prepare("INSERT INTO notes(namespace,chat,thread,author,text,saved_by_label,source_label,source_time) VALUES(?,?,?,?,?,?,?,?)")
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
  return { list, add, forget, listOwned }
}

/** Stable public factory name retained for chat-lasso/adapters/storage/sqlite-memory. */
export const makeSqliteMemory = makeSqliteNoteStore
