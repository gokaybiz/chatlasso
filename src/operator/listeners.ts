import { join } from "node:path"
import { Effect } from "effect"
import type { BotOptions, ChatDriver, ChatMessage, ChatSelection, ReplyReceipt, SummaryProvider } from "../core/bot.js"
import { allConversations } from "../core/ports/chat-selection.js"
import { emitRoutingTrace, type RoutingTrace } from "../core/ports/routing-trace.js"
import { runBot } from "../core/bot.js"
import { NoteStores } from "./note-store-service.js"
import { isDriver, type DriverEntry } from "./drivers.js"
import { isExactId, preferences, type Preferences } from "./preferences.js"

interface RunningDriver {
  readonly entry: DriverEntry
  readonly driver: ChatDriver
  readonly direct?: readonly string[]
}

/** Native drivers enforce this at ingestion. Check their emitted scope too, without changing receipt object identity. */
function scopedDriver(driver: ChatDriver, selection: ChatSelection, driverKey: string, routingTrace?: RoutingTrace): ChatDriver {
  const chats = new Map(selection.chats.map(c => [c.id, c.kind]))
  const all = allConversations(selection.chats)
  const issued = new WeakMap<ChatMessage, { scope: string; body: string }>()
  const receipts = new WeakMap<ReplyReceipt, { source: string; author: string | null; sequence: number }>()
  const source = (m: ChatMessage) => JSON.stringify([m.chatId, m.threadId, m.id, m.isDirect, m.timestamp,
    m.sequence ?? null, m.replyToId ?? null, m.fromSelf, m.selfOrigin])
  const scope = (m: ChatMessage) => JSON.stringify([m.chatId, m.threadId, m.isDirect, m.id, m.timestamp, m.sequence ?? null,
    m.speakerKey ?? null, m.replyToId ?? null, m.fromSelf, m.selfOrigin, m.historical, m.revision?.sequence ?? null, m.revision?.editedAt ?? null])
  const admitted = (m: ChatMessage) => {
    const r = issued.get(m)
    return !!r && r.scope === scope(m) && r.body === m.text
  }
  const allows = (m: ChatMessage) => isExactId(m.chatId) && isExactId(m.threadId) && isExactId(m.id) && (
    (m.isDirect === false && (all || chats.get(m.chatId) === "group")) ||
    (m.isDirect === true && m.threadId === m.chatId && (all || chats.get(m.chatId) === "direct")))
  const deny = () => Effect.fail(new Error("The driver returned data outside the selected conversation."))
  return {
    providesReplyIds: driver.providesReplyIds,
    run: (emit, tracked, addressed) => driver.run(m => {
      const permitted = allows(m) && !issued.has(m)
      emitRoutingTrace(routingTrace, { stage: "scope-guard", outcome: permitted ? "admitted" : "denied", driverKey,
        chatId: m.chatId, threadId: m.threadId, sourceId: m.id })
      if (!permitted) return
      issued.set(m, { scope: scope(m), body: m.text }); emit(m)
    }, tracked, addressed),
    ...(driver.typing ? { typing: (request: ChatMessage) => Effect.suspend(() => admitted(request) ? driver.typing!(request) : Effect.void) } : {}),
    history: (request, q) => !admitted(request) ? deny() : driver.history(request, q).pipe(Effect.flatMap(page =>
      page.messages.every(m => m.chatId === request.chatId && m.threadId === request.threadId && m.isDirect === request.isDirect) ? Effect.succeed(page) : deny())),
    ...(driver.quotedOriginal ? { quotedOriginal: (request: ChatMessage) => Effect.suspend(() => {
      if (!admitted(request)) return deny()
      if (!request.replyToId) return Effect.succeed(undefined)
      return driver.quotedOriginal!(request).pipe(Effect.flatMap(original => {
        if (!admitted(request)) return deny()
        if (!original) return Effect.succeed(undefined)
        if (original.id !== request.replyToId || original.chatId !== request.chatId || original.threadId !== request.threadId ||
            original.isDirect !== request.isDirect || !allows(original) || original.historical !== true || original.fromSelf !== false ||
            original.revision !== undefined || !Number.isSafeInteger(original.timestamp) ||
            !(original.timestamp < request.timestamp || (original.timestamp === request.timestamp && request.sequence !== undefined &&
              original.sequence !== undefined && Number.isSafeInteger(original.sequence) && original.sequence < request.sequence))) return deny()
        if (typeof original.text !== "string" || !original.text.trim() || typeof original.speaker !== "string" ||
            (original.speakerName != null && typeof original.speakerName !== "string") ||
            (original.speakerKey != null && (typeof original.speakerKey !== "string" || !original.speakerKey.trim()))) return deny()
        return Effect.succeed(original)
      }))
    }) } : {}),
    reply: (r, text, onId, onReceipt) => Effect.suspend(() => admitted(r) ? driver.reply(r, text, onId, receipt => {
      if (!receipt || typeof receipt !== "object" || !admitted(r)) return
      const binding = receipts.get(receipt)
      if (binding && (binding.source !== source(r) || binding.author !== (r.speakerKey ?? null))) return
      if (!binding) receipts.set(receipt, { source: source(r), author: r.speakerKey ?? null, sequence: r.revision?.sequence ?? 0 })
      onReceipt?.(receipt)
    }) : deny()),
    ...(driver.editReply ? { editReply: (r: ChatMessage, text: string, receipt: ReplyReceipt, onId?: (id: string) => void) => Effect.suspend(() => {
      const binding = receipt && typeof receipt === "object" ? receipts.get(receipt) : undefined
      if (!admitted(r) || !binding || !r.revision || !binding.author || binding.source !== source(r) ||
        binding.author !== r.speakerKey || r.revision.sequence <= binding.sequence) return deny()
      binding.sequence = r.revision.sequence
      return driver.editReply!(r, text, receipt, onId)
    }) } : {}),
    ...(driver.recordDirectOriginal ? { recordDirectOriginal: (r: ChatMessage) => admitted(r) && r.isDirect ? driver.recordDirectOriginal!(r) : deny() } : {}),
    ...(driver.listenOnly ? { listenOnly: driver.listenOnly.bind(driver) } : {}),
    ...(driver.formatSummary ? { formatSummary: driver.formatSummary.bind(driver) } : {}),
    ...(driver.confirmNoteAuthorAbsent ? { confirmNoteAuthorAbsent: (r: ChatMessage, author: string) => Effect.suspend(() => {
      if (!admitted(r)) return Effect.succeed(false)
      return driver.confirmNoteAuthorAbsent!(r, author).pipe(Effect.map(absent => admitted(r) && absent))
    }) } : {}),
    ...(driver.memoryIdentity ? { memoryIdentity: (r: ChatMessage) => admitted(r) ? driver.memoryIdentity!(r) : undefined } : {})
  }
}

export async function prepareListeners(catalog: { get(key: string): DriverEntry }, prefs: Preferences, routingTrace?: RoutingTrace): Promise<RunningDriver[]> {
  const listeners: RunningDriver[] = [], seen = new Set<ChatDriver>()
  for (const selected of preferences(prefs).listeners.filter(l => l.chats.length)) {
    const entry = catalog.get(selected.driver)
    if (entry.requiresAccount && selected.account === undefined)
      throw new Error("This driver requires a bound account. Run --list-chats to authorize it again.")
    if (selected.binding !== entry.binding) throw new Error("A registered messaging module changed. Run --list-chats to authorize it again.")
    const base = await entry.load()
    if (seen.has(base)) throw new Error("Two entries resolve to the same messaging driver. Nothing started.")
    seen.add(base)
    if (!base.withSelection) throw new Error("A selected driver cannot enforce the saved chat permissions. Nothing started.")
    const bound = base.withSelection({ account: selected.account, chats: selected.chats })
    if (!isDriver(bound)) throw new Error("The plugin did not return a selection-bound ChatDriver.")
    if (base !== bound && seen.has(bound)) throw new Error("Two entries resolve to the same listener. Nothing started.")
    seen.add(bound)
    listeners.push({ entry, driver: scopedDriver(bound, selected, entry.key, routingTrace), direct: allConversations(selected.chats) ? ["*"] : selected.chats.filter(c => c.kind === "direct").map(c => c.id) })
  }
  return listeners
}

export function passiveListeners(listeners: readonly RunningDriver[], connected: (entry: DriverEntry) => void) {
  if (listeners.some(l => !l.driver.listenOnly)) throw new Error("This driver does not implement listen-only mode. Nothing started.")
  return Effect.forEach(listeners, ({ entry, driver }) => driver.listenOnly!(() => connected(entry)), { concurrency: "unbounded", discard: true })
}

export const activeListeners = Effect.fn("activeListeners")(function*(listeners: readonly RunningDriver[], provider: SummaryProvider, options: BotOptions, memoryDir: string) {
  const noteStores = yield* NoteStores
  return yield* Effect.forEach(listeners, ({ entry, driver, direct }) => {
    // Bind Core references to the same adapter namespace used by native and scope-guard events.
    const scopedOptions = options.routingTrace ? { ...options, routingTrace: (event: Parameters<RoutingTrace>[0]) =>
      emitRoutingTrace(options.routingTrace, { ...event, driverKey: entry.key }) } : options
    // Stock accounts keep their existing notes. Newly configured plugins can't collide by returning the same native namespace.
    const path = entry.binding ? join(memoryDir, "plugins", entry.binding) : memoryDir
    const run = driver.memoryIdentity
      ? Effect.flatMap(noteStores.forDirectory(path), memory => runBot(driver, provider, { ...scopedOptions, memory, allowedDirectChats: direct }))
      : runBot(driver, provider, { ...scopedOptions, allowedDirectChats: direct })
    return run
  }, { concurrency: "unbounded", discard: true })
})
