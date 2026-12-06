import { chmod, lstat, mkdir, readdir } from "node:fs/promises"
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

async function canonical(root: string, accountDir: string) {
  if (!await directory(root)) return paths(accountDir)
  await directory(accountDir)
  const profile = paths(accountDir)
  await directory(profile.authDir)
  return profile
}

async function regularFile(path: string) {
  const s = await lstat(path), uid = process.getuid?.()
  if (!s.isFile() || s.nlink !== 1 || (uid !== undefined && (s.uid !== uid || (s.mode & 0o022) !== 0))) throw unsafe()
}

/** Prepare only the canonical WhatsApp profile. Older state is deliberately left untouched. */
export async function prepareWhatsAppProfile(stateDir?: string) {
  const root = stateRoot(stateDir), accountDir = accountDirectory("whatsapp", stateDir)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await directory(root)
  const profile = await canonical(root, accountDir)
  if (await directory(profile.authDir)) {
    for (const name of await readdir(profile.authDir)) if (name.endsWith(".json")) await regularFile(join(profile.authDir, name))
  }
  await mkdir(profile.authDir, { recursive: true, mode: 0o700 })
  await chmod(profile.accountDir, 0o700)
  await chmod(profile.authDir, 0o700)
  return profile
}

/** Metadata-only canonical profile inspection. Never create or read credential contents. */
export async function inspectWhatsAppProfile(stateDir?: string) {
  const profile = await canonical(stateRoot(stateDir), accountDirectory("whatsapp", stateDir))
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
