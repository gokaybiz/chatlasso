import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect, Predicate, Schema } from "effect"
import type { ChatDriver, ChatInventory } from "../core/bot.js"
import { driverKey, pluginAlias } from "./preferences.js"
import { builtinDrivers, type DriverRegistration } from "./builtins.js"
import { emitRoutingTrace, type RoutingTrace } from "../core/ports/routing-trace.js"
import { validateRegistrations } from "./registration-validation.js"

export interface DriverEntry {
  readonly key: string
  readonly label: string
  readonly binding?: string
  readonly requiresAccount?: boolean
  readonly inspect?: (stateDir?: string) => Promise<unknown>
  load(): Promise<ChatDriver>
}
export function isDriver(value: unknown): value is ChatDriver {
  return Predicate.isObject(value) && Predicate.isFunction(value.run) && Predicate.isFunction(value.history) &&
    Predicate.isFunction(value.reply) && (value.setup === undefined || Effect.isEffect(value.setup)) &&
    (value.listChats === undefined || Effect.isEffect(value.listChats)) &&
    (value.discoverChats === undefined || Effect.isEffect(value.discoverChats)) &&
    (value.withSelection === undefined || Predicate.isFunction(value.withSelection)) &&
    (value.listenOnly === undefined || Predicate.isFunction(value.listenOnly)) &&
    (value.formatSummary === undefined || Predicate.isFunction(value.formatSummary)) &&
    (value.memoryIdentity === undefined || Predicate.isFunction(value.memoryIdentity)) &&
    (value.recordDirectOriginal === undefined || Predicate.isFunction(value.recordDirectOriginal))
}
const PluginMap = Schema.Record(Schema.String, Schema.String)
const pathKey = (file: string) => {
  const local = resolve(file)
  try { return realpathSync(local) } catch { return local } // a disabled optional module need not be installed
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex")

/** Only trusted launch configuration supplies code paths. The private selections contain keys, never imports. */
export function driverCatalog(
  env: NodeJS.ProcessEnv,
  botName?: string,
  registrations: readonly DriverRegistration[] = builtinDrivers,
  routingTrace?: RoutingTrace
) {
  validateRegistrations(registrations, registration => registration.load, "driver")
  const entries = new Map<string, DriverEntry>(), paths = new Set<string>()
  function add(key: string, label: string, factory: () => Promise<ChatDriver>, options: { binding?: string; requiresAccount?: boolean; inspect?: DriverEntry["inspect"] } = {}) {
    if (!driverKey(key)) throw new Error("Invalid messaging driver registration key.")
    let loaded: Promise<ChatDriver> | undefined
    entries.set(key, { key, label, binding: options.binding, requiresAccount: options.requiresAccount === true,
      inspect: options.inspect, load: () => loaded ??= factory() })
  }
  for (const registration of registrations) {
    if (entries.has(registration.key)) throw new Error("Duplicate messaging driver registration.")
    for (const modulePath of registration.modulePaths ?? []) {
      paths.add(pathKey(fileURLToPath(new URL(modulePath, import.meta.url))))
      const built = modulePath.replace(/\.js$/u, ".ts")
      paths.add(pathKey(fileURLToPath(new URL(built, import.meta.url))))
    }
    add(registration.key, registration.label, () => registration.load(env, botName,
      routingTrace && (event => emitRoutingTrace(routingTrace, { ...event, driverKey: registration.key }))), {
      requiresAccount: registration.requiresAccount, inspect: registration.inspect
    })
  }
  function register(alias: string, file: string) {
    if (!pluginAlias(alias) || !file.trim() || file.includes("\0")) throw new Error("Invalid local messaging plugin registration.")
    const path = pathKey(file), key = "plugin:" + alias
    if (paths.has(path) || entries.has(key)) throw new Error("Duplicate messaging driver registration; use one name per module.")
    paths.add(path)
    add(key, key, async () => {
      let value: unknown
      try { value = (await import(pathToFileURL(path).href)).default }
      catch { throw new Error("Could not load a selected local messaging plugin. Check its registration and dependencies.") }
      if (!isDriver(value)) throw new Error("A messaging module must default-export a ChatDriver with run, history and reply methods.")
      return value
    }, { binding: digest(path) })
  }
  if (env.CHAT_DRIVER_PLUGINS !== undefined) {
    let plugins: Record<string, string>
    try {
      plugins = Schema.decodeUnknownSync(PluginMap)(JSON.parse(env.CHAT_DRIVER_PLUGINS))
      if (Object.keys(plugins).length > 60) throw new Error()
    } catch { throw new Error("CHAT_DRIVER_PLUGINS must be a JSON object of aliases to trusted local module paths.") }
    for (const [key, file] of Object.entries(plugins)) register(key, file)
  }
  function get(key: string) {
    const entry = entries.get(key)
    if (!entry) throw new Error("A selected driver is not registered. Restore its registration or run --list-chats. Nothing started.")
    return entry
  }
  return { entries: [...entries.values()], get }
}

export async function discover(entry: DriverEntry, signal: AbortSignal): Promise<ChatInventory> {
  const driver = await entry.load()
  if (!driver.withSelection || !(driver.discoverChats || driver.listChats))
    throw new Error("This driver cannot discover and enforce explicit selections. Use a selection-capable plugin or cancel.")
  if (driver.discoverChats) return Effect.runPromise(driver.discoverChats, { signal })
  const groups = await Effect.runPromise(driver.listChats!, { signal })
  return { chats: groups.map(c => ({ kind: "group", id: c.id, name: c.name })) }
}
