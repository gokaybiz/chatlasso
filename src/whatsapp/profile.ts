import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

/** Resolve exactly the same profile for login, listening and offline diagnostics. */
export function whatsAppProfile(stateDir?: string) {
  const accountDir = resolve(stateDir ?? join(homedir(), ".chat-summarizer"), "account-default")
  const authDir = join(accountDir, "auth")
  return { accountDir, authDir, credentialsFile: join(authDir, "creds.json") }
}

/** Inspect file metadata only. Presence does not prove that the linked session is valid. */
export async function inspectWhatsAppProfile(stateDir?: string) {
  const paths = whatsAppProfile(stateDir)
  let credentialsFileStatus: "present" | "missing" | "inaccessible" | "not a regular file"
  try {
    credentialsFileStatus = (await stat(paths.credentialsFile)).isFile() ? "present" : "not a regular file"
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error
    if (error.code === "ENOENT") credentialsFileStatus = "missing"
    else if (error.code === "EACCES" || error.code === "EPERM") credentialsFileStatus = "inaccessible"
    else throw error
  }
  return { driver: "whatsapp", ...paths, credentialsFileStatus }
}
