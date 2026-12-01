import { Effect, Predicate } from "effect"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { makeCodexProvider } from "./codex.js"
import { runBot, type ChatDriver } from "./core.js"

export * from "./core.js"
export * from "./codex.js"

const help = `Chat Summarizer — default driver: WhatsApp (Baileys)
  npm start -- --setup    link once in a private terminal; exits after a successful connection
  npm start               listen using the saved account
  npm run demo            exercise a sample feed without credentials

To use another driver, set CHAT_DRIVER_MODULE to a trusted local module exporting a ChatDriver as default.
For WhatsApp, use WHATSAPP_ALLOWED_CHATS (comma-separated chat JIDs) or explicitly WHATSAPP_ALLOW_ALL=1 before listening.
Use WHATSAPP_PAIRING_PHONE during setup for phone-code linking instead of QR (international digits only).
State: ~/.chat-summarizer/account-default/; override the parent directory with CHAT_SUMMARIZER_STATE_DIR.
Codex CLI must be installed and logged in. Default: gpt-6-luna, medium reasoning (CODEX_MODEL/CODEX_BIN overrides).
Commands: /summarize 50 or /summarize 1month. In groups, natively mention the linked account.`

function isDriver(value: unknown): value is ChatDriver {
  return Predicate.isObject(value) && Predicate.isFunction(value.run) && Predicate.isFunction(value.history) &&
    Predicate.isFunction(value.reply) && (value.setup === undefined || Effect.isEffect(value.setup))
}

async function selectDriver(setup: boolean): Promise<ChatDriver> {
  const modulePath = process.env.CHAT_DRIVER_MODULE
  if (modulePath) {
    const driver: unknown = (await import(pathToFileURL(resolve(modulePath)).href)).default
    if (!isDriver(driver)) throw new Error("CHAT_DRIVER_MODULE must default-export a ChatDriver with run, history and reply methods.")
    return driver
  }
  const allowAllChats = process.env.WHATSAPP_ALLOW_ALL === "1"
  const allowedChats = (process.env.WHATSAPP_ALLOWED_CHATS ?? "").split(",").map(x => x.trim()).filter(Boolean)
  if (!setup && !allowAllChats && !allowedChats.length) throw new Error("Configure WHATSAPP_ALLOWED_CHATS or explicitly set WHATSAPP_ALLOW_ALL=1.")
  if (setup && !process.stdout.isTTY) throw new Error("Run setup in a private interactive terminal, not a redirected log.")
  const { makeWhatsAppDriver } = await import("./whatsapp.js")
  return makeWhatsAppDriver({ allowAllChats, allowedChats, stateDir: process.env.CHAT_SUMMARIZER_STATE_DIR,
    pairingPhone: process.env.WHATSAPP_PAIRING_PHONE })
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length === 1 && ["--help", "-h", "help"].includes(args[0])) { console.log(help); return }
  const setup = args.length === 1 && ["--setup", "setup"].includes(args[0])
  if (args.length && !setup && !(args.length === 1 && args[0] === "start")) throw new Error("Unknown arguments. See --help.")
  const driver = await selectDriver(setup)
  if (setup && !driver.setup) { console.log("This driver does not require interactive setup."); return }
  const stop = new AbortController()
  const onSignal = () => stop.abort()
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
  try {
    const program = setup ? driver.setup! : runBot(driver, makeCodexProvider({ model: process.env.CODEX_MODEL }))
    await Effect.runPromise(program, { signal: stop.signal })
    if (setup && !stop.signal.aborted) console.log("Driver setup complete. Configure the authorized chats, then run npm start.")
  } catch (error) { if (!stop.signal.aborted) throw error } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Unable to start chat summarizer")
    process.exitCode = 1
  })
}
