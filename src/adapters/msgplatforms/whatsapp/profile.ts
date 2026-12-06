import { chmod, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import { accountDirectory, stateRoot } from "../../storage/profile-paths.js"

const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT"
const unsafe = () => new Error("WhatsApp requires owned profile paths, without links or write access for other users.")
async function directory(path: string) {
  try {
    const s = await lstat(path), uid = process.getuid?.()
    if (!s.isDirectory() || (uid !== undefined && (s.uid !== uid || (s.mode & 0o022) !== 0))) throw unsafe()
    return true
  } catch (e) { if (missing(e)) return false; throw e }
}

const paths = (accountDir: string) => {
  const authDir = join(accountDir, "auth")
  return { accountDir, authDir, credentialsFile: join(authDir, "creds.json") }
}

async function locate(root: string, canonical: string) {
  const legacy = join(root, "account-default")
  if (!await directory(root)) return paths(canonical)
  const [old, current] = await Promise.all([directory(legacy), directory(canonical)])
  if (old && current) throw new Error("Both WhatsApp profile directories exist. Stop all listeners and keep only the intended profile; nothing was opened.")
  const profile = paths(old ? legacy : canonical)
  await directory(profile.authDir)
  return profile
}

async function regularFile(path: string) {
  const s = await lstat(path), uid = process.getuid?.()
  if (!s.isFile() || s.nlink !== 1 || (uid !== undefined && (s.uid !== uid || (s.mode & 0o022) !== 0))) throw unsafe()
}

/** First use after upgrading moves the entire stopped legacy profile, including SQLite sidecars, in one rename. */
export async function prepareWhatsAppProfile(stateDir?: string) {
  const root = stateRoot(stateDir), canonical = accountDirectory("whatsapp", stateDir)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await directory(root)
  const lock = join(root, ".whatsapp-profile-transition.lock")
  const lease = await open(lock, "wx", 0o600).catch(() => { throw new Error("Could not lock the WhatsApp profile. Stop other instances and check the profile transition lock.") })
  try {
    const profile = await locate(root, canonical)
    if (await directory(profile.authDir)) {
      for (const name of await readdir(profile.authDir)) if (name.endsWith(".json")) await regularFile(join(profile.authDir, name))
    }
    if (profile.accountDir !== canonical) {
      for (const name of await readdir(profile.accountDir)) if (/^history-.*\.sqlite(?:-(?:wal|shm|journal))?$/u.test(name)) await regularFile(join(profile.accountDir, name))
      await rename(profile.accountDir, canonical)
    }
    const result = paths(canonical)
    await mkdir(result.authDir, { recursive: true, mode: 0o700 })
    await chmod(result.accountDir, 0o700)
    await chmod(result.authDir, 0o700)
    return result
  } finally { try { await lease.close() } finally { await unlink(lock) } }
}

/** Metadata only. Inspection must not migrate or create a profile or read any credential contents. */
export async function inspectWhatsAppProfile(stateDir?: string) {
  const profile = await locate(stateRoot(stateDir), accountDirectory("whatsapp", stateDir))
  let credentialsFileStatus: "present" | "missing" | "inaccessible" | "not a regular file"
  try {
    credentialsFileStatus = (await lstat(profile.credentialsFile)).isFile() ? "present" : "not a regular file"
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error
    if (error.code === "ENOENT") credentialsFileStatus = "missing"
    else if (error.code === "EACCES" || error.code === "EPERM") credentialsFileStatus = "inaccessible"
    else throw error
  }
  return { driver: "whatsapp", ...profile, credentialsFileStatus }
}
