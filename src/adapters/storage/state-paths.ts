import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const stateRoot = (stateDir?: string) => resolve(stateDir ?? join(homedir(), ".chat-summarizer"))
/** Account state lives in a validated, adapter-named namespace; persisted directory names are unchanged. */
export const accountDirectory = (namespace: string, stateDir?: string) => {
  if (typeof namespace !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/u.test(namespace) ||
      namespace === "constructor" || namespace === "prototype")
    throw new Error("Account namespace must be a safe lowercase adapter key.")
  return join(stateRoot(stateDir), `${namespace}-account-default`)
}
