import { proto, type Contact, type WAMessage, type WAMessageKey } from "@whiskeysockets/baileys"
import type { ChatMessage } from "../../../core/bot.js"
import { envelopeIdentity } from "./identity.js"
import { hasProtectedContent, makeWhatsAppParser } from "./messages.js"
import type { HistoryStore } from "./history.js"

const MAX_SOURCES = 20_000
const RETENTION_MS = 30 * 60_000
const MAX_EDIT_WRAPPERS = 5

type EditProtocol = NonNullable<NonNullable<WAMessage["message"]>["protocolMessage"]>

/** Finds only MESSAGE_EDIT protocol containers inside Baileys editedMessage.message wrappers. */
function editProtocol(message: WAMessage["message"]): { readonly protocol?: EditProtocol; readonly protected: boolean; readonly malformed: boolean } {
  let current = message
  let protectedPayload = false
  for (let depth = 0; current && depth <= MAX_EDIT_WRAPPERS; depth++) {
    protectedPayload ||= hasProtectedContent(current)
    const candidate = current.protocolMessage
    const nested = current.editedMessage
    if (candidate) {
      if (nested) return { protected: protectedPayload, malformed: true }
      return { ...(candidate.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && { protocol: candidate }),
        protected: protectedPayload, malformed: false }
    }
    if (!nested) break
    if (depth === MAX_EDIT_WRAPPERS || !nested.message) return { protected: protectedPayload, malformed: true }
    current = nested.message
  }
  return { protected: protectedPayload, malformed: false }
}

interface Original {
  readonly chat: string
  readonly id: string
  readonly author: string
  readonly fromSelf: boolean
  readonly timestamp: number
  readonly sequence: number
  readonly parent?: string
  readonly speakerKey?: string | null
  readonly speakerName?: string | null
  readonly speaker: string
  readonly senderHash?: string
  readonly direct: boolean
  readonly nativeKey: WAMessageKey
  readonly version: OriginalVersion
}

interface OriginalVersion { readonly expires: number; latestEditStamp: number; replyStarted: boolean }

/** Connection-local native-key metadata, never raw message objects or original bodies. */

export class WhatsAppLiveEdits {
  private readonly originals = new Map<string, Original>()
  private readonly issued = new WeakMap<ChatMessage, OriginalVersion>()
  private closed = false
  constructor(private readonly now: () => number = () => performance.now()) {}

  clear() { this.closed = true; this.originals.clear() }
  private key(chat: string, id: string) { return `${chat}\0${id}` }

  /** A known issued request remains bound to its live source even after lookup-cache eviction. */
  isCurrent(request: ChatMessage) {
    if (this.closed) return false
    const version = this.issued.get(request)
    if (!version) return request.revision === undefined
    return request.revision ? version.expires > this.now() && version.latestEditStamp === request.revision.editedAt &&
      request.revision.sequence === request.revision.editedAt : version.latestEditStamp === 0
  }

  /** Expired entries stay inert until capacity eviction, so replay cannot restart their lifetime. */
  hasOriginal(chat: string, id: string) { return this.originals.has(this.key(chat, id)) }

  /** A revised request can never open a new plain send after its owned receipt was lost. */
  beginReply(request: ChatMessage) {
    if (!this.isCurrent(request)) return false
    const version = this.issued.get(request)
    if (!version) return request.revision === undefined
    if (request.revision && version.replyStarted) return false
    version.replyStarted = true
    return true
  }

  remember(message: ChatMessage, author: string, nativeKey: WAMessageKey) {
    if (this.closed) return false
    const key = this.key(message.chatId, message.id)
    const known = this.originals.get(key)
    if (known) {
      // Notifications may be replayed, but may not refresh the cutoff or rewrite issued metadata.
      const matches = known.author === author && known.fromSelf === message.fromSelf && known.timestamp === message.timestamp &&
        known.sequence === message.sequence && known.parent === message.replyToId && known.direct === message.isDirect &&
        known.speakerKey === message.speakerKey && known.nativeKey.id === nativeKey.id && known.nativeKey.remoteJid === nativeKey.remoteJid
      if (matches) this.issued.set(message, known.version)
      return matches
    }
    this.originals.set(key, {
      chat: message.chatId, id: message.id, author, fromSelf: message.fromSelf,
      timestamp: message.timestamp, sequence: message.sequence!, parent: message.replyToId,
      speakerKey: message.speakerKey, speakerName: message.speakerName, speaker: message.speaker,
      senderHash: message.senderHash, direct: message.isDirect,
      nativeKey: Object.freeze({ ...nativeKey }),
      version: { expires: this.now() + RETENTION_MS, latestEditStamp: 0, replyStarted: false }
    })
    this.issued.set(message, this.originals.get(key)!.version)
    while (this.originals.size > MAX_SOURCES) this.originals.delete(this.originals.keys().next().value!)
    return true
  }

  /** Outer wrappers expose protocol headers; replacement content requires authenticated live-source proof. */
  edit(raw: WAMessage, me: Contact, store: HistoryStore): { readonly message: ChatMessage; readonly quote: WAMessage } | undefined {
    if (this.closed) return
    const outer = envelopeIdentity(raw, me)
    if (!outer || (outer.chat !== raw.key.remoteJid && !outer.direct)) return
    const candidate = editProtocol(raw.message)
    const pm = candidate.protocol
    if (candidate.malformed || !pm) return
    const targetId = pm.key?.id
    if (typeof targetId !== "string" || !targetId.trim()) return
    const source = this.originals.get(this.key(outer.chat, targetId))
    if (!source || source.version.expires <= this.now() || source.chat !== outer.chat || source.author !== outer.author || source.fromSelf !== raw.key.fromMe || source.direct !== outer.direct) return
    const editedAt = Number(pm.timestampMs)
    if (!Number.isSafeInteger(editedAt) || editedAt <= 0 || editedAt > 8_640_000_000_000_000 ||
      editedAt < source.timestamp || editedAt <= source.version.latestEditStamp) return

    // Actor, scope and freshness authorize this container; protected subtrees remain unopened.
    const editedMessage = raw.key.isViewOnce || candidate.protected ? undefined : pm.editedMessage
    const protectedPayload = editedMessage && hasProtectedContent(editedMessage)
    const wrapped = {
      ...raw,
      key: { ...raw.key, id: source.id },
      messageTimestamp: Math.floor(source.timestamp / 1000),
      message: editedMessage
    } as WAMessage
    const parsed = protectedPayload ? undefined : makeWhatsAppParser(me, false, source.direct ? source.chat : undefined)(wrapped)
    if (parsed?.replyToId && parsed.replyToId !== source.parent) return
    source.version.latestEditStamp = editedAt
    store.invalidateOriginal({
      chatId: source.chat, threadId: source.chat, id: source.id, timestamp: source.timestamp,
      sequence: source.sequence, speaker: source.speaker, speakerKey: source.speakerKey,
      speakerName: source.speakerName, text: "", fromSelf: source.fromSelf, isDirect: source.direct,
      mentionsSelf: false, historical: false
    })
    const revision = Object.freeze({ sequence: editedAt, editedAt })
    const message = Object.freeze({
      chatId: source.chat, threadId: source.chat, id: source.id, timestamp: source.timestamp,
      sequence: source.sequence, ...(source.parent ? { replyToId: source.parent } : {}),
      speaker: source.speaker, speakerKey: source.speakerKey, speakerName: source.speakerName,
      ...(source.senderHash ? { senderHash: source.senderHash } : {}),
      text: parsed?.text ?? "", fromSelf: source.fromSelf, isDirect: source.direct,
      mentionsSelf: parsed?.mentionsSelf ?? false,
      ...(parsed?.textWithoutSelfMention !== undefined ? { textWithoutSelfMention: parsed.textWithoutSelfMention } : {}),
      historical: false, selfOrigin: source.fromSelf ? "operator" as const : undefined, revision
    })
    this.issued.set(message, source.version)
    return { message, quote: { key: { ...source.nativeKey }, participant: source.nativeKey.participant ?? source.author,
      messageTimestamp: Math.floor(source.timestamp / 1000), message: parsed ? editedMessage : { conversation: "" } } }
  }
}
