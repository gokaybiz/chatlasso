import { Effect, Predicate } from "effect"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { makeCodexProvider } from "./codex.js"
import { makeResponsesProvider } from "./responses.js"
import { runBot, type ChatDriver, type SummaryProvider } from "./core.js"

export * from "./core.js"
export * from "./codex.js"
export * from "./responses.js"

const help = `Chat Summarizer — default driver: WhatsApp (Baileys)
  npm start -- --session-info  show the WhatsApp session path and credential-file presence (offline)
  npm start -- --setup    link once in a private terminal; exits after a successful connection
  npm start -- --list-chats  show linked group names and IDs privately, without reading chat history
  npm start               use the saved account (.env is loaded by npm start)
  CHAT_LISTEN_ONLY=1 npm start  connect without archiving, summarizing, or posting messages
  npm run demo            exercise a sample feed without credentials

Use CHAT_DRIVER_MODULE or CHAT_PROVIDER_MODULE for a trusted local default export (ChatDriver or SummaryProvider).
Set WHATSAPP_ALLOWED_CHATS to comma-separated group IDs (@g.us). DMs and unlisted groups are ignored.
Use WHATSAPP_PAIRING_PHONE during setup for phone-code linking instead of QR (international digits only).
State: ~/.chat-summarizer/account-default/; override the parent directory with CHAT_SUMMARIZER_STATE_DIR.
CHAT_DEFAULT_LANGUAGE selects the fallback for help/empty history (e.g. tr); chat output uses the majority language.
Model transport defaults to codex: the existing subscription CLI (not guaranteed tool-free). Explicitly opt into the tool-free Responses transport with CHAT_MODEL_TRANSPORT=responses and OPENAI_API_KEY; it makes externally billed API calls and never falls back. Default model: gpt-6-luna, medium reasoning (CODEX_MODEL overrides either built-in transport; CODEX_BIN applies only to codex).
Commands in allowed groups: /help, /summarize 50 or 3 months, /ask 50 <question> or 1year <question>. Counts 1-900; UTC units: seconds, minutes, hours, days, weeks, months, years (compact or spaced). Time ranges search up to 5,000 available messages by default (CHAT_MAX_TIME_MESSAGES). No mention needed.`

function isDriver(value: unknown): value is ChatDriver {
  return Predicate.isObject(value) && Predicate.isFunction(value.run) && Predicate.isFunction(value.history) &&
    Predicate.isFunction(value.reply) && (value.setup === undefined || Effect.isEffect(value.setup)) &&
    (value.listChats === undefined || Effect.isEffect(value.listChats)) &&
    (value.listenOnly === undefined || Predicate.isFunction(value.listenOnly)) &&
    (value.formatSummary === undefined || Predicate.isFunction(value.formatSummary))
}

async function selectDriver(mode: "setup" | "start" | "list"): Promise<ChatDriver> {
  const modulePath = process.env.CHAT_DRIVER_MODULE
  if (modulePath) {
    const driver: unknown = (await import(pathToFileURL(resolve(modulePath)).href)).default
    if (!isDriver(driver)) throw new Error("CHAT_DRIVER_MODULE must default-export a ChatDriver with run, history and reply methods.")
    return driver
  }
  const allowAllChats = process.env.WHATSAPP_ALLOW_ALL === "1"
  const allowedChats = (process.env.WHATSAPP_ALLOWED_CHATS ?? "").split(",").map(x => x.trim()).filter(Boolean)
  if (mode !== "start" && !process.stdout.isTTY) throw new Error("Run setup or chat discovery in a private interactive terminal, not a redirected log.")
  const { makeWhatsAppDriver } = await import("./whatsapp.js")
  return makeWhatsAppDriver({ allowAllChats, allowedChats, stateDir: process.env.CHAT_SUMMARIZER_STATE_DIR,
    pairingPhone: process.env.WHATSAPP_PAIRING_PHONE })
}

function isProvider(value: unknown): value is SummaryProvider {
  return Predicate.isObject(value) && Predicate.isFunction(value.summarize) &&
    (value.merge === undefined || Predicate.isFunction(value.merge)) &&
    (value.selectEvidence === undefined || Predicate.isFunction(value.selectEvidence)) &&
    (value.answer === undefined || Predicate.isFunction(value.answer)) &&
    (value.verifyAnswer === undefined || Predicate.isFunction(value.verifyAnswer))
}

async function selectProvider(): Promise<SummaryProvider> {
  const transport = process.env.CHAT_MODEL_TRANSPORT ?? "codex"
  if (transport !== "codex" && transport !== "responses") throw new Error("CHAT_MODEL_TRANSPORT must be codex or responses.")
  const modulePath = process.env.CHAT_PROVIDER_MODULE
  if (transport === "responses") {
    if (modulePath) throw new Error("CHAT_PROVIDER_MODULE cannot be combined with CHAT_MODEL_TRANSPORT=responses.")
    return makeResponsesProvider({ apiKey: process.env.OPENAI_API_KEY ?? "", model: process.env.CODEX_MODEL })
  }
  if (!modulePath) return makeCodexProvider({ model: process.env.CODEX_MODEL })
  const provider: unknown = (await import(pathToFileURL(resolve(modulePath)).href)).default
  if (!isProvider(provider)) {
    throw new Error("CHAT_PROVIDER_MODULE must export a default SummaryProvider: summarize is required; merge, selectEvidence, answer and verifyAnswer must be methods if provided.")
  }
  return provider
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length === 1 && args[0] === "--session-info") {
    if (process.env.CHAT_DRIVER_MODULE) throw new Error("--session-info is for the built-in WhatsApp driver; custom drivers manage their own credentials.")
    const { inspectWhatsAppProfile } = await import("./whatsapp/profile.js")
    console.log(JSON.stringify(await inspectWhatsAppProfile(process.env.CHAT_SUMMARIZER_STATE_DIR), null, 2))
    return
  }
  if (args.length === 1 && ["--help", "-h", "help"].includes(args[0])) { console.log(help); return }
  const arg = args[0] ?? "start"
  if (args.length > 1 || !["start", "setup", "--setup", "--list-chats"].includes(arg)) throw new Error("Unknown arguments. See --help.")
  const mode = arg === "start" ? "start" : arg === "--list-chats" ? "list" : "setup"
  const driver = await selectDriver(mode)
  if (mode === "list" && !driver.listChats) throw new Error("This driver does not provide chat discovery.")
  const stop = new AbortController()
  const onSignal = () => stop.abort()
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
  try {
    if (mode === "list" && driver.listChats) {
      const chats = await Effect.runPromise(driver.listChats, { signal: stop.signal })
      console.log(JSON.stringify(chats, null, 2))
    } else if (mode === "setup") {
      if (!driver.setup) { console.log("This driver does not require interactive setup."); return }
      await Effect.runPromise(driver.setup, { signal: stop.signal })
      if (!stop.signal.aborted) console.log("Driver setup complete. Configure the authorized chats, then run npm start.")
    } else {
      const modeFlag = process.env.CHAT_LISTEN_ONLY ?? "0"
      if (modeFlag !== "0" && modeFlag !== "1") throw new Error("CHAT_LISTEN_ONLY must be 0 or 1.")
      if (modeFlag === "1") {
        if (!driver.listenOnly) throw new Error("This driver does not implement listen-only mode. Nothing started.")
        await Effect.runPromise(driver.listenOnly(() => console.log("Connected in listen-only mode. No chat archive, model calls, or group posts.")), { signal: stop.signal })
      } else {
        const timeLimit = process.env.CHAT_MAX_TIME_MESSAGES
        const maxMonthMessages = timeLimit === undefined ? undefined : Number(timeLimit)
        if (timeLimit !== undefined && (!/^\d+$/.test(timeLimit) || !Number.isSafeInteger(maxMonthMessages) || !maxMonthMessages || maxMonthMessages >= Number.MAX_SAFE_INTEGER)) {
          throw new Error("CHAT_MAX_TIME_MESSAGES must be a positive decimal integer below Number.MAX_SAFE_INTEGER.")
        }
        await Effect.runPromise(runBot(driver, await selectProvider(), { defaultLanguage: process.env.CHAT_DEFAULT_LANGUAGE, maxMonthMessages }), { signal: stop.signal })
      }
    }
  } catch (error) { if (!stop.signal.aborted) throw error } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unable to start chat summarizer")
    process.exitCode = 1
  }
  // The command and its finalizers (including credential writes) are done. SDK timers
  // must not hold the terminal open. Flush piped output before exiting this executable.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(done => stream.write("", () => done()))))
  process.exit(process.exitCode ?? 0)
}
