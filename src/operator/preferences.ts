import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import { stateRoot } from "../adapters/storage/state-paths.js"
import { Schema } from "effect"
import { allConversations } from "../core/ports/chat-selection.js"

const Grant = Schema.Struct({ kind: Schema.Literals(["group", "direct", "all"]), id: Schema.String, authors: Schema.optionalKey(Schema.Array(Schema.String)), label: Schema.optionalKey(Schema.String) })
const Listener = Schema.Struct({ driver: Schema.String, binding: Schema.optionalKey(Schema.String), account: Schema.optionalKey(Schema.String), chats: Schema.Array(Grant) })
const Settings = Schema.Struct({ version: Schema.Literal(1), listeners: Schema.Array(Listener) })
export type Preferences = typeof Settings.Type
export type ListenerChoice = typeof Listener.Type
const error = () => new Error("Listener settings are invalid or not private. No fallback permissions were used.")
const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT"
const LIMIT = 1024 * 1024

export const isExactId = (s: string) => typeof s === "string" && s.length > 0 && s.length <= 512 &&
  s === s.trim() && !/[\p{C}\p{Zl}\p{Zp}*]/u.test(s) && !["__proto__", "constructor", "prototype"].includes(s)
export const pluginAlias = (s: string) => /^[a-z][a-z0-9_-]{0,47}$/u.test(s) && isExactId(s)
export const driverKey = (s: string) => pluginAlias(s) || (s.startsWith("plugin:") && pluginAlias(s.slice(7)))
const unique = (xs: readonly string[]) => new Set(xs).size === xs.length

/** Decode strictly: stripping an unknown grant field could turn a restricted grant into a broad one. */
export function preferences(value: unknown): Preferences {
  try {
    const p = Schema.decodeUnknownSync(Settings)(value, { onExcessProperty: "error" })
    if (p.listeners.length > 64 || !unique(p.listeners.map(l => l.driver))) throw error()
    for (const { driver, binding, account, chats } of p.listeners) {
      if (!driverKey(driver) ||
          (binding !== undefined && (!driver.startsWith("plugin:") || !/^[a-f0-9]{64}$/u.test(binding))) || (account !== undefined && !isExactId(account)) || chats.length > 4096 || !unique(chats.map(c => c.id))) throw error()
      if (allConversations(chats) && account !== undefined) continue
      for (const { kind, id, authors, label } of chats) {
        if (kind === "all" || !isExactId(id) || (label !== undefined &&
            (kind !== "direct" || label !== label.trim() || !label.length || label.length > 100 || /[\p{C}\p{Zl}\p{Zp}]/u.test(label))) ||
            (authors !== undefined &&
            (kind !== "group" || !authors.length || authors.length > 4096 || !unique(authors) || !authors.every(isExactId)))) throw error()
      }
    }
    return p
  } catch { throw error() }
}

export { stateRoot }
async function directory(path: string, create: boolean, privateOnly: boolean) {
  if (create) await mkdir(path, { mode: 0o700, recursive: true })
  let info
  try { info = await lstat(path) } catch (e) { if (absent(e) && !create) return false; throw error() }
  const uid = process.getuid?.()
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & (privateOnly ? 0o077 : 0o022)) !== 0))) throw error()
  return true
}

async function folder(stateDir: string | undefined, create: boolean) {
  const root = stateRoot(stateDir), dir = join(root, "operator")
  if (!await directory(root, create, false) || !await directory(dir, create, true)) return
  return dir
}

async function readFileIn(dir: string): Promise<Preferences | undefined> {
  const path = join(dir, "listeners.json")
  try { const info = await lstat(path); if (!info.isFile()) throw error() }
  catch (e) { if (absent(e)) return; throw error() }
  const f = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const s = await f.stat(), uid = process.getuid?.()
    if (!s.isFile() || s.nlink !== 1 || s.size > LIMIT || (uid !== undefined && ((s.mode & 0o077) !== 0 || s.uid !== uid))) throw error()
    return preferences(JSON.parse(await f.readFile("utf8")))
  } finally { await f.close() }
}

export async function readPreferences(stateDir?: string): Promise<Preferences | undefined> {
  try { const dir = await folder(stateDir, false); return dir ? await readFileIn(dir) : undefined }
  catch { throw error() }
}

/** A wizard only replaces the snapshot it edited. Cancellation or a concurrent change cannot resurrect grants. */
export async function savePreferences(stateDir: string | undefined, next: Preferences, previous: Preferences | undefined): Promise<void> {
  const body = JSON.stringify(preferences(next)) + "\n"
  if (Buffer.byteLength(body) > LIMIT) throw error()
  const dir = await folder(stateDir, true)
  if (!dir) throw error()
  const lock = join(dir, ".listeners.lock"), temp = join(dir, `.listeners-${randomUUID()}.tmp`)
  const lease = await open(lock, "wx", 0o600).catch(() => { throw new Error("Listener settings are being edited or cannot be locked; nothing was saved.") })
  try {
    if (JSON.stringify(await readFileIn(dir)) !== JSON.stringify(previous))
      throw new Error("Listener settings changed during selection. Run --list-chats again; nothing was saved.")
    const file = await open(temp, "wx", 0o600)
    try { await file.writeFile(body); await file.sync() } finally { await file.close() }
    await rename(temp, join(dir, "listeners.json"))
  } finally {
    await unlink(temp).catch(() => {})
    try { await lease.close() } finally { await unlink(lock) }
  }
}
