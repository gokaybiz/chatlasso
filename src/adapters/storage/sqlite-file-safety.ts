import { closeSync, constants, copyFileSync, fchmodSync, fstatSync, lstatSync, mkdtempSync, openSync, rmSync, type Stats } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"

/** Private SQLite open/inspection primitives: ownership, regular-file, link and sidecar safety. */

const uid = process.getuid?.()
function checkFile(s: Stats) {
  if (!s.isFile() || s.nlink !== 1 || (uid !== undefined && (s.uid !== uid || (s.mode & 0o022) !== 0)))
    throw new Error("Invalid private SQLite file.")
}

function privateDirectory(directory: string) {
  const dir = lstatSync(directory)
  if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || (dir.mode & 0o077) !== 0)))
    throw new Error("SQLite storage requires a private directory.")
}

function sidecars(file: string) {
  return ["-wal", "-shm", "-journal"].filter(suffix => {
    const s = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (!s) return false
    checkFile(s)
    if (uid !== undefined && (s.mode & 0o077) !== 0) throw new Error("SQLite sidecars must be private.")
    return true
  })
}

function databaseFiles(directory: string, name: string) {
  privateDirectory(directory)
  const file = join(directory, name), parts = sidecars(file), main = lstatSync(file, { throwIfNoEntry: false })
  if (main) checkFile(main)
  else if (parts.length) throw new Error("SQLite archive has orphaned sidecars.")
  return { file, parts, main }
}

/** Validate an existing archive before changing even its permissions or journal mode. */
export function inspectPrivateDatabase(directory: string, name: string, inspect: (db: DatabaseSync) => void): boolean {
  const { file, parts, main } = databaseFiles(directory, name)
  if (!main) return false
  if (!parts.includes("-wal") && !parts.includes("-journal")) {
    const db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true })
    try { inspect(db) } finally { db.close() }
  } else {
    // immutable=1 ignores uncheckpointed WAL commits. After an interrupted process,
    // let SQLite recover a private snapshot, not an as-yet unverified original.
    const scratch = mkdtempSync(join(directory, ".history-check-")), copy = join(scratch,"probe.sqlite")
    try {
      for (const part of ["", ...parts.filter(s => s !== "-shm")])
        copyFileSync(file + part, copy + part, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
      const db = new DatabaseSync(copy)
      try { inspect(db) } finally { db.close() }
    } finally { rmSync(scratch, {recursive:true, force:true}) }
  }
  return true
}

/** Open a private, validated file; SQLite must not follow or replay foreign sidecars. */
export function openPrivateDatabase(directory: string, name: string) {
  const { file } = databaseFiles(directory, name)
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600)
  try {
    const s = fstatSync(fd)
    checkFile(s)
    if (uid !== undefined && (s.mode & 0o077) !== 0) fchmodSync(fd, 0o600)
    const db = new DatabaseSync(file)
    try { db.exec("PRAGMA journal_mode=WAL"); return db } catch (error) { db.close(); throw error }
  } finally { closeSync(fd) }
}
