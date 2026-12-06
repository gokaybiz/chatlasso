import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, type Stats } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const uid = process.getuid?.()
function checkFile(s: Stats) {
  if (!s.isFile() || s.nlink !== 1 || (uid !== undefined && (s.uid !== uid || (s.mode & 0o022) !== 0)))
    throw new Error("Invalid private SQLite file.")
}

/** The containing directory must already be private. Validate sidecars before SQLite can follow or replay them. */
export function openPrivateDatabase(directory: string, name: string) {
  const dir = lstatSync(directory)
  if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || (dir.mode & 0o077) !== 0)))
    throw new Error("SQLite storage requires a private directory.")
  const file = join(directory, name)
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const s = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (s) checkFile(s)
  }
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600)
  try {
    const s = fstatSync(fd)
    checkFile(s)
    if (uid !== undefined && (s.mode & 0o077) !== 0) fchmodSync(fd, 0o600)
    const db = new DatabaseSync(file)
    try { db.exec("PRAGMA journal_mode=WAL"); return db } catch (error) { db.close(); throw error }
  } finally { closeSync(fd) }
}
