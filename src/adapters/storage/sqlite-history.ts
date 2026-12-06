import { createHash } from "node:crypto"
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

/** Both native archives use a private SQLite file keyed by the verified account, never the session secret. */
export function openHistoryDatabase(directory: string, accountId: string): DatabaseSync {
  const dir = lstatSync(directory), uid = process.getuid?.()
  if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || (dir.mode & 0o077) !== 0)))
    throw new Error("Chat history requires a private account directory.")
  const hash = createHash("sha256").update(accountId).digest("hex")
  const file = join(directory, `history-${hash}.sqlite`)
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600)
  try {
    const s = fstatSync(fd)
    if (!s.isFile() || s.nlink !== 1 || (uid !== undefined && s.uid !== uid)) throw new Error("Invalid chat history file.")
    if (uid !== undefined && (s.mode & 0o077) !== 0) fchmodSync(fd, 0o600)
  } finally { closeSync(fd) }
  const db = new DatabaseSync(file)
  try { db.exec("PRAGMA journal_mode=WAL"); return db } catch (error) { db.close(); throw error }
}
