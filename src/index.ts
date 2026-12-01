import { Effect } from "effect"
import { pathToFileURL } from "node:url"
import { makeCodexProvider } from "./codex.js"
import { runBot } from "./core.js"
import { makeWhatsAppDriver } from "./whatsapp.js"

export * from "./core.js"
export * from "./codex.js"
export * from "./whatsapp.js"

export const main = async (args = process.argv.slice(2)): Promise<void> => {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Chat Summarizer\n\nUsage: npm start [-- --setup]\n\nSet WHATSAPP_ALLOWED_CHATS to comma-separated chat IDs, or explicitly set WHATSAPP_ALLOW_ALL=1. Setup displays a QR in this terminal. Codex CLI must be installed and logged in. State: ~/.chat-summarizer/`)
    return
  }
  const setup = args.includes("--setup")
  const allowAllChats = process.env.WHATSAPP_ALLOW_ALL === "1"
  const allowedChats = (process.env.WHATSAPP_ALLOWED_CHATS ?? "").split(",").map((x) => x.trim()).filter(Boolean)
  if (!allowAllChats && allowedChats.length === 0) throw new Error("Configure WHATSAPP_ALLOWED_CHATS or explicitly opt in with WHATSAPP_ALLOW_ALL=1")
  await Effect.runPromise(runBot(makeWhatsAppDriver({ setup, allowAllChats, allowedChats }), makeCodexProvider()))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Unable to start chat summarizer")
    process.exitCode = 1
  })
}
