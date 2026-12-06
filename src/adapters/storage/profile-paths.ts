import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const stateRoot = (stateDir?: string) => resolve(stateDir ?? join(homedir(), ".chat-summarizer"))
export const accountDirectory = (platform: "telegram" | "whatsapp", stateDir?: string) =>
  join(stateRoot(stateDir), `${platform}-account-default`)
