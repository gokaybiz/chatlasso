import { Effect, Predicate } from "effect"
import { join, resolve } from "node:path"
import { requirePrivateTerminal, inPrivateTerminal } from "./operator/checkbox.js"
import { configureListeners } from "./operator/configure.js"
import { driverCatalog, discover } from "./operator/drivers.js"
import { activeListeners, passiveListeners, prepareListeners } from "./operator/listeners.js"
import { readPreferences, savePreferences, stateRoot } from "./operator/preferences.js"
import { pathToFileURL } from "node:url"
import { makeCodexProvider } from "./adapters/llms/codex.js"
import { MAX_MESSAGES, type SummaryProvider } from "./core/bot.js"
import { readPersona } from "./core/interaction/persona.js"
import { MAX_RATE_LIMIT, type RateLimitOptions } from "./core/runtime/rate-limit.js"

const help = `ChatLasso — default driver: WhatsApp (Baileys)
  npm start -- --session-info  show the WhatsApp session path and credential-file presence (offline)
  npm start -- --setup [whatsapp|telegram|plugin:alias]  link one account in a private terminal
  npm start -- --list-chats  check drivers and individual groups/DMs; Enter saves your choices privately
  npm start               run all selected listeners together (.env is loaded by npm start)
  CHAT_LISTEN_ONLY=1 npm start  connect without archiving, summarizing, or posting messages
  npm run demo            exercise a sample feed without credentials

Register optional local drivers with CHAT_DRIVER_PLUGINS='{"alias":"./driver.mjs"}'. CHAT_PROVIDER_MODULE is independent.
With no saved choices, CHAT_DRIVER_MODULE selects one legacy driver (default WhatsApp); its legacy group allowlist applies. Once saved, private choices replace those defaults, including an empty selection.
Group access never selects a participant's DM. Selected DMs still require the public @handle or a supported native reply.
Use WHATSAPP_PAIRING_PHONE during setup for phone-code linking instead of QR (international digits only).
State: ~/.chat-summarizer/{whatsapp,telegram}-account-default/; override the parent with CHAT_SUMMARIZER_STATE_DIR. Stop older listeners before upgrading; an existing WhatsApp account-default/ moves intact on first use.
AI_BOT_NAME sets the public handle and is required for active operation. For example, with AI_BOT_NAME=Gokai, use @Gokai catch me up on the last week.
Fresh chat does not read history. Notes are shared within the current account/group/thread; only their author can remove them.
The notes database is under CHAT_SUMMARIZER_STATE_DIR/memory/ (default ~/.chat-summarizer/memory/).
Each sender can start 20 bot requests per rolling five minutes (CHAT_RATE_USER_REQUESTS). The cooldown expires automatically; an accepted job runs to completion.
MOOD optionally sets the writing voice: diplomatic, friendly, playful, quirky, cynical, direct.
CHAT_DEFAULT_LANGUAGE selects the fallback (e.g. tr). Chat-grounded replies use the majority language; standalone answers use the question’s language.
The only built-in model backend is Codex CLI (gpt-6-luna, medium reasoning by default; CODEX_MODEL and CODEX_BIN override it). Its reply-only profile requires codex-cli 0.169.0 and a bundled model that supports medium reasoning; unsupported profiles fail before sending chat data. CHAT_MODEL_TRANSPORT is retained only to reject stale non-codex settings; custom model plugins are selected independently with CHAT_PROVIDER_MODULE.
Address the handle alone for help, ask in ordinary language, or reply to a delivered answer to continue that branch.
A chat summary needs a count, rolling duration or inclusive UTC dates. If asked which messages, use Reply on that prompt or send a new scoped @handle request.
Counts 1-${MAX_MESSAGES}; UTC units: seconds, minutes, hours, days, weeks, months, years (compact or spaced). Time ranges search up to ${MAX_MESSAGES} eligible messages by default (CHAT_MAX_TIME_MESSAGES may lower this cap).`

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
  const raw = process.env.CHAT_RATE_USER_REQUESTS
  if (raw === undefined) return {}
  if (!/^[1-9]\d*$/u.test(raw) || Number(raw) > MAX_RATE_LIMIT) throw new Error(`CHAT_RATE_USER_REQUESTS must be a positive decimal integer no greater than ${MAX_RATE_LIMIT}.`)
  return { userRequests: Number(raw) }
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
  const setup = arg === "setup" || arg === "--setup"
  if (args.length > (setup ? 2 : 1) || !(setup || arg === "start" || arg === "--list-chats")) throw new Error("Unknown arguments. See --help.")
  const mode = setup ? "setup" : arg === "--list-chats" ? "list" : "start"
  const env = process.env, stateDir = env.CHAT_SUMMARIZER_STATE_DIR
  if (mode === "list") requirePrivateTerminal()
  const stop = new AbortController()
  const onSignal = () => stop.abort()
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
  try {
    if (mode === "setup") {
      const catalog = driverCatalog(env), entry = catalog.get(args[1] ?? catalog.defaultKey)
      if (!entry.binding) requirePrivateTerminal()
      const driver = await entry.load()
      if (!driver.setup) { console.log("This driver does not require interactive setup."); return }
      await Effect.runPromise(driver.setup, { signal: stop.signal })
      if (!stop.signal.aborted) console.log("Driver setup complete. Run --list-chats in a private terminal to authorize conversations.")
      return
    }
    const prefs = await readPreferences(stateDir)
    if (mode === "list") {
      const catalog = driverCatalog(env)
      const next = await inPrivateTerminal(stop, t => configureListeners(catalog.entries.map(entry => ({
        ...entry, discover: () => discover(entry, stop.signal)
      })), prefs, t))
      stop.signal.throwIfAborted()
      // Bind (without running) the chosen drivers before replacing the old permissions.
      await prepareListeners(catalog, next)
      stop.signal.throwIfAborted()
      await savePreferences(stateDir, next, prefs)
      console.log("Listener selections saved privately. Restart the listener to apply changes.")
      return
    }
    if (prefs && !prefs.listeners.some(l => l.chats.length)) {
      console.log("No conversations selected. Nothing started. Use --list-chats to change this."); return
    }
    const flag = env.CHAT_LISTEN_ONLY ?? "0"
    if (flag !== "0" && flag !== "1") throw new Error("CHAT_LISTEN_ONLY must be 0 or 1.")
    const active = flag === "0"
    if (active) validateModelTransport()
    const persona = active ? readPersona({ botName: env.AI_BOT_NAME, mood: env.MOOD }) : {}
    if (active && !persona.botName) throw new Error("Active routing requires a public bot name (AI_BOT_NAME).")
    const catalog = driverCatalog(env, persona.botName)
    if (env.WHATSAPP_ALLOW_ALL === "1" && (prefs ? prefs.listeners.some(l => l.driver === "whatsapp" && l.chats.length) : catalog.defaultKey === "whatsapp"))
      throw new Error("WHATSAPP_ALLOW_ALL is no longer supported. Configure exact conversations with --list-chats.")
    const listeners = await prepareListeners(catalog, prefs)
    if (!active) {
      await Effect.runPromise(passiveListeners(listeners, e => console.log(`${e.label}: Connected in listen-only mode. No chat archive, model calls, or group posts.`)), { signal: stop.signal })
      return
    }
    const timeLimit = env.CHAT_MAX_TIME_MESSAGES
    const maxMonthMessages = timeLimit === undefined ? undefined : Number(timeLimit)
    if (timeLimit !== undefined && (!/^\d+$/.test(timeLimit) || !Number.isSafeInteger(maxMonthMessages) || !maxMonthMessages || maxMonthMessages > MAX_MESSAGES))
      throw new Error(`CHAT_MAX_TIME_MESSAGES must be a positive decimal integer no greater than ${MAX_MESSAGES}.`)
    const rateLimit = rateLimitOptions(), provider = await selectProvider()
    if (!provider.planIntent) throw new Error("Active routing requires a provider with planIntent.")
    const run = await activeListeners(listeners, provider, { ...persona, rateLimit, defaultLanguage: env.CHAT_DEFAULT_LANGUAGE, maxMonthMessages },
      join(stateRoot(stateDir), "memory"))
    await Effect.runPromise(run, { signal: stop.signal })
  } catch (error) {
    if (!stop.signal.aborted) throw error
    if (mode === "list") console.log("Selection cancelled. Nothing saved.")
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unable to start ChatLasso")
    process.exitCode = 1
  }
  // The command and its finalizers (including credential writes) are done. SDK timers
  // must not hold the terminal open. Flush piped output before exiting this executable.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(done => stream.write("", () => done()))))
  process.exit(process.exitCode ?? 0)
}
