import { Effect } from "effect"
import { join } from "node:path"
import { requirePrivateTerminal, inPrivateTerminal } from "./operator/checkbox.js"
import { configureListeners } from "./operator/configure.js"
import { driverCatalog, discover } from "./operator/drivers.js"
import { activeListeners, passiveListeners, prepareListeners } from "./operator/listeners.js"
import { readPreferences, savePreferences, stateRoot } from "./operator/preferences.js"
import { pathToFileURL } from "node:url"
import { loadProvider } from "./operator/providers.js"
import { MAX_MESSAGES } from "./core/bot.js"
import { readPersona } from "./core/interaction/persona.js"
import { MAX_RATE_LIMIT, type RateLimitOptions } from "./core/runtime/rate-limit.js"
import { builtAt, commit } from "./operator/build-info.js"
import { builtinDrivers, builtinProviders } from "./operator/builtins.js"

const help = `ChatLasso — messaging assistant for selected conversations
  npm start -- --session-info <driver>  show registered metadata-only profile information (offline)
  npm start -- --setup <driver>         link an account in a private terminal
  npm start -- --list-chats              select individual conversations and save privately
  npm start                              run all selected listeners (.env is loaded by npm start)
  CHAT_LISTEN_ONLY=1 npm start           connect without archiving, summarizing, or posting messages
  CHAT_WEATHER=0 npm start                disable the free non-commercial weather service
  npm run demo                           exercise a sample feed without credentials

Built-in drivers: ${builtinDrivers.map(entry => entry.key).join(", ")}; trusted local plugins use CHAT_DRIVER_PLUGINS='{"alias":"./driver.mjs"}'.
Only the private selection starts listeners. Choose individual conversations or type ALL where the selected account supports it. AI_BOT_NAME sets the public handle and is required for active operation.
State: ~/.chat-summarizer/<adapter-namespace>-account-default/; override the parent with CHAT_SUMMARIZER_STATE_DIR. Notes are private and scoped to account/conversation/thread; only their author can remove them.
Active listeners require explicit CHAT_MODEL_TRANSPORT (${builtinProviders.map(entry => entry.key).join(" or ")}) and CHAT_MODEL, or a trusted CHAT_PROVIDER_MODULE, but not both. Optional CHAT_MODEL_EFFORT is validated by the selected provider adapter; unsupported values fail without downgrade. Custom modules own effort configuration and reject this setting. Provider adapters may require their own credentials. Listen-only, setup, help, session-info and no-selection paths do not initialize a model provider or weather service. Active routing enables Open-Meteo weather by default; CHAT_WEATHER=0 disables it.
Provider data handling and usage policies apply when active routing sends selected chat data to the chosen provider. Use the handle for help or ask in ordinary language; summaries need a count, duration or inclusive UTC dates. For example, with AI_BOT_NAME=Gokai, use @Gokai catch me up on the last week. Counts 1-${MAX_MESSAGES}; UTC units include seconds, minutes, hours, days, weeks, months and years. Time ranges search up to ${MAX_MESSAGES} eligible messages by default; CHAT_MAX_TIME_MESSAGES may lower this cap.`

function rateLimitOptions(): RateLimitOptions {
  const raw = process.env.CHAT_RATE_USER_REQUESTS
  if (raw === undefined) return {}
  if (!/^[1-9]\d*$/u.test(raw) || Number(raw) > MAX_RATE_LIMIT) throw new Error(`CHAT_RATE_USER_REQUESTS must be a positive decimal integer no greater than ${MAX_RATE_LIMIT}.`)
  return { userRequests: Number(raw) }
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args[0] === "--session-info") {
    if (args.length !== 2 || !args[1]) throw new Error("Choose an explicit registered driver: --session-info <driver>.")
    const entry = driverCatalog(process.env).get(args[1])
    if (!entry.inspect) throw new Error(`Driver '${entry.key}' does not support offline profile inspection.`)
    console.log(JSON.stringify(await entry.inspect(process.env.CHAT_SUMMARIZER_STATE_DIR), null, 2))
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
      if (!args[1]) throw new Error("Choose a registered account: --setup <driver>.")
      const entry = driverCatalog(env).get(args[1])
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
      })), prefs, t, stop.signal))
      stop.signal.throwIfAborted()
      // Bind (without running) the chosen drivers before replacing the old permissions.
      await prepareListeners(catalog, next)
      stop.signal.throwIfAborted()
      await savePreferences(stateDir, next, prefs)
      console.log("Listener selections saved privately. Restart the listener to apply changes.")
      return
    }
    if (!prefs || !prefs.listeners.some(l => l.chats.length)) {
      console.log("No conversations selected. Nothing started. Use --list-chats to change this."); return
    }
    const flag = env.CHAT_LISTEN_ONLY ?? "0"
    if (flag !== "0" && flag !== "1") throw new Error("CHAT_LISTEN_ONLY must be 0 or 1.")
    const active = flag === "0"
    const persona = active ? readPersona({ botName: env.AI_BOT_NAME, mood: env.MOOD }) : {}
    if (active && !persona.botName) throw new Error("Active routing requires a public bot name (AI_BOT_NAME).")
    const timeLimit = env.CHAT_MAX_TIME_MESSAGES
    const maxMonthMessages = timeLimit === undefined ? undefined : Number(timeLimit)
    if (active && timeLimit !== undefined && (!/^\d+$/.test(timeLimit) || !Number.isSafeInteger(maxMonthMessages) || !maxMonthMessages || maxMonthMessages > MAX_MESSAGES))
      throw new Error(`CHAT_MAX_TIME_MESSAGES must be a positive decimal integer no greater than ${MAX_MESSAGES}.`)
    const traceFlag = env.CHAT_TRACE_ROUTING ?? "0"
    if (active && traceFlag !== "0" && traceFlag !== "1") throw new Error("CHAT_TRACE_ROUTING must be 0 or 1.")
    const routingTrace = active && traceFlag === "1" ? (await import("./operator/routing-trace.js")).makeRoutingTrace() : undefined
    const provider = active ? await loadProvider(env) : undefined
    const catalog = driverCatalog(env, persona.botName, undefined, routingTrace)
    const listeners = await prepareListeners(catalog, prefs, routingTrace)
    if (!active) {
      await Effect.runPromise(passiveListeners(listeners, e => console.log(`${e.label}: Connected in listen-only mode. No chat archive, model calls, or group posts.`)), { signal: stop.signal })
      return
    }
    const rateLimit = rateLimitOptions()
    if (!provider) throw new Error("Active routing requires a model provider.")
    const weatherFlag = env.CHAT_WEATHER ?? "1"
    if (weatherFlag !== "0" && weatherFlag !== "1") throw new Error("CHAT_WEATHER must be 0 or 1.")
    const weather = weatherFlag === "1" ? (await import("./adapters/weather/open-meteo.js")).makeOpenMeteoWeather() : undefined
    const calculatorFlag = env.CHAT_CALCULATOR ?? "1"
    if (calculatorFlag !== "0" && calculatorFlag !== "1") throw new Error("CHAT_CALCULATOR must be 0 or 1.")
    const calculator = calculatorFlag === "1" ? (await import("./adapters/calculator/numbat.js")).makeNumbatCalculator() : undefined
    console.error(`[chatlasso] Version: ${commit}`)
    console.error(`[chatlasso] Built: ${builtAt}`)
    const activeRun = activeListeners(listeners, provider, { ...persona, rateLimit, defaultLanguage: env.CHAT_DEFAULT_LANGUAGE, maxMonthMessages, weather, calculator, routingTrace },
      join(stateRoot(stateDir), "memory"))
    const run = activeRun.pipe(Effect.provide((await import("./operator/sqlite-note-store-layer.js")).liveNoteStores))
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
