import { join } from "node:path"
import { Effect } from "effect"
import type { BotOptions, ChatDriver, ChatMessage, ChatSelection, SummaryProvider } from "../core/bot.js"
import { runBot } from "../core/bot.js"
import { isDriver, type DriverEntry } from "./drivers.js"
import type { ListenerChoice, Preferences } from "./preferences.js"

interface RunningDriver {
  readonly entry: DriverEntry
  readonly driver: ChatDriver
  readonly direct?: readonly string[]
}

/** Native drivers enforce this at ingestion. Check their emitted scope too, without changing receipt object identity. */
function scopedDriver(driver: ChatDriver, selection: ChatSelection): ChatDriver {
  const chats = new Map(selection.chats.map(c => [c.id, c.kind]))
  const allows = (m: ChatMessage) => (m.isDirect === false && chats.get(m.chatId) === "group") ||
    (m.isDirect === true && m.threadId === m.chatId && chats.get(m.chatId) === "direct")
  const deny = () => Effect.fail(new Error("The driver returned data outside the selected conversation."))
  return {
    providesReplyIds: driver.providesReplyIds,
    run: (emit, tracked, addressed) => driver.run(m => { if (allows(m)) emit(m) }, tracked, addressed),
    history: (request, q) => !allows(request) ? deny() : driver.history(request, q).pipe(Effect.flatMap(page =>
      page.messages.every(m => m.chatId === request.chatId && m.threadId === request.threadId && m.isDirect === request.isDirect) ? Effect.succeed(page) : deny())),
    reply: (r, text, onId) => allows(r) ? driver.reply(r, text, onId) : deny(),
    ...(driver.listenOnly ? { listenOnly: driver.listenOnly.bind(driver) } : {}),
    ...(driver.formatSummary ? { formatSummary: driver.formatSummary.bind(driver) } : {}),
    ...(driver.memoryIdentity ? { memoryIdentity: (r: ChatMessage) => allows(r) ? driver.memoryIdentity!(r) : undefined } : {})
  }
}

export async function prepareListeners(catalog: { defaultKey: string; get(key: string): DriverEntry }, prefs?: Preferences): Promise<RunningDriver[]> {
  const choices: readonly { entry: DriverEntry; selected?: ListenerChoice }[] = prefs
    ? prefs.listeners.filter(l => l.chats.length).map(selected => ({ entry: catalog.get(selected.driver), selected }))
    : [{ entry: catalog.get(catalog.defaultKey) }]
  const listeners: RunningDriver[] = [], seen = new Set<ChatDriver>()
  for (const { entry, selected } of choices) {
    if (selected && selected.binding !== entry.binding) throw new Error("A registered messaging module changed. Run --list-chats to authorize it again.")
    const base = await entry.load()
    if (seen.has(base)) throw new Error("Two entries resolve to the same messaging driver. Nothing started.")
    seen.add(base)
    if (!selected) { listeners.push({ entry, driver: base }); continue }
    if (!base.withSelection) throw new Error("A selected driver cannot enforce the saved chat permissions. Nothing started.")
    const bound = base.withSelection({ account: selected.account, chats: selected.chats })
    if (!isDriver(bound)) throw new Error("The plugin did not return a selection-bound ChatDriver.")
    if (base !== bound && seen.has(bound)) throw new Error("Two entries resolve to the same listener. Nothing started.")
    seen.add(bound)
    listeners.push({ entry, driver: scopedDriver(bound, selected), direct: selected.chats.filter(c => c.kind === "direct").map(c => c.id) })
  }
  return listeners
}

export function passiveListeners(listeners: readonly RunningDriver[], connected: (entry: DriverEntry) => void) {
  if (listeners.some(l => !l.driver.listenOnly)) throw new Error("This driver does not implement listen-only mode. Nothing started.")
  return Effect.forEach(listeners, ({ entry, driver }) => driver.listenOnly!(() => connected(entry)), { concurrency: "unbounded", discard: true })
}

export async function activeListeners(listeners: readonly RunningDriver[], provider: SummaryProvider, options: BotOptions, memoryDir: string) {
  const makeMemory = listeners.some(l => l.driver.memoryIdentity) ? (await import("../adapters/storage/sqlite-memory.js")).makeSqliteMemory : undefined
  return Effect.forEach(listeners, ({ entry, driver, direct }) => {
    // Stock accounts keep their existing notes. Newly configured plugins can't collide by returning the same native namespace.
    const path = direct !== undefined && entry.binding ? join(memoryDir, "plugins", entry.binding) : memoryDir
    const memory = driver.memoryIdentity ? makeMemory?.(path) : undefined
    return runBot(driver, provider, { ...options, memory, allowedDirectChats: direct })
  }, { concurrency: "unbounded", discard: true })
}
