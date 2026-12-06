import { Effect } from "effect"
import { createHash } from "node:crypto"
import { DisconnectReason, jidDecode, jidNormalizedUser, useMultiFileAuthState, type BaileysEventMap, type WAMessage } from "@whiskeysockets/baileys"
import qrcode from "qrcode-terminal"
import { chmod, mkdir } from "node:fs/promises"
import { whatsAppProfile } from "./profile.js"
import { setTimeout as delay } from "node:timers/promises"
import type { ChatDriver, ChatMessage } from "../../../core/bot.js"
import type { ChatInventory, ChatSelection } from "../../../core/ports/chat-selection.js"
import type { MemoryIdentity } from "../../../core/ports/memory.js"
import { formatWhatsAppSummary } from "./format.js"
import { WhatsAppAttribution } from "./attribution.js"
import { messageBody, isControlText } from "../../../core/message.js"
import { readPersona } from "../../../core/interaction/persona.js"
import { HistoryStore, readHistory } from "./history.js"
import { makeWhatsAppParser } from "./messages.js"
export { makeWhatsAppParser } from "./messages.js"
import { connect, type Socket } from "./transport.js"
import { directJid, groupJid, pairingPhone, requireAllowedGroups, type WhatsAppOptions } from "./config.js"
import { makeWhatsAppReply } from "./delivery.js"

export type { WhatsAppOptions } from "./config.js"
interface Runtime {
  readonly connect: typeof connect
  readonly auth: typeof useMultiFileAuthState
  readonly display: (kind: "qr" | "code", value: string) => void
  readonly historyWaitMs: number
  readonly retryMs: number
}
const defaults: Runtime = {
  connect, auth: useMultiFileAuthState, historyWaitMs: 5000, retryMs: 1000,
  display(kind, value) {
    if (!process.stdout.isTTY) throw new Error("Pair in a private interactive terminal")
    if (kind === "qr") qrcode.generate(value, { small: true })
    else console.log("WhatsApp linking code:", value)
  }
}
const needsSetup = "WhatsApp needs linking. Run npm start -- --setup in a private terminal."
const accountChanged = "WhatsApp account identity changed. Restart after verifying the linked device."
const maxPreOpenKeys = 4096
function fatalClose(code: number | undefined): string | undefined {
  switch (code) {
    case DisconnectReason.loggedOut: return "WhatsApp session was revoked. Stop the bot, reset its auth directory and run setup again."
    case DisconnectReason.badSession:
    case DisconnectReason.multideviceMismatch: return "WhatsApp session is invalid. Reset its auth directory and run setup again."
    case DisconnectReason.connectionReplaced: return "Another WhatsApp connection replaced this one. Stop the other instance before restarting."
    case DisconnectReason.forbidden: return "WhatsApp refused this account's connection. Check account access before retrying."
  }
}
interface Live { socket: Socket; store: HistoryStore; signal: AbortSignal; accountId: string }
type Mode = "start" | "setup" | "list" | "listen-only"
type Chats = readonly { id: string; name: string }[]
interface End { kind: "stop" | "retry" | "restart" | "fatal"; reason?: string }
const memoryDigest = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex")
function memoryJid(value: string | undefined): string | undefined {
  if (!value) return
  try {
    const jid = jidNormalizedUser(value)
    const decoded = jidDecode(jid)
    if (!decoded?.user || !/^\d+$/u.test(decoded.user) || (decoded.server !== "s.whatsapp.net" && decoded.server !== "lid")) return
    return jid
  } catch { return }
}

function memoryAuthor(raw: WAMessage, request: ChatMessage, account: string) {
  if (request.isDirect) {
    if (raw.key.fromMe !== false || request.fromSelf || request.selfOrigin !== undefined || raw.key.remoteJid !== request.chatId) return
    return memoryJid(request.chatId)
  }
  if (raw.key.fromMe === true && request.fromSelf && request.selfOrigin === "operator") return memoryJid(account)
  if (raw.key.fromMe !== false || request.fromSelf || request.selfOrigin !== undefined) return
  const primary = memoryJid(raw.key.participant ?? raw.participant ?? undefined)
  if (primary?.endsWith("@lid") && raw.key.participant) {
    // Baileys derives participantAlt from the authenticated stanza, not the body or a quote.
    const phone = memoryJid(raw.key.participantAlt)
    if (phone?.endsWith("@s.whatsapp.net")) return phone
  }
  return primary
}

export function makeWhatsAppDriver(options: WhatsAppOptions = {}, overrides: Partial<Runtime> = {}, selection?: ChatSelection): ChatDriver & { readonly setup: Effect.Effect<void, Error>; readonly listChats: Effect.Effect<Chats, Error>; readonly discoverChats: Effect.Effect<ChatInventory, Error>; withSelection(selection: ChatSelection): ChatDriver } {
  const runtime = { ...defaults, ...overrides }
  readPersona({ botName: options.botName })
  const expectedAccount = selection?.account
  const allowed = new Set(selection ? selection.chats.filter(g => g.kind === "group").map(g => g.id) : options.allowedChats)
  const allowedDirect = new Set(selection?.chats.filter(grant => grant.kind === "direct").map(grant => grant.id))
  const permits = (chat: string, direct: boolean) => direct
    ? directJid(chat) && allowedDirect.has(chat)
    : groupJid(chat) && allowed.has(chat)
  const { accountDir, authDir } = whatsAppProfile(options.stateDir)
  const attribution = new WhatsAppAttribution()
  // The originating message object is the reply capability. No unbounded global raw-message cache.
  const receipts = new WeakMap<ChatMessage, { live: Live; raw: WAMessage; author?: string }>()
  let active: Live | undefined
  function receipt(request: ChatMessage) {
    const stored = receipts.get(request)
    if (!stored || stored.live !== active || stored.live.signal.aborted || !permits(request.chatId, request.isDirect) ||
        !stored.live.socket.user?.id || jidNormalizedUser(stored.live.socket.user.id) !== stored.live.accountId ||
        request.threadId !== request.chatId || stored.raw.key.remoteJid !== request.chatId || stored.raw.key.id !== request.id) {
      throw new Error("WhatsApp request no longer belongs to an active chat")
    }
    return stored
  }

  async function listen(mode: Mode, emit: (message: ChatMessage) => void, signal: AbortSignal, onConnected?: () => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean): Promise<ChatInventory> {
    let chats: Chats = []
    const directs = new Map<string, string>()
    const setup = mode === "setup"
    const phone = setup ? pairingPhone(options.pairingPhone) : undefined
    if (mode === "start" || mode === "listen-only") requireAllowedGroups(options, allowed, allowedDirect)
    await mkdir(accountDir, { recursive: true, mode: 0o700 })
    await chmod(accountDir, 0o700)
    await mkdir(authDir, { recursive: true, mode: 0o700 })
    await chmod(authDir, 0o700)
    const { state, saveCreds } = await runtime.auth(authDir)
    const identity = state.creds.me?.id && jidNormalizedUser(state.creds.me.id)
    if (!setup && !identity) throw new Error(needsSetup)
    const account = identity ? `whatsapp:${memoryDigest("namespace", identity)}` : undefined
    if (selection && (!account || expectedAccount !== account)) throw new Error("WhatsApp account does not match the selected conversations")
    const ownJids = new Set([state.creds.me?.id, state.creds.me?.lid, state.creds.me?.phoneNumber].flatMap(alias => alias ? [jidNormalizedUser(alias)] : []))
    if ([...allowedDirect].some(id => ownJids.has(id))) throw new Error("Cannot select the linked WhatsApp account as a private peer.")
    const inventory = (): ChatInventory => ({
      account, manualDirect: { hint: "Enter the exact individual WhatsApp JID (digits@s.whatsapp.net or digits@lid).", accepts: id => directJid(id) && !ownJids.has(id) },
      chats: [...chats.map(c => ({ ...c, kind: "group" as const })), ...Array.from(directs, ([id, name]) => ({ id, name, kind: "direct" as const }))]
    })
    let store: HistoryStore | undefined
    let attempts = 0
    try {
      while (!signal.aborted) {
        const socket = runtime.connect(state, mode === "listen-only" || mode === "list")
        directs.clear()
        const lifetime = new AbortController()
        let live: Live | undefined
        const preOpenKeys = new Set<string>()
        const verifiedUser = () => {
          const user = socket.user
          return user?.id && jidNormalizedUser(user.id) === identity ? user : undefined
        }
        let finish!: (end: End) => void
        const ended = new Promise<End>(r => { finish = r })
        let settled = false, opened = false, pairing = false, saveFailed = false
        let saves = Promise.resolve()
        function end(end: End) {
          if (settled) return
          settled = true
          lifetime.abort()
          finish(end)
        }
        const abort = () => end({ kind: "stop" })
        const persist = () => {
          saves = saves.then(saveCreds).catch(() => {
            saveFailed = true
            end({ kind: "fatal", reason: "Could not save WhatsApp credentials" })
          })
        }
        const ingest = (batch: WAMessage[], historical: boolean) => {
          if (settled) return
          if (!live) {
            // Suppress stale notifications replayed after open, without keeping any bodies or receipts.
            for (const { key: { remoteJid: chat, id } } of batch) {
              if (!chat || !id || !permits(chat, directJid(chat))) continue
              preOpenKeys.add(memoryDigest(chat, id))
              if (preOpenKeys.size > maxPreOpenKeys) { end({ kind: "fatal", reason: "Too much pre-open WhatsApp traffic to safely verify" }); return }
            }
            return
          }
          const me = verifiedUser()
          if (!me) { end({ kind: "fatal", reason: accountChanged }); return }
          try {
            const parse = makeWhatsAppParser(me, historical)
            for (const raw of batch) {
              const chat = raw.key.remoteJid
              if (!chat || !permits(chat, directJid(chat))) continue
              if (preOpenKeys.size && raw.key.id && preOpenKeys.has(memoryDigest(chat, raw.key.id))) continue
              const tracked = (id: string) => isTrackedReply?.(chat, chat, id) === true
              const message = parse(raw)
              if (!message || (message.isDirect && message.fromSelf)) continue
              attribution.remember(message)
              const body = messageBody(message)
              const addressed = isNameAddress?.(message.text)
              const continuation = message.replyToId !== undefined && tracked(message.replyToId)
              // A shared account is not a second inbox. Never archive its ordinary speech or infer bot authorship from text.
              if (message.fromSelf && !addressed && !continuation) continue
              const interaction = message.fromSelf || isControlText(body) || addressed || continuation
              const sequence = interaction ? live.store.reserveId(chat, message.id, message.timestamp) : live.store.remember(message)
              if (sequence === undefined || message.historical) continue
              // Only now is a live account-sent request known not to be a reply we reserved.
              const event: ChatMessage = Object.freeze({ ...attribution.event(message), sequence, selfOrigin: message.fromSelf ? "operator" : undefined })
              receipts.set(event, { raw, live, author: memoryAuthor(raw, event, live.accountId) })
              emit(event)
            }
          } catch { end({ kind: "fatal", reason: "Could not process WhatsApp history" }) }
        }
        const upsert = (e: BaileysEventMap["messages.upsert"]) => ingest(e.messages, e.type !== "notify" || e.requestId !== undefined)
        const directory = (items: BaileysEventMap["chats.upsert"]) => {
          const user = verifiedUser()
          if (!opened || settled || !user) return
          const own = new Set([user.id, user.lid, user.phoneNumber].flatMap(alias => alias ? [jidNormalizedUser(alias)] : []))
          for (const { id, name } of items) {
            if (id && directJid(id) && !own.has(id) && (directs.size < 4096 || directs.has(id))) directs.set(id, name?.trim() || id)
          }
        }
        const sync = (e: BaileysEventMap["messaging-history.set"]) => {
          if (mode === "list") directory(e.chats)
          else ingest(e.messages, true)
        }
        const update = (e: BaileysEventMap["connection.update"]) => {
          if (settled) return
          if (e.connection === "close") {
            const err = e.lastDisconnect?.error
            const code = err && "output" in err ? err.output.statusCode : undefined
            const reason = fatalClose(code)
            end(reason ? { kind: "fatal", reason } : { kind: code === DisconnectReason.restartRequired ? "restart" : "retry" })
          } else if (e.connection === "open") {
            if (opened) return
            opened = true
            if (setup) { persist(); end({ kind: "stop" }) }
            else if (!identity || !verifiedUser()) end({ kind: "fatal", reason: accountChanged })
            else if (mode === "list") {
              socket.groupFetchAllParticipating().then(groups => {
                if (settled) return
                if (!verifiedUser()) { end({ kind: "fatal", reason: accountChanged }); return }
                chats = Object.values(groups).filter(g => groupJid(g.id)).map(({ id, subject }) => ({ id, name: subject }))
                end({ kind: "stop" })
              }).catch(() => end({ kind: "fatal", reason: "Could not list WhatsApp groups" }))
            } else if (mode === "listen-only") onConnected?.()
            else {
              try { store ??= new HistoryStore(accountDir, identity, isNameAddress) }
              catch { end({ kind: "fatal", reason: "Could not open WhatsApp history" }); return }
              live = { socket, store, signal: lifetime.signal, accountId: identity }
              active = live
            }
          } else if (e.qr) {
            if (!setup) { end({ kind: "fatal", reason: needsSetup }); return }
            if (phone) {
              if (pairing) return
              pairing = true
              socket.requestPairingCode(phone).then(code => { if (!settled) runtime.display("code", code) })
                .catch(() => end({ kind: "fatal", reason: "Pairing code failed. Retry setup in a private terminal." }))
            } else {
              try { runtime.display("qr", e.qr) } catch { end({ kind: "fatal", reason: "Could not display WhatsApp QR in a private terminal" }) }
            }
          }
        }
        socket.ev.on("creds.update", persist)
        socket.ev.on("connection.update", update)
        if (mode === "start") socket.ev.on("messages.upsert", upsert)
        if (mode === "start" || mode === "list") socket.ev.on("messaging-history.set", sync)
        if (mode === "list") socket.ev.on("chats.upsert", directory)
        signal.addEventListener("abort", abort, { once: true })
        if (signal.aborted) abort()
        let outcome: End
        try { outcome = await ended } finally {
          active = undefined
          signal.removeEventListener("abort", abort)
          socket.ev.off("creds.update", persist)
          socket.ev.off("connection.update", update)
          socket.ev.off("messages.upsert", upsert)
          socket.ev.off("messaging-history.set", sync)
          if (mode === "list") socket.ev.off("chats.upsert", directory)
          try { await socket.end(undefined) } finally { await saves }
        }
        if (saveFailed) throw new Error("Could not save WhatsApp credentials")
        if (signal.aborted || outcome.kind === "stop") return inventory()
        if (outcome.kind === "fatal") throw new Error(outcome.reason)
        attempts = opened ? 1 : attempts + 1
        if (attempts > 8) throw new Error("WhatsApp reconnect limit reached. Check the network and linked devices, then restart.")
        if (outcome.kind !== "restart" || attempts > 1) {
          await delay(Math.min(30_000, runtime.retryMs * 2 ** (attempts - 1)), undefined, { signal })
        }
      }
    } finally { store?.close() }
    return inventory()
  }

  const session = (mode: Mode, emit: (message: ChatMessage) => void, onConnected?: () => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean) => Effect.callback<ChatInventory, Error>((resume) => {
    const stop = new AbortController()
    const done = listen(mode, emit, stop.signal, onConnected, isTrackedReply, isNameAddress).then(chats => resume(Effect.succeed(chats)), err => resume(Effect.fail(err instanceof Error ? err : new Error("WhatsApp session failed"))))
    return Effect.promise(async () => { stop.abort(); await done })
  })
  return {
    providesReplyIds: true,
    setup: session("setup", () => {}).pipe(Effect.asVoid),
    listChats: session("list", () => {}).pipe(Effect.map(i => i.chats.filter(c => c.kind === "group").map(({ id, name }) => ({ id, name })))),
    discoverChats: session("list", () => {}),
    withSelection: (selected: ChatSelection) => {
      if (typeof selected.account !== "string" || !selected.account || !Array.isArray(selected.chats)) throw new Error("WhatsApp selection must include a verified account and conversation list")
      const ids = new Set<string>()
      for (const grant of selected.chats) {
        if (!grant || typeof grant.id !== "string" || !grant.id || (grant.kind !== "group" && grant.kind !== "direct")) throw new Error("WhatsApp selection contains an invalid conversation kind or address")
        if (ids.has(grant.id) || grant.authors !== undefined) throw new Error("WhatsApp selections must be distinct conversations without author grants")
        ids.add(grant.id)
        if (!(grant.kind === "group" ? groupJid(grant.id) : directJid(grant.id))) throw new Error("WhatsApp selection contains an invalid conversation kind or address")
      }
      return makeWhatsAppDriver(options, overrides, selected)
    },
    listenOnly: onConnected => session("listen-only", () => {}, onConnected).pipe(Effect.asVoid),
    run: (emit, isTrackedReply, isNameAddress) => session("start", emit, undefined, isTrackedReply, isNameAddress).pipe(Effect.asVoid),
    history: (request, query) => Effect.tryPromise({
      try: async signal => {
        const { raw, live } = receipt(request)
        const page = await readHistory(live.store, live.socket, request, raw.key, query, AbortSignal.any([signal, live.signal]), runtime.historyWaitMs)
        receipt(request) // A backfill may have waited across a disconnect or account change.
        return { ...page, messages: attribution.window(page.messages) }
      }, catch: () => new Error("WhatsApp history unavailable")
    }),
    formatSummary: formatWhatsAppSummary,
    memoryIdentity: (request: ChatMessage): MemoryIdentity | undefined => {
      let stored: ReturnType<typeof receipt>
      try { stored = receipt(request) } catch { return }
      const { live, raw, author: authorJid } = stored
      if (request.historical !== false || !authorJid || memoryJid(live.socket.user?.id ?? live.accountId) !== live.accountId ||
          memoryAuthor(raw, request, live.accountId) !== authorJid) return
      const namespace = `whatsapp:${memoryDigest("namespace", live.accountId)}`
      return { namespace, author: memoryDigest("author", live.accountId, authorJid) }
    },
    reply: makeWhatsAppReply(receipt, attribution)
  }
}
