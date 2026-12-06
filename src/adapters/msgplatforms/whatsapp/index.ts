import { Effect } from "effect"
import { createHash } from "node:crypto"
import { DisconnectReason, useMultiFileAuthState, type BaileysEventMap, type WAMessage } from "@whiskeysockets/baileys"
import qrcode from "qrcode-terminal"
import { prepareWhatsAppProfile } from "./profile.js"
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
import { directJid, groupJid, isServiceJid, lidJid, pairingPhone, whatsAppGrants, type WhatsAppOptions } from "./config.js"
import { directPeer, envelopeIdentity, nativeUsers, verifiedContactLid } from "./identity.js"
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
const needsSetup = "WhatsApp needs linking. Run npm start -- --setup whatsapp in a private terminal."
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
interface Live { socket: Socket; verifiedUser: () => Socket["user"]; store: HistoryStore; signal: AbortSignal; accountId: string }
type Mode = "start" | "setup" | "list" | "listen-only"
type Chats = readonly { id: string; name: string }[]
interface End { kind: "stop" | "retry" | "restart" | "fatal"; reason?: string }
const memoryDigest = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex")

export function makeWhatsAppDriver(options: WhatsAppOptions = {}, overrides: Partial<Runtime> = {}, selection?: ChatSelection): ChatDriver & { readonly setup: Effect.Effect<void, Error>; readonly listChats: Effect.Effect<Chats, Error>; readonly discoverChats: Effect.Effect<ChatInventory, Error>; withSelection(selection: ChatSelection): ChatDriver } {
  const runtime = { ...defaults, ...overrides }
  readPersona({ botName: options.botName })
  const { account: expectedAccount, groups: allowed, directs: allowedDirect, all } = whatsAppGrants(selection)
  const permits = (chat: string, direct: boolean) => direct
    ? lidJid(chat) && (all || allowedDirect.has(chat))
    : groupJid(chat) && (all || allowed.has(chat))
  const attribution = new WhatsAppAttribution()
  // The originating message object is the reply capability. No unbounded global raw-message cache.
  const receipts = new WeakMap<ChatMessage, { live: Live; raw: WAMessage; author?: string; pending: boolean }>()
  let active: Live | undefined
  function receipt(request: ChatMessage) {
    const stored = receipts.get(request)
    if (!stored || stored.live !== active || stored.live.signal.aborted || !permits(request.chatId, request.isDirect)) throw new Error("WhatsApp request no longer belongs to an active chat")
    const me = stored.live.verifiedUser()
    if (!me) throw new Error("WhatsApp request no longer belongs to an active chat")
    const identity = envelopeIdentity(stored.raw, me)
    if (!identity || verifiedContactLid(me) !== stored.live.accountId || identity.chat !== request.chatId || identity.direct !== request.isDirect ||
        identity.author !== stored.author || request.threadId !== request.chatId || stored.raw.key.id !== request.id || stored.raw.key.fromMe !== request.fromSelf)
      throw new Error("WhatsApp request no longer belongs to an active chat")
    const actual = makeWhatsAppParser(me, false, request.isDirect ? request.chatId : undefined)(stored.raw)
    if (!actual || actual.text !== request.text || actual.timestamp !== request.timestamp) throw new Error("WhatsApp native request changed")
    return stored
  }

  async function listen(mode: Mode, emit: (message: ChatMessage) => void, signal: AbortSignal, onConnected?: () => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean): Promise<ChatInventory> {
    let chats: Chats = []
    const directs = new Map<string, string>()
    const setup = mode === "setup"
    const phone = setup ? pairingPhone(options.pairingPhone) : undefined
    if ((mode === "start" || mode === "listen-only") && (!expectedAccount || (!all && !allowed.size && !allowedDirect.size)))
      throw new Error("An explicit list of allowed conversations is required. Run --list-chats.")
    const { accountDir, authDir } = await prepareWhatsAppProfile(options.stateDir)
    const { state, saveCreds } = await runtime.auth(authDir)
    const identity = verifiedContactLid(state.creds.me)
    if (!setup && !identity) throw new Error("WhatsApp setup requires a verified stable LID. Link or relink using a Baileys version that supplies the account LID.")
    const account = identity ? `whatsapp:${memoryDigest("namespace", identity)}` : undefined
    if (selection && (!account || expectedAccount !== account)) throw new Error("WhatsApp account does not match the selected conversations")
    const ownLid = identity
    if ([...allowedDirect].some(id => id === ownLid)) throw new Error("Cannot select the linked WhatsApp account as a private peer.")
    const inventory = (): ChatInventory => ({
      account, allChats: true, manualDirect: { hint: "Enter the exact individual WhatsApp LID (digits@lid). Use --list-chats to discover verified private chats.", accepts: id => lidJid(id) && id !== ownLid },
      chats: [...chats.map(c => ({ ...c, kind: "group" as const })), ...Array.from(directs, ([id, name]) => ({ id, name, kind: "direct" as const }))]
    })
    let store: HistoryStore | undefined
    let attempts = 0, credsDirty = false
    try {
      while (!signal.aborted) {
        const socket = runtime.connect(state, mode === "listen-only" || mode === "list")
        directs.clear()
        const lifetime = new AbortController()
        let live: Live | undefined
        const preOpenKeys = new Set<string>()
        const verifiedUser = () => {
          const user = socket.user, lid = verifiedContactLid(user)
          return lid && lid === verifiedContactLid(state.creds.me) && (lid === identity || (setup && !identity)) ? user : undefined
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
        const persist = (accountLid: string) => {
          credsDirty = false
          saves = saves.then(() => {
            if (verifiedContactLid(verifiedUser()) !== accountLid) throw new Error(accountChanged)
            return saveCreds()
          }).catch(() => {
            saveFailed = true
            end({ kind: "fatal", reason: "Could not save WhatsApp credentials" })
          })
        }
        const credsUpdated = () => {
          if (settled) return
          credsDirty = true
          // Baileys updates the shared in-memory creds before open, including across a pairing restart.
          if (!opened) return
          const lid = verifiedContactLid(verifiedUser())
          if (lid) persist(lid)
          else end({ kind: "fatal", reason: accountChanged })
        }
        const ingest = (batch: WAMessage[], historical: boolean) => {
          if (settled) return
          if (!live) {
            // Suppress stale notifications replayed after open, without keeping any bodies or receipts.
            for (const { key } of batch) {
              const chat = key.remoteJid
              const direct = typeof chat === "string" && directJid(chat)
              const nativeChat = direct ? directPeer(key) : chat
              if (!key.id || !nativeChat || !permits(nativeChat, direct)) continue
              preOpenKeys.add(memoryDigest(nativeChat, key.id))
              if (preOpenKeys.size > maxPreOpenKeys) { end({ kind: "fatal", reason: "Too much pre-open WhatsApp traffic to safely verify" }); return }
            }
            return
          }
          const me = verifiedUser()
          if (!me) { end({ kind: "fatal", reason: accountChanged }); return }
          try {
            for (const raw of batch) {
              const chat = raw.key.remoteJid
              const direct = typeof chat === "string" && directJid(chat)
              const canonicalChat = direct ? directPeer(raw.key) : chat
              if (!chat || !canonicalChat || !permits(canonicalChat, direct)) continue
              // A wildcard is still a native peer policy; it is not permission for service endpoints.
              const participantClaims = [raw.key.participant, raw.participant, raw.key.participantAlt]
              if ((direct && [chat, raw.key.remoteJidAlt].some(isServiceJid)) || participantClaims.some(isServiceJid) ||
                  (all && !direct && raw.key.fromMe === false && !participantClaims.some(jid => jid && directJid(jid)))) continue
              if (preOpenKeys.size && raw.key.id && preOpenKeys.has(memoryDigest(canonicalChat, raw.key.id))) continue
              const tracked = (id: string) => isTrackedReply?.(canonicalChat, canonicalChat, id) === true
              const message = makeWhatsAppParser(me, historical, direct ? canonicalChat : undefined)(raw)
              if (!message || (message.isDirect && message.fromSelf)) continue
              attribution.remember(message)
              const body = messageBody(message)
              const addressed = isNameAddress?.(message.text)
              const continuation = message.replyToId !== undefined && tracked(message.replyToId)
              // A shared account is not a second inbox. Never archive its ordinary speech or infer bot authorship from text.
              if (message.fromSelf && !addressed && !continuation) continue
              const interaction = message.fromSelf || isControlText(body) || addressed || continuation
              const pending = !interaction && message.isDirect && !message.historical && isNameAddress !== undefined
              const sequence = interaction || pending ? live.store.reserveId(message.chatId, message.id, message.timestamp) : live.store.remember(message)
              if (sequence === undefined || message.historical) continue
              // Only now is a live account-sent request known not to be a reply we reserved.
              const event: ChatMessage = Object.freeze({ ...attribution.event(message), sequence, selfOrigin: message.fromSelf ? "operator" : undefined })
              receipts.set(event, { raw, live, pending, author: envelopeIdentity(raw, me)?.author })
              emit(event)
            }
          } catch { end({ kind: "fatal", reason: "Could not process WhatsApp history" }) }
        }
        const upsert = (e: BaileysEventMap["messages.upsert"]) => ingest(e.messages, e.type !== "notify" || e.requestId !== undefined)
        const directory = (items: BaileysEventMap["chats.upsert"]) => {
          const user = verifiedUser()
          if (!opened || settled || !user) return
          const own = verifiedContactLid(user)
          for (const { id, name, lidJid: contactLid, pnJid } of items) {
            const candidate = nativeUsers(id, contactLid, pnJid)?.lid
            if (candidate && candidate !== own && (directs.size < 4096 || directs.has(candidate))) directs.set(candidate, name?.trim() || candidate)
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
            const linked = verifiedContactLid(verifiedUser())
            if (!linked) {
              end({ kind: "fatal", reason: setup ? "WhatsApp setup did not confirm the linked account LID." : accountChanged })
              return
            }
            if (setup || credsDirty) persist(linked)
            if (setup) end({ kind: "stop" })
            else if (mode === "list") {
              socket.groupFetchAllParticipating().then(groups => {
                if (settled) return
                if (!verifiedUser()) { end({ kind: "fatal", reason: accountChanged }); return }
                chats = Object.values(groups).filter(g => groupJid(g.id)).map(({ id, subject }) => ({ id, name: subject }))
                end({ kind: "stop" })
              }).catch(() => end({ kind: "fatal", reason: "Could not list WhatsApp groups" }))
            } else if (mode === "listen-only") onConnected?.()
            else {
              try { store ??= new HistoryStore(accountDir, linked, isNameAddress) }
              catch { end({ kind: "fatal", reason: "Could not open WhatsApp history" }); return }
              live = { socket, verifiedUser, store, signal: lifetime.signal, accountId: linked }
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
        socket.ev.on("creds.update", credsUpdated)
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
          socket.ev.off("creds.update", credsUpdated)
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
    withSelection: chosen => makeWhatsAppDriver(options, overrides, chosen),
    listenOnly: onConnected => session("listen-only", () => {}, onConnected).pipe(Effect.asVoid),
    run: (emit, isTrackedReply, isNameAddress) => session("start", emit, undefined, isTrackedReply, isNameAddress).pipe(Effect.asVoid),
    history: (request, query) => Effect.tryPromise({
      try: async signal => {
        const { raw, live } = receipt(request)
        const key = request.isDirect ? { ...raw.key, remoteJid: request.chatId } : raw.key
        const page = await readHistory(live.store, live.socket, request, key, query, AbortSignal.any([signal, live.signal]), runtime.historyWaitMs, () => { receipt(request) })
        receipt(request) // A backfill may have waited across a disconnect or account change.
        return { ...page, messages: attribution.window(page.messages) }
      }, catch: () => new Error("WhatsApp history unavailable")
    }),
    recordDirectOriginal: request => Effect.try({ try: () => {
      const handle = receipt(request)
      if (!handle.pending || !request.isDirect) return
      handle.pending = false
      handle.live.store.confirmDirect(request)
    }, catch: () => new Error("WhatsApp direct receipt expired.") }),
    formatSummary: formatWhatsAppSummary,
    memoryIdentity: (request: ChatMessage): MemoryIdentity | undefined => {
      let stored: ReturnType<typeof receipt>
      try { stored = receipt(request) } catch { return }
      const { live, author: authorJid } = stored
      if (request.historical !== false || !authorJid) return
      const namespace = `whatsapp:${memoryDigest("namespace", live.accountId)}`
      return { namespace, author: memoryDigest("author", live.accountId, authorJid) }
    },
    reply: makeWhatsAppReply(receipt, attribution)
  }
}
