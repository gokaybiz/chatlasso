import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, mkdir, open, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Schema } from "effect"
import { isTelegramId } from "./config.js"

const ProfileSchema = Schema.Struct({ accountId: Schema.String, session: Schema.String })
export interface TelegramProfile { readonly accountId: string; readonly session: string }
const missing = "Telegram account is not set up. Run npm start -- --setup telegram in a private terminal."
const invalid = "Telegram account profile is invalid or insecure. Remove it explicitly and run npm start -- --setup telegram to relink."

export function telegramProfile(stateDir?: string) {
  const accountDir = resolve(stateDir ?? join(homedir(), ".chat-summarizer"), "telegram-account-default")
  return { accountDir, sessionFile: join(accountDir, "session.json") }
}

async function privateDirectory(path: string, create = false) {
  for (const [dir, mask] of [[dirname(path), 0o022], [path, 0o077]] as const) {
    if (create) await mkdir(dir, { recursive: true, mode: 0o700 })
    const info = await lstat(dir), uid = process.getuid?.()
    if (!info.isDirectory() || (uid !== undefined && ((info.mode & mask) !== 0 || info.uid !== uid))) throw new Error(invalid)
  }
}

export async function telegramProfileExists(stateDir?: string): Promise<boolean> {
  const { accountDir, sessionFile } = telegramProfile(stateDir)
  try { await privateDirectory(accountDir); await lstat(sessionFile); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw new Error(invalid) }
}

export async function readTelegramProfile(stateDir?: string): Promise<TelegramProfile> {
  const { accountDir, sessionFile } = telegramProfile(stateDir)
  try {
    await privateDirectory(accountDir)
    const file = await open(sessionFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const info = await file.stat(), uid = process.getuid?.()
      if (!info.isFile() || info.size > 64 * 1024 || (uid !== undefined && ((info.mode & 0o077) !== 0 || info.uid !== uid))) throw new Error(invalid)
      const profile = Schema.decodeUnknownSync(ProfileSchema)(JSON.parse(await file.readFile("utf8")), { onExcessProperty: "error" })
      if (!isTelegramId(profile.accountId) || !profile.session.trim()) throw new Error(invalid)
      return profile
    } finally { await file.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(missing)
    throw new Error(invalid)
  }
}

/** Publish a first verified session without ever replacing a different identity or partial profile. */
export async function saveTelegramProfile(stateDir: string | undefined, profile: TelegramProfile): Promise<void> {
  if (!isTelegramId(profile.accountId) || !profile.session.trim()) throw new Error("Telegram account verification failed; no session was saved.")
  const { accountDir, sessionFile } = telegramProfile(stateDir)
  await privateDirectory(accountDir, true)
  const tempFile = join(accountDir, `.session-${process.pid}-${randomBytes(12).toString("hex")}.tmp`)
  const body = JSON.stringify({ accountId: profile.accountId, session: profile.session })
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(tempFile, "wx", 0o600)
    await handle.writeFile(body, "utf8")
    await handle.sync()
    await handle.close()
    handle = undefined
    await link(tempFile, sessionFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = await readTelegramProfile(stateDir)
      if (existing.accountId !== profile.accountId) throw new Error("A different Telegram account is already linked. Remove its profile explicitly before relinking.")
      return
    }
    throw new Error("Telegram account profile could not be saved securely.")
  } finally {
    await handle?.close().catch(() => {})
    await unlink(tempFile).catch(() => {})
  }
}
