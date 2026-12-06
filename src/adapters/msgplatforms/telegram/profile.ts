import { randomBytes } from "node:crypto"
import { chmod, link, lstat, mkdir, open, readFile, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { Schema } from "effect"
import { isTelegramId } from "./config.js"

const ProfileSchema = Schema.Struct({ accountId: Schema.String, session: Schema.String })
export interface TelegramProfile { readonly accountId: string; readonly session: string }
const missing = "Telegram account is not set up. Run npm start -- --setup in a private terminal."
const invalid = "Telegram account profile is invalid or insecure. Remove it explicitly and run npm start -- --setup to relink."

export function telegramProfile(stateDir?: string) {
  const accountDir = resolve(stateDir ?? join(homedir(), ".chat-summarizer"), "telegram-account-default")
  return { accountDir, sessionFile: join(accountDir, "session.json") }
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" && info.uid !== process.getuid?.())) throw new Error(invalid)
  await chmod(path, 0o700)
}

export async function telegramProfileExists(stateDir?: string): Promise<boolean> {
  try { await lstat(telegramProfile(stateDir).sessionFile); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw new Error(invalid) }
}

export async function readTelegramProfile(stateDir?: string): Promise<TelegramProfile> {
  const { accountDir, sessionFile } = telegramProfile(stateDir)
  try {
    const info = await lstat(sessionFile)
    if (!info.isFile() || info.isSymbolicLink() || (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw new Error(invalid)
    const parsed: unknown = JSON.parse(await readFile(sessionFile, "utf8"))
    const profile = Schema.decodeUnknownSync(ProfileSchema)(parsed)
    if (!isTelegramId(profile.accountId) || !profile.session.trim()) throw new Error(invalid)
    const dir = await lstat(accountDir)
    if (!dir.isDirectory() || dir.isSymbolicLink() || (process.platform !== "win32" && ((dir.mode & 0o077) !== 0 || dir.uid !== process.getuid?.()))) throw new Error(invalid)
    return profile
  } catch (error) {
    if (error instanceof Error && error.message === invalid) throw error
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(missing)
    throw new Error(invalid)
  }
}

/** Publish a first verified session without ever replacing a different identity or partial profile. */
export async function saveTelegramProfile(stateDir: string | undefined, profile: TelegramProfile): Promise<void> {
  if (!isTelegramId(profile.accountId) || !profile.session.trim()) throw new Error("Telegram account verification failed; no session was saved.")
  const { accountDir, sessionFile } = telegramProfile(stateDir)
  await privateDirectory(accountDir)
  const tempFile = join(accountDir, `.session-${process.pid}-${randomBytes(12).toString("hex")}.tmp`)
  const body = JSON.stringify(profile)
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
