import { Effect, Predicate } from "effect"
import { join, resolve } from "node:path"
import { homedir } from "node:os"
import { pathToFileURL } from "node:url"
import { makeCodexProvider } from "./adapters/llms/codex.js"
import { MAX_MESSAGES, runBot, type ChatDriver, type SummaryProvider } from "./core/bot.js"
import { readPersona } from "./core/persona.js"
import { MAX_RATE_LIMIT, type RateLimitOptions } from "./core/rate-limit.js"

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
AI_BOT_NAME is required for active operation. Address the public @handle in an allowed group, e.g. @Gokai catch me up on the last week.
Fresh chat does not read history. Notes are shared within the current account/group/thread; only their author can remove them.
The notes database is under CHAT_SUMMARIZER_STATE_DIR/memory/ (default ~/.chat-summarizer/memory/).
Model-capable turns and provider calls are rate-limited per sender and across this listener. Configure CHAT_RATE_USER_REQUESTS, CHAT_RATE_USER_CALLS and CHAT_RATE_TOTAL_CALLS (defaults: 10, 40, 120 per rolling ten minutes).
MOOD optionally sets the writing voice: diplomatic, friendly, playful, quirky, cynical, direct.
CHAT_DEFAULT_LANGUAGE selects the fallback (e.g. tr). Chat-grounded replies use the majority language; standalone answers use the question’s language.
The only built-in model backend is Codex CLI (gpt-6-luna, medium reasoning by default; CODEX_MODEL and CODEX_BIN override it). Its reply-only profile requires codex-cli 0.169.0 and a bundled model that supports medium reasoning; unsupported profiles fail before sending chat data. CHAT_MODEL_TRANSPORT is retained only to reject stale non-codex settings; custom model plugins are selected independently with CHAT_PROVIDER_MODULE.
Address the handle alone for help, ask in ordinary language, or reply to a delivered answer to continue that branch.
A chat summary needs a count, rolling duration or inclusive UTC dates. If asked which messages, use Reply on that prompt or send a new scoped @handle request.
Counts 1-${MAX_MESSAGES}; UTC units: seconds, minutes, hours, days, weeks, months, years (compact or spaced). Time ranges search up to ${MAX_MESSAGES} eligible messages by default (CHAT_MAX_TIME_MESSAGES may lower this cap).`

function isDriver(value: unknown): value is ChatDriver {
  return Predicate.isObject(value) && Predicate.isFunction(value.run) && Predicate.isFunction(value.history) &&
    Predicate.isFunction(value.reply) && (value.setup === undefined || Effect.isEffect(value.setup)) &&
    (value.listChats === undefined || Effect.isEffect(value.listChats)) &&
    (value.listenOnly === undefined || Predicate.isFunction(value.listenOnly)) &&
    (value.formatSummary === undefined || Predicate.isFunction(value.formatSummary)) &&
    (value.memoryIdentity === undefined || Predicate.isFunction(value.memoryIdentity))
}

async function selectDriver(mode: "setup" | "start" | "list", botName?: string): Promise<ChatDriver> {
  const modulePath = process.env.CHAT_DRIVER_MODULE
  if (modulePath) {
    const driver: unknown = (await import(pathToFileURL(resolve(modulePath)).href)).default
    if (!isDriver(driver)) throw new Error("CHAT_DRIVER_MODULE must default-export a ChatDriver with run, history and reply methods.")
    return driver
  }
  if (mode === "start" && process.env.WHATSAPP_ALLOW_ALL === "1") {
    throw new Error("WHATSAPP_ALLOW_ALL is no longer supported. Configure exact group IDs in WHATSAPP_ALLOWED_CHATS.")
  }
  const allowedChats = (process.env.WHATSAPP_ALLOWED_CHATS ?? "").split(",").map(x => x.trim()).filter(Boolean)
  if (mode !== "start" && !process.stdout.isTTY) throw new Error("Run setup or chat discovery in a private interactive terminal, not a redirected log.")
  const { makeWhatsAppDriver } = await import("./adapters/msgplatforms/whatsapp/index.js")
  return makeWhatsAppDriver({ botName, allowedChats, stateDir: process.env.CHAT_SUMMARIZER_STATE_DIR,
    pairingPhone: process.env.WHATSAPP_PAIRING_PHONE })
}

function isProvider(value: unknown): value is SummaryProvider {
  return Predicate.isObject(value) && Predicate.isFunction(value.summarize) &&
    (value.merge === undefined || Predicate.isFunction(value.merge)) &&
    (value.selectEvidence === undefined || Predicate.isFunction(value.selectEvidence)) &&
    (value.answer === undefined || Predicate.isFunction(value.answer)) &&
    (value.answerExamples === undefined || Predicate.isFunction(value.answerExamples)) &&
    (value.verifyAnswer === undefined || Predicate.isFunction(value.verifyAnswer)) &&
    (value.reviewAnswer === undefined || Predicate.isFunction(value.reviewAnswer)) &&
    (value.planFollowUp === undefined || Predicate.isFunction(value.planFollowUp)) &&
    (value.verifyFollowUp === undefined || Predicate.isFunction(value.verifyFollowUp)) &&
    (value.answerGeneral === undefined || Predicate.isFunction(value.answerGeneral)) &&
    (value.describeTopics === undefined || Predicate.isFunction(value.describeTopics)) &&
    (value.planIntent === undefined || Predicate.isFunction(value.planIntent)) &&
    (value.pickMemories === undefined || Predicate.isFunction(value.pickMemories)) &&
    (value.windowReasoner === undefined || (Predicate.isObject(value.windowReasoner) &&
      Predicate.isFunction(value.windowReasoner.plan) && Predicate.isFunction(value.windowReasoner.write) && Predicate.isFunction(value.windowReasoner.check)))
}

function rateLimitOptions(): RateLimitOptions {
  const options: { userRequests?: number; userCalls?: number; totalCalls?: number } = {}
  const keys = { userRequests: "CHAT_RATE_USER_REQUESTS", userCalls: "CHAT_RATE_USER_CALLS", totalCalls: "CHAT_RATE_TOTAL_CALLS" } as const
  for (const key of ["userRequests", "userCalls", "totalCalls"] as const) {
    const raw = process.env[keys[key]]
    if (raw === undefined) continue
    if (!/^[1-9]\d*$/u.test(raw) || Number(raw) > MAX_RATE_LIMIT) throw new Error(`${keys[key]} must be a positive decimal integer no greater than ${MAX_RATE_LIMIT}.`)
    options[key] = Number(raw)
  }
  return options
}

function validateModelTransport(): void {
  const transport = process.env.CHAT_MODEL_TRANSPORT
  if (transport !== undefined && transport !== "codex") throw new Error("CHAT_MODEL_TRANSPORT supports only codex; remove the stale transport setting or implement a local CHAT_PROVIDER_MODULE.")
}

async function selectProvider(): Promise<SummaryProvider> {
  const modulePath = process.env.CHAT_PROVIDER_MODULE
  if (!modulePath) return makeCodexProvider({ model: process.env.CODEX_MODEL })
  const provider: unknown = (await import(pathToFileURL(resolve(modulePath)).href)).default
  if (!isProvider(provider)) {
    throw new Error("CHAT_PROVIDER_MODULE must export a default SummaryProvider: summarize and planIntent are required for an active assistant; pickMemories, merge, selectEvidence, answer, answerExamples, verifyAnswer, reviewAnswer, answerGeneral, describeTopics, planFollowUp and verifyFollowUp must be methods if provided. Optional windowReasoner requires plan, write and check methods.")
  }
  return provider
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length === 1 && args[0] === "--session-info") {
    if (process.env.CHAT_DRIVER_MODULE) throw new Error("--session-info is for the built-in WhatsApp driver; custom drivers manage their own credentials.")
    const { inspectWhatsAppProfile } = await import("./adapters/msgplatforms/whatsapp/profile.js")
    console.log(JSON.stringify(await inspectWhatsAppProfile(process.env.CHAT_SUMMARIZER_STATE_DIR), null, 2))
    return
  }
  if (args.length === 1 && ["--help", "-h", "help"].includes(args[0])) { console.log(help); return }
  const arg = args[0] ?? "start"
  if (args.length > 1 || !["start", "setup", "--setup", "--list-chats"].includes(arg)) throw new Error("Unknown arguments. See --help.")
  const mode = arg === "start" ? "start" : arg === "--list-chats" ? "list" : "setup"
  const active = mode === "start" && process.env.CHAT_LISTEN_ONLY !== "1"
  if (active) validateModelTransport()
  const persona = active ? readPersona({ botName: process.env.AI_BOT_NAME, mood: process.env.MOOD }) : {}
  if (active && !persona.botName) throw new Error("Active routing requires a public bot name (AI_BOT_NAME).")
  const driver = await selectDriver(mode, persona.botName)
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
        if (timeLimit !== undefined && (!/^\d+$/.test(timeLimit) || !Number.isSafeInteger(maxMonthMessages) || !maxMonthMessages || maxMonthMessages > MAX_MESSAGES)) {
          throw new Error(`CHAT_MAX_TIME_MESSAGES must be a positive decimal integer no greater than ${MAX_MESSAGES}.`)
        }
        const rateLimit = rateLimitOptions()
        const provider = await selectProvider()
        if (!provider.planIntent) throw new Error("Active routing requires a provider with planIntent.")
        const memory = driver.memoryIdentity
          ? (await import("./adapters/storage/sqlite-memory.js")).makeSqliteMemory(join(resolve(process.env.CHAT_SUMMARIZER_STATE_DIR ?? join(homedir(), ".chat-summarizer")), "memory"))
          : undefined
        await Effect.runPromise(runBot(driver, provider, { ...persona, rateLimit, ...(memory ? { memory } : {}), defaultLanguage: process.env.CHAT_DEFAULT_LANGUAGE, maxMonthMessages }), { signal: stop.signal })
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
