import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect, Predicate, Schema } from "effect"
import type { ChatDriver, ChatInventory } from "../core/bot.js"
import { pluginAlias } from "./preferences.js"

export interface DriverEntry {
  readonly key: string
  readonly label: string
  readonly binding?: string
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
    (value.memoryIdentity === undefined || Predicate.isFunction(value.memoryIdentity))
}
const PluginMap = Schema.Record(Schema.String, Schema.String)
const pathKey = (file: string) => {
  const local = resolve(file)
  try { return realpathSync(local) } catch { return local } // a disabled optional module need not be installed
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex")

/** Only trusted launch configuration supplies code paths. The private selections contain keys, never imports. */
export function driverCatalog(env: NodeJS.ProcessEnv, botName?: string) {
  const entries = new Map<string, DriverEntry>(), paths = new Map<string, string>()
  function add(key: string, label: string, factory: () => Promise<ChatDriver>, binding?: string) {
    let loaded: Promise<ChatDriver> | undefined
    entries.set(key, { key, label, binding, load: () => loaded ??= factory() })
  }
  add("whatsapp", "WhatsApp", async () => {
    const { makeWhatsAppDriver } = await import("../adapters/msgplatforms/whatsapp/index.js")
    return makeWhatsAppDriver({ botName, allowedChats: (env.WHATSAPP_ALLOWED_CHATS ?? "").split(",").map(s => s.trim()).filter(Boolean),
      stateDir: env.CHAT_SUMMARIZER_STATE_DIR, pairingPhone: env.WHATSAPP_PAIRING_PHONE })
  })
  add("telegram", "Telegram", async () => {
    const { makeTelegramDriver } = await import("../adapters/msgplatforms/telegram/index.js")
    return makeTelegramDriver(env)
  })
  for (const key of entries.keys()) for (const [dir, ext] of [["dist", "js"], ["src", "ts"]]) {
    paths.set(pathKey(fileURLToPath(new URL(`../../${dir}/adapters/msgplatforms/${key}/index.${ext}`, import.meta.url))), key)
  }
  function register(alias: string, file: string) {
    if (!pluginAlias(alias) || !file.trim() || file.includes("\0")) throw new Error("Invalid local messaging plugin registration.")
    const path = pathKey(file), key = "plugin:" + alias
    if (paths.has(path) || entries.has(key)) throw new Error("Duplicate messaging driver registration; use one name per module.")
    paths.set(path, key)
    add(key, key, async () => {
      let value: unknown
      try { value = (await import(pathToFileURL(path).href)).default }
      catch { throw new Error("Could not load a selected local messaging plugin. Check its registration and dependencies.") }
      if (!isDriver(value)) throw new Error("A messaging module must default-export a ChatDriver with run, history and reply methods.")
      return value
    }, digest(path))
    return key
  }
  if (env.CHAT_DRIVER_PLUGINS !== undefined) {
    let plugins: Record<string, string>
    try {
      plugins = Schema.decodeUnknownSync(PluginMap)(JSON.parse(env.CHAT_DRIVER_PLUGINS))
      if (Object.keys(plugins).length > 60) throw new Error()
    } catch { throw new Error("CHAT_DRIVER_PLUGINS must be a JSON object of aliases to trusted local module paths.") }
    for (const [key, file] of Object.entries(plugins)) register(key, file)
  }
  const legacy = env.CHAT_DRIVER_MODULE
  const defaultKey = legacy ? paths.get(pathKey(legacy)) ?? register("local-" + digest(pathKey(legacy)).slice(0, 16), legacy) : "whatsapp"
  function get(key: string) {
    const entry = entries.get(key)
    if (!entry) throw new Error("A selected driver is not registered. Restore its registration or run --list-chats. Nothing started.")
    return entry
  }
  return { entries: [...entries.values()], get, defaultKey }
}

export async function discover(entry: DriverEntry, signal: AbortSignal): Promise<ChatInventory> {
  const driver = await entry.load()
  if (!driver.withSelection || !(driver.discoverChats || driver.listChats))
    throw new Error("This driver cannot discover and enforce explicit selections. Use a selection-capable plugin or cancel.")
  if (driver.discoverChats) return Effect.runPromise(driver.discoverChats, { signal })
  const groups = await Effect.runPromise(driver.listChats!, { signal })
  return { chats: groups.map(c => ({ kind: "group", id: c.id, name: c.name })) }
}
