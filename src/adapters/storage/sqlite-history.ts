import { createHash } from "node:crypto"
import { openPrivateDatabase } from "./private-sqlite.js"

/** The verified account, never the session secret, owns this native archive. */
export function openHistoryDatabase(directory: string, accountId: string) {
  const hash = createHash("sha256").update(accountId).digest("hex")
  return openPrivateDatabase(directory, `history-${hash}.sqlite`)
}
