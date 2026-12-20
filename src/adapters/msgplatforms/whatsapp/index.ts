import { Effect } from "effect"
import { createHash } from "node:crypto"
import { DisconnectReason, jidNormalizedUser, useMultiFileAuthState, type BaileysEventEmitter, type BaileysEventMap, type BinaryNode, type GroupMetadata, type WAMessage } from "@whiskeysockets/baileys"
import qrcode from "qrcode-terminal"
import { prepareWhatsAppProfile } from "./profile.js"
import { setTimeout as delay } from "node:timers/promises"
import type { ChatDriver, ChatMessage } from "../../../core/bot.js"
import type { ChatInventory, ChatSelection } from "../../../core/ports/chat-selection.js"
import type { MemoryIdentity } from "../../../core/ports/memory.js"
import { emitRoutingTrace } from "../../../core/ports/routing-trace.js"
import { formatWhatsAppSummary } from "./format.js"
import { WhatsAppAttribution } from "./attribution.js"
import { messageBody, isControlText } from "../../../core/message.js"
import { readPersona } from "../../../core/interaction/persona.js"
import { HistoryStore, readHistory } from "./history.js"
import { groupPublicNames, publicContactNames, readGroupAliases } from "./labels.js"
import { WhatsAppLiveEdits } from "./live-edits.js"
import { makeWhatsAppParser, participantTag, type WhatsAppPublicLabels } from "./messages.js"
export { makeWhatsAppParser } from "./messages.js"
import { connect, type Socket, type SocketPurpose } from "./transport.js"
import { directJid, groupJid, isServiceJid, lidJid, pairingPhone, whatsAppGrants, type WhatsAppOptions } from "./config.js"
import { directPeer, envelopeIdentity, nativeUsers, verifiedContactLid } from "./identity.js"
import { makeWhatsAppReply } from "./delivery.js"
import { lookupContactLid } from "./contact-lookup.js"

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
interface Live { socket: Socket; verifiedUser: () => Socket["user"]; store: HistoryStore; signal: AbortSignal; accountId: string; accountKey: string; accountDir: string; epoch: object; applyPublicNames: (chat: string) => void; resolveGroupNames: (chat: string) => Promise<void> }
type Mode = "start" | "setup" | "list" | "listen-only" | "lookup"
interface ContactLookup { readonly phone: string; readonly account: string }
type Chats = readonly { id: string; name: string }[]
interface End { kind: "stop" | "retry" | "restart" | "fatal"; reason?: string }
const memoryDigest = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex")
function completeGroupRoster(node: BinaryNode, chat: string): Set<string> | undefined {
  if (node.tag !== "iq" || node.attrs.type !== "result" || node.attrs.error != null || !Array.isArray(node.content)) return
  const groups = node.content.filter(child => child.tag === "group")
  if (groups.length !== 1) return
  const group = groups[0]!
  const expectedBare = chat.endsWith("@g.us") ? chat.slice(0, -5) : undefined
  if ((group.attrs.id !== chat && group.attrs.id !== expectedBare) || group.attrs.hidden != null || group.attrs.partial != null || group.attrs.is_community != null ||
      !/^[1-9]\d*$/u.test(group.attrs.size ?? "")) return
  const size = Number(group.attrs.size)
  if (!Number.isSafeInteger(size) || !Array.isArray(group.content) ||
      group.content.some(child => ["parent", "default_sub_group", "linked_parent", "hidden", "partial"].includes(child.tag))) return
  const participants = group.content.filter(child => child.tag === "participant")
  if (participants.length !== size) return
  const lids = new Set<string>(), phones = new Set<string>()
  for (const participant of participants) {
    const attrs: unknown = participant.attrs
    if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) return
    const row = attrs as Record<string, unknown>
    if (row.hidden != null || row.partial != null || typeof row.jid !== "string") return
    for (const key of ["lid", "phone_number"]) if (key in row && typeof row[key] !== "string") return
    const jid = nativeUsers(row.jid), lid = row.lid === undefined ? undefined : nativeUsers(row.lid), phone = row.phone_number === undefined ? undefined : nativeUsers(row.phone_number)
    if (!jid || row.lid !== undefined && (!lid?.lid || !/^[1-9]\d*@lid$/u.test(lid.lid)) ||
        row.phone_number !== undefined && (!phone?.pn || !/^[1-9]\d{6,14}@s\.whatsapp\.net$/u.test(phone.pn))) return
    const users = nativeUsers(row.jid, row.lid, row.phone_number)
    if (!users?.lid || !/^[1-9]\d*@lid$/u.test(users.lid) || lids.has(users.lid) ||
        (users.pn !== undefined && phones.has(users.pn))) return
    lids.add(users.lid)
    if (users.pn) phones.add(users.pn)
  }
  return lids
}

export function makeWhatsAppDriver(options: WhatsAppOptions = {}, overrides: Partial<Runtime> = {}, selection?: ChatSelection): ChatDriver & { readonly setup: Effect.Effect<void, Error>; readonly listChats: Effect.Effect<Chats, Error>; readonly discoverChats: Effect.Effect<ChatInventory, Error>; withSelection(selection: ChatSelection): ChatDriver } {
  const runtime = { ...defaults, ...overrides }
  readPersona({ botName: options.botName })
  const { account: expectedAccount, groups: allowed, directs: allowedDirect, all } = whatsAppGrants(selection)
  const permits = (chat: string, direct: boolean) => direct
    ? lidJid(chat) && (all || allowedDirect.has(chat))
    : groupJid(chat) && (all || allowed.has(chat))
  const attribution = new WhatsAppAttribution()
  // The originating message object is the reply capability. No unbounded global raw-message cache.
  const receipts = new WeakMap<ChatMessage, { live: Live; raw: WAMessage; author?: string; pending: boolean; revisionSource?: boolean; current: () => boolean; beginReply: () => boolean }>()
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
    if (request.revision && !stored.revisionSource) throw new Error("WhatsApp revision no longer belongs to its original")
    if (request.revision && request.text === "") {
      if (Number(stored.raw.messageTimestamp) * 1000 !== request.timestamp) throw new Error("WhatsApp native request changed")
      return stored // A cancellation has no readable body and cannot authorize a new response.
    }
    const actual = makeWhatsAppParser(me, false, request.isDirect ? request.chatId : undefined, {
      speakerName: (chat, key) => stored.live.store.speakerName(chat, key),
      mentionedName: (chat, jid) => { try { return stored.live.store.speakerName(chat, participantTag(chat, jid)) } catch { return undefined } }
    })(stored.raw)
    if (!actual || actual.text !== request.text || actual.timestamp !== request.timestamp ||
      actual.speakerKey !== request.speakerKey || (actual.replyToId !== undefined && actual.replyToId !== request.replyToId))
      throw new Error("WhatsApp native request changed")
    return stored
  }

  async function listen(mode: Mode, emit: (message: ChatMessage) => void, signal: AbortSignal, onConnected?: () => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean, lookup?: ContactLookup): Promise<ChatInventory> {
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
    if (mode === "lookup" && (!lookup || lookup.account !== identity)) throw new Error(accountChanged)
    const ownLid = identity
    if ([...allowedDirect].some(id => id === ownLid)) throw new Error("Cannot select the linked WhatsApp account as a private peer.")
    const resolveManualDirect = async (input: string, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      if (lidJid(input)) {
        if (input === ownLid) throw new Error("Cannot select the linked WhatsApp account as a private peer.")
        return { kind: "direct" as const, id: input, name: "Exact peer" }
      }
      if (!/^\+?[1-9]\d*(?:[ -]\d+|[ -]?\(\d+\)\d*)*$/u.test(input))
        throw new Error("Enter an exact WhatsApp LID or international phone number.")
      const phone = input.replace(/[ ()-]/gu, "").replace(/^\+/u, "")
      if (!/^[1-9]\d{6,14}$/u.test(phone)) throw new Error("Enter an exact WhatsApp LID or international phone number.")
      if (!ownLid) throw new Error(accountChanged)
      const deadline = AbortSignal.timeout(15_000)
      const operation = signal ? AbortSignal.any([signal, deadline]) : deadline
      // Reuse the same account verification, credential-save gating and session finalization as listing.
      const result = await listen("lookup", () => {}, operation, undefined, undefined, undefined, { phone, account: ownLid })
      operation.throwIfAborted()
      const peer = result.chats.find(chat => chat.kind === "direct")
      if (!peer) throw new Error("WhatsApp could not resolve that contact. Nothing saved.")
      return peer
    }
    const inventory = (): ChatInventory => ({
      account, allChats: true, manualDirect: { hint: "Enter an exact LID (digits@lid) or an international phone number (+ and digits). Phone numbers are looked up, never saved.", accepts: id => lidJid(id) && id !== ownLid, resolve: resolveManualDirect },
      chats: [...chats.map(c => ({ ...c, kind: "group" as const })), ...Array.from(directs, ([id, name]) => ({ id, name, kind: "direct" as const }))]
    })
    let store: HistoryStore | undefined
    let attempts = 0, credsDirty = false
    try {
      while (!signal.aborted) {
        const purpose: SocketPurpose = mode === "start" || mode === "setup" ? "live" : "passive"
        const socket = runtime.connect(state, purpose)
        // Bounded to this verified socket epoch; keys are exact native JIDs, never PN/LID aliases.
        const publicNames = new Map<string, string>()
        const derivedNames = new Map<string, Map<string, string>>()
        const appliedNameRevision = new Map<string, number>()
        const groupMetadataCache = new Map<string, Promise<GroupMetadata | undefined>>()
        let publicNameRevision = 0
        const rememberPublicNames = (contacts: readonly { readonly id?: string; readonly notify?: string; readonly username?: string }[]) => {
          for (const [jid, name] of publicContactNames(contacts)) {
            if (publicNames.get(jid) === name) continue
            publicNames.delete(jid); publicNames.set(jid, name)
            if (publicNames.size > 4096) { publicNames.delete(publicNames.keys().next().value!); publicNameRevision++ }
            publicNameRevision++
          }
          derivedNames.clear()
        }
        const namesForChat = (chat: string) => {
          let names = derivedNames.get(chat)
          if (!names) {
            names = new Map()
            for (const [jid, name] of publicNames) names.set(participantTag(chat, jid), name)
            derivedNames.set(chat, names)
            if (derivedNames.size > 128) derivedNames.delete(derivedNames.keys().next().value!)
          }
          return names
        }
        const publicName = (_chat: string, jid: string) => {
          try { return publicNames.get(jidNormalizedUser(jid)) }
          catch { return undefined }
        }
        const syncedLabels: WhatsAppPublicLabels = {
          speakerName: (chat, key) => namesForChat(chat).get(key), mentionedName: publicName
        }
        const applySyncedNames = (store: HistoryStore, chat: string) => {
          if (appliedNameRevision.get(chat) === publicNameRevision) return
          store.applyPublicNames(chat, namesForChat(chat))
          appliedNameRevision.set(chat, publicNameRevision)
          if (appliedNameRevision.size > 128) appliedNameRevision.delete(appliedNameRevision.keys().next().value!)
        }
        directs.clear()
        const lifetime = new AbortController()
        let live: Live | undefined
        const preOpenKeys = new Set<string>()
        const liveEdits = new WhatsAppLiveEdits()
        const verifiedUser = () => {
          const user = socket.user, lid = verifiedContactLid(user)
          return lid && lid === verifiedContactLid(state.creds.me) && (lid === identity || (setup && !identity)) ? user : undefined
        }
        let finish!: (end: End) => void
        const ended = new Promise<End>(r => { finish = r })
        let settled = false, opened = false, pairing = false, saveFailed = false
        let saves = Promise.resolve()
        async function resolveGroupNames(store: HistoryStore, chat: string, linked: string) {
          applySyncedNames(store, chat)
          if (!groupJid(chat) || !socket.groupMetadata) return
          const unresolved = new Set(store.unresolvedSpeakers(chat))
          if (!unresolved.size) return
          let result = groupMetadataCache.get(chat)
          if (!result) {
            result = (async () => {
              let timer: ReturnType<typeof setTimeout> | undefined
              try {
                const metadata = await Promise.race([
                  socket.groupMetadata!(chat),
                  new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Group metadata timeout")), Math.min(2000, runtime.historyWaitMs)) })
                ])
                if (settled || verifiedContactLid(verifiedUser()) !== linked || metadata.id !== chat) return undefined
                return metadata
              } catch { return undefined }
              finally { if (timer) clearTimeout(timer) }
            })()
            groupMetadataCache.set(chat, result)
            if (groupMetadataCache.size > 128) groupMetadataCache.delete(groupMetadataCache.keys().next().value!)
          }
          const metadata = await result
          if (metadata) {
            const names = groupPublicNames(metadata, chat, publicNames)
            store.applyPublicNames(chat, new Map([...names].filter(([key]) => unresolved.has(key))))
          }
        }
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
            // Collect only labels carried by admitted native messages, before row order can matter.
            // The archive fallback is account-scoped and queried by exact room + verified speaker key.
            const batchLabels = new Map<string, string>()
            const labelKey = (chat: string, key: string) => `${chat}\0${key}`
            for (const candidate of batch) {
              const chat = candidate.key.remoteJid
              const direct = typeof chat === "string" && directJid(chat)
              const canonicalChat = direct ? directPeer(candidate.key) : chat
              const participantClaims = [candidate.key.participant, candidate.participant, candidate.key.participantAlt]
              if (!chat || !canonicalChat || !permits(canonicalChat, direct) ||
                  (direct && [chat, candidate.key.remoteJidAlt].some(isServiceJid)) || participantClaims.some(isServiceJid) ||
                  (all && !direct && candidate.key.fromMe === false && !participantClaims.some(jid => jid && directJid(jid))) ||
                  (preOpenKeys.size && candidate.key.id && preOpenKeys.has(memoryDigest(canonicalChat, candidate.key.id)))) continue
              // Never reopen the body of a replayed or withdrawn live original for presentation.
              if (!historical && candidate.key.id && liveEdits.hasOriginal(canonicalChat, candidate.key.id)) continue
              const parsed = makeWhatsAppParser(me, historical, direct ? canonicalChat : undefined)(candidate)
              if (parsed?.speakerKey && parsed.speakerName && batchLabels.size < 4096)
                batchLabels.set(labelKey(parsed.chatId, parsed.speakerKey), parsed.speakerName)
            }
            const labels: WhatsAppPublicLabels = {
              speakerName: (chat, key) => batchLabels.get(labelKey(chat, key)) ?? syncedLabels.speakerName(chat, key) ?? live?.store.speakerName(chat, key),
              mentionedName: (chat, jid) => {
                try { return batchLabels.get(labelKey(chat, participantTag(chat, jid))) ?? publicName(chat, jid) ?? live?.store.speakerName(chat, participantTag(chat, jid)) }
                catch { return undefined }
              }
            }
            for (const raw of batch) {
              const chat = raw.key.remoteJid
              const direct = typeof chat === "string" && directJid(chat)
              const canonicalChat = direct ? directPeer(raw.key) : chat
              if (!chat || !canonicalChat || !permits(canonicalChat, direct)) continue
              if (!historical) emitRoutingTrace(options.routingTrace, { stage: "native-ingress", outcome: "accepted", chatId: canonicalChat,
                threadId: canonicalChat, sourceId: typeof raw.key.id === "string" ? raw.key.id : undefined })
              // A wildcard is still a native peer policy; it is not permission for service endpoints.
              const participantClaims = [raw.key.participant, raw.participant, raw.key.participantAlt]
              if ((direct && [chat, raw.key.remoteJidAlt].some(isServiceJid)) || participantClaims.some(isServiceJid) ||
                  (all && !direct && raw.key.fromMe === false && !participantClaims.some(jid => jid && directJid(jid)))) continue
              if (preOpenKeys.size && raw.key.id && preOpenKeys.has(memoryDigest(canonicalChat, raw.key.id))) continue
              const tracked = (id: string) => isTrackedReply?.(canonicalChat, canonicalChat, id) === true
              if (!historical) {
                const edit = liveEdits.edit(raw, me, live.store, labels)
                if (edit) {
                  const event = edit.message
                  const author = envelopeIdentity(edit.quote, me)?.author
                  receipts.set(event, { live, raw: edit.quote, author, pending: false, revisionSource: true,
                    current: () => liveEdits.isCurrent(event), beginReply: () => liveEdits.beginReply(event) })
                  emitRoutingTrace(options.routingTrace, { stage: "normalized", outcome: "accepted", kind: "edit", chatId: event.chatId,
                    threadId: event.threadId, sourceId: event.id, parentId: event.replyToId })
                  emit(event)
                  continue
                }
              }
              if (!historical && raw.key.id && liveEdits.hasOriginal(canonicalChat, raw.key.id)) {
                emitRoutingTrace(options.routingTrace, { stage: "normalized", outcome: "filtered", chatId: canonicalChat, threadId: canonicalChat, sourceId: raw.key.id })
                continue
              }
              const message = makeWhatsAppParser(me, historical, direct ? canonicalChat : undefined, labels)(raw)
              if (message && !historical) emitRoutingTrace(options.routingTrace, { stage: "normalized", outcome: "accepted", chatId: message.chatId,
                threadId: message.threadId, sourceId: message.id, parentId: message.replyToId })
              if (!message || (message.isDirect && message.fromSelf)) {
                if (!historical) emitRoutingTrace(options.routingTrace, { stage: "normalized", outcome: "filtered", chatId: canonicalChat,
                  threadId: canonicalChat, sourceId: raw.key.id ?? undefined })
                continue
              }
              attribution.remember(message)
              const body = messageBody(message)
              const addressed = isNameAddress?.(message.text)
              const continuation = message.replyToId !== undefined && tracked(message.replyToId)
              if (message.fromSelf && live.store.hasId(message.chatId, message.id)) {
                if (!historical) emitRoutingTrace(options.routingTrace, { stage: "normalized", outcome: "filtered", chatId: message.chatId,
                  threadId: message.threadId, sourceId: message.id, parentId: message.replyToId })
                continue
              }
              // Ordinary account speech is live proof metadata only: it is neither emitted nor archived as body.
              if (message.fromSelf && !addressed && !continuation) {
                if (!historical) emitRoutingTrace(options.routingTrace, { stage: "normalized", outcome: "filtered", kind: "ordinary", chatId: message.chatId,
                  threadId: message.threadId, sourceId: message.id, parentId: message.replyToId })
                const author = envelopeIdentity(raw, me)?.author
                if (!message.historical && author) {
                  const sequence = live.store.nextSequence()
                  const event: ChatMessage = Object.freeze({ ...attribution.event(message), sequence, selfOrigin: "operator" })
                  if (!liveEdits.remember(event, author, raw.key, raw.message?.messageContextInfo?.messageSecret)) continue
                }
                continue
              }
              const interaction = message.fromSelf || isControlText(body) || addressed || continuation
              const pending = !interaction && message.isDirect && !message.historical && isNameAddress !== undefined
              const author = envelopeIdentity(raw, me)?.author
              const sequence = pending ? live.store.reserveDirect(message)
                : interaction ? live.store.reserveId(message.chatId, message.id, message.timestamp) : live.store.remember(message)
              if (sequence === undefined || message.historical) continue
              // Only now is a live account-sent request known not to be a reply we reserved.
              const event: ChatMessage = Object.freeze({ ...attribution.event(message), sequence, selfOrigin: message.fromSelf ? "operator" : undefined })
              receipts.set(event, { raw, live, pending, author, current: () => liveEdits.isCurrent(event), beginReply: () => liveEdits.beginReply(event) })
              if (!message.historical && author && !liveEdits.remember(event, author, raw.key, raw.message?.messageContextInfo?.messageSecret)) continue
              emit(event)
            }
          } catch { end({ kind: "fatal", reason: "Could not process WhatsApp history" }) }
        }
        const upsert = (e: BaileysEventMap["messages.upsert"]) => ingest(e.messages, e.type !== "notify" || e.requestId !== undefined)
        const sync = (e: BaileysEventMap["messaging-history.set"]) => {
          rememberPublicNames(e.contacts)
          ingest(e.messages, true)
        }
        const contactsUpsert = (e: BaileysEventMap["contacts.upsert"]) => rememberPublicNames(e)
        const contactsUpdate = (e: BaileysEventMap["contacts.update"]) => rememberPublicNames(e)
        const update = (e: BaileysEventMap["connection.update"]) => {
          if (settled) return
          if (e.connection === "close") {
            emitRoutingTrace(options.routingTrace, { stage: "native-connection", outcome: "disconnected" })
            const err = e.lastDisconnect?.error
            const code = err && "output" in err ? err.output.statusCode : undefined
            const reason = mode === "lookup" ? "WhatsApp metadata lookup disconnected." : fatalClose(code)
            end(reason ? { kind: "fatal", reason } : { kind: code === DisconnectReason.restartRequired ? "restart" : "retry" })
          } else if (e.connection === "open") {
            emitRoutingTrace(options.routingTrace, { stage: "native-connection", outcome: "connected" })
            if (opened) return
            opened = true
            const linked = verifiedContactLid(verifiedUser())
            if (!linked) {
              end({ kind: "fatal", reason: setup ? "WhatsApp setup did not confirm the linked account LID." : accountChanged })
              return
            }
            if (setup || credsDirty) persist(linked)
            if (setup) end({ kind: "stop" })
            else if (mode === "lookup") {
              const check = () => {
                signal.throwIfAborted(); lifetime.signal.throwIfAborted()
                if (settled || !lookup || verifiedContactLid(verifiedUser()) !== lookup.account) throw new Error(accountChanged)
              }
              const operation = AbortSignal.any([signal, lifetime.signal])
              void lookupContactLid(socket, lookup!.phone, lookup!.account, operation, check).then(peer => {
                check()
                directs.set(peer, "Verified WhatsApp peer")
                end({ kind: "stop" })
              }).catch(() => {
                if (!settled) end({ kind: "fatal", reason: "WhatsApp contact lookup failed. Check the number and retry; nothing was saved." })
              })
            } else if (mode === "list") {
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
              live = { socket, verifiedUser, store, signal: lifetime.signal, accountId: linked, accountKey: account!, accountDir, epoch: {}, applyPublicNames: chat => applySyncedNames(store!, chat), resolveGroupNames: chat => resolveGroupNames(store!, chat, linked) }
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
        const originalEmit = socket.ev.emit
        const interceptEmit = mode === "start" ? function<T extends keyof BaileysEventMap>(
          this: BaileysEventEmitter, event: T, arg: BaileysEventMap[T]
        ) {
          if (event === "messages.upsert") {
            // Evaluate live/history/request correlation before the SDK buffer can discard it.
            try { upsert(arg as BaileysEventMap["messages.upsert"]) } catch { /* Always preserve native SDK forwarding. */ }
          }
          return originalEmit.call(this, event, arg)
        } : undefined
        if (interceptEmit) socket.ev.emit = interceptEmit
        socket.ev.on("creds.update", credsUpdated)
        socket.ev.on("connection.update", update)
        if (mode === "start") {
          socket.ev.on("messaging-history.set", sync)
          socket.ev.on("contacts.upsert", contactsUpsert)
          socket.ev.on("contacts.update", contactsUpdate)
        }
        signal.addEventListener("abort", abort, { once: true })
        if (signal.aborted) abort()
        let outcome: End
        try { outcome = await ended } finally {
          active = undefined
          liveEdits.clear()
          signal.removeEventListener("abort", abort)
          if (interceptEmit && socket.ev.emit === interceptEmit) socket.ev.emit = originalEmit
          socket.ev.off("creds.update", credsUpdated)
          socket.ev.off("connection.update", update)
          socket.ev.off("messaging-history.set", sync)
          socket.ev.off("contacts.upsert", contactsUpsert)
          socket.ev.off("contacts.update", contactsUpdate)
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
    typing: request => Effect.suspend(() => {
      let stored: ReturnType<typeof receipt>
      try { stored = receipt(request) } catch { return Effect.void }
      if (!stored.current() || !stored.live.socket.sendPresenceUpdate) return Effect.void
      return Effect.tryPromise({ try: () => stored.live.socket.sendPresenceUpdate!("composing", request.chatId),
        catch: () => new Error("WhatsApp typing indicator unavailable") }).pipe(Effect.catch(() => Effect.void))
    }),
    setup: session("setup", () => {}).pipe(Effect.asVoid),
    listChats: session("list", () => {}).pipe(Effect.map(i => i.chats.filter(c => c.kind === "group").map(({ id, name }) => ({ id, name })))),
    discoverChats: session("list", () => {}),
    withSelection: chosen => makeWhatsAppDriver(options, overrides, chosen),
    listenOnly: onConnected => session("listen-only", () => {}, onConnected).pipe(Effect.asVoid),
    run: (emit, isTrackedReply, isNameAddress) => session("start", emit, undefined, isTrackedReply, isNameAddress).pipe(Effect.asVoid),
    quotedOriginal: request => Effect.try({ try: () => {
      const handle = receipt(request)
      if (!request.replyToId || request.threadId !== request.chatId) return undefined
      if (!handle.current()) return undefined
      if (!request.isDirect) handle.live.applyPublicNames(request.chatId)
      return handle.live.store.quotedOriginal(request)
    }, catch: () => new Error("WhatsApp quoted original unavailable") }),
    history: (request, query) => Effect.tryPromise({
      try: async signal => {
        const { raw, live } = receipt(request)
        if (!request.isDirect) await live.resolveGroupNames(request.chatId)
        const key = request.isDirect ? { ...raw.key, remoteJid: request.chatId } : raw.key
        const page = await readHistory(live.store, live.socket, request, key, query, AbortSignal.any([signal, live.signal]), runtime.historyWaitMs, () => { receipt(request) })
        receipt(request) // A backfill may have waited across a disconnect or account change.
        const aliases = request.isDirect ? new Map<string, string>() : await readGroupAliases(live.accountDir, live.accountKey, request.chatId)
        const messages = page.messages.map(message => message.speakerName || !message.speakerKey || !aliases.has(message.speakerKey) ? message : {
          ...message, speakerName: aliases.get(message.speakerKey)!, speaker: aliases.get(message.speakerKey)!
        })
        return { ...page, messages: attribution.window(messages) }
      }, catch: () => new Error("WhatsApp history unavailable")
    }),
    recordDirectOriginal: request => Effect.try({ try: () => {
      const handle = receipt(request)
      if (request.revision || !handle.current()) throw new Error("WhatsApp direct receipt expired.")
      if (!handle.pending || !request.isDirect) return
      if (!handle.live.store.confirmDirect(request)) throw new Error("WhatsApp direct receipt expired.")
      handle.pending = false
    }, catch: () => new Error("WhatsApp direct receipt expired.") }),
    formatSummary: formatWhatsAppSummary,
    confirmNoteAuthorAbsent: (request, author) => Effect.tryPromise({
      try: async () => {
        if (request.revision || !/^[0-9a-f]{64}$/u.test(author) || request.historical !== false || request.isDirect) return false
        const stored = receipt(request)
        if (stored.revisionSource || !stored.current() || !stored.author) return false
        const query = stored.live.socket.query
        if (!query) return false
        const response = await query.call(stored.live.socket, {
          tag: "iq", attrs: { type: "get", xmlns: "w:g2", to: request.chatId },
          content: [{ tag: "query", attrs: { request: "interactive" } }]
        }, 2000)
        if (request.revision || stored.revisionSource) return false
        const verified = receipt(request)
        if (verified !== stored || verified.revisionSource || !stored.current()) return false
        const roster = completeGroupRoster(response, request.chatId)
        if (!roster?.has(stored.live.accountId) || !roster.has(stored.author)) return false
        return ![...roster].some(lid => memoryDigest("author", stored.live.accountId, lid) === author)
      }, catch: () => new Error("WhatsApp membership proof unavailable")
    }).pipe(Effect.catch(() => Effect.succeed(false))),
    memoryIdentity: (request: ChatMessage): MemoryIdentity | undefined => {
      let stored: ReturnType<typeof receipt>
      try { stored = receipt(request) } catch { return }
      const { live, author: authorJid } = stored
      if (request.historical !== false || !authorJid) return
      const namespace = `whatsapp:${memoryDigest("namespace", live.accountId)}`
      return { namespace, author: memoryDigest("author", live.accountId, authorJid) }
    },
    ...makeWhatsAppReply(request => {
      const stored = receipt(request)
      return { raw: stored.raw, author: stored.author, current: stored.current, beginReply: stored.beginReply, live: stored.live }
    }, attribution)
  }
}
