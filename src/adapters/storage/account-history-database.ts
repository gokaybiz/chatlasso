import { createHash } from "node:crypto"
import { openPrivateDatabase } from "./sqlite-file-safety.js"

/** Account-scoped archive keyed by verified account identity, never session secrets; schema and filename remain unchanged. */
export function accountHistoryFilename(accountId: string): string {
  const hash = createHash("sha256").update(accountId).digest("hex")
  return `history-${hash}.sqlite`
}

export function openHistoryDatabase(directory: string, accountId: string) {
  return openPrivateDatabase(directory, accountHistoryFilename(accountId))
}
