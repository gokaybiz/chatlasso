import { aesDecryptGCM, hmacSign, jidNormalizedUser, proto, type Contact, type WAMessage, type WAMessageKey } from "@whiskeysockets/baileys"
import { directJid } from "./config.js"
import type { ChatMessage } from "../../../core/bot.js"
import { envelopeIdentity, nativePhoneJid } from "./identity.js"
import { hasProtectedContent, makeWhatsAppParser, type WhatsAppPublicLabels } from "./messages.js"
import type { HistoryStore } from "./history.js"

const MAX_SOURCES = 4_096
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

const trustedAliases = (...values: readonly (string | null | undefined)[]) => [...new Set(values
  .filter((value): value is string => typeof value === "string" && directJid(value))
  .map(jidNormalizedUser))].slice(0, 5)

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
  readonly messageSecret?: Buffer
  readonly version: OriginalVersion
}

interface OriginalVersion { readonly expires: number; latestEditStamp: number; replyStarted: boolean }

/** Connection-local native-key metadata, never raw message objects or original bodies. */

export class WhatsAppLiveEdits {
  private readonly originals = new Map<string, Original>()
  private readonly issued = new WeakMap<ChatMessage, OriginalVersion>()
  private closed = false
  constructor(private readonly now: () => number = () => performance.now()) {}

  clear() {
    this.closed = true
    for (const source of this.originals.values()) source.messageSecret?.fill(0)
    this.originals.clear()
  }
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

  remember(message: ChatMessage, author: string, nativeKey: WAMessageKey, messageSecret?: Uint8Array | null) {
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
      ...(messageSecret instanceof Uint8Array && messageSecret.byteLength === 32 ? { messageSecret: Buffer.from(messageSecret) } : {}),
      version: { expires: this.now() + RETENTION_MS, latestEditStamp: 0, replyStarted: false }
    })
    this.issued.set(message, this.originals.get(key)!.version)
    while (this.originals.size > MAX_SOURCES) {
      const oldest = this.originals.values().next().value as Original | undefined
      oldest?.messageSecret?.fill(0)
      this.originals.delete(this.originals.keys().next().value!)
    }
    return true
  }

  /** Outer wrappers expose protocol headers; replacement content requires authenticated live-source proof. */
  edit(raw: WAMessage, me: Contact, store: HistoryStore, labels?: WhatsAppPublicLabels): { readonly message: ChatMessage; readonly quote: WAMessage } | undefined {
    if (this.closed) return
    const outer = envelopeIdentity(raw, me)
    if (!outer || (outer.chat !== raw.key.remoteJid && !outer.direct)) return
    const secretEdit = raw.message?.secretEncryptedMessage
    const protocolCandidate = secretEdit ? undefined : editProtocol(raw.message)
    if (secretEdit && (raw.key.isViewOnce || Object.keys(raw.message ?? {}).some(key => key !== "secretEncryptedMessage" && key !== "messageContextInfo"))) return
    const pm = protocolCandidate?.protocol
    if (protocolCandidate?.malformed) return
    const targetKey = secretEdit?.targetMessageKey ?? pm?.key
    const targetId = targetKey?.id
    if (typeof targetId !== "string" || !targetId.trim()) return
    const source = this.originals.get(this.key(outer.chat, targetId))
    if (!source || source.version.expires <= this.now() || source.chat !== outer.chat || source.author !== outer.author || source.fromSelf !== raw.key.fromMe || source.direct !== outer.direct) {
      if (source && source.version.expires <= this.now()) source.messageSecret?.fill(0)
      return
    }
    let candidate = protocolCandidate
    let editedAt: number
    if (secretEdit) {
      const targetRemote = targetKey?.remoteJid
      const ownAliases = trustedAliases(me.id, me.lid, nativePhoneJid(me.phoneNumber))
      const peerAliases = !source.fromSelf && source.direct
        ? trustedAliases(source.author, source.nativeKey.remoteJid, source.nativeKey.remoteJidAlt) : []
      const trustedCreators = trustedAliases(source.author, source.nativeKey.participant, source.nativeKey.participantAlt,
        ...peerAliases, ...(source.fromSelf ? ownAliases : []))
      const targetAliases = [...trustedCreators, ...peerAliases, ...(targetKey?.fromMe ? ownAliases : [])]
      if (targetRemote != null && (source.direct
        ? !targetAliases.includes(jidNormalizedUser(targetRemote))
        : targetRemote !== source.chat)) return
      const participant = targetKey?.participant
      if (participant != null && !trustedCreators.includes(jidNormalizedUser(participant))) return
      const secret = source.messageSecret
      if (!secret || secret.byteLength !== 32 || secretEdit.secretEncType !== proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT) return
      const iv = secretEdit.encIv
      if (!(iv instanceof Uint8Array) || iv.byteLength !== 12) return
      const encrypted = secretEdit.encPayload
      if (!(encrypted instanceof Uint8Array) || encrypted.byteLength < 16) return
      // The outer proof already binds the editor to the original author; only that stored identity's aliases may enter the KDF.
      const actorClaims = trustedCreators
      let plaintext: Buffer | undefined, key: Buffer | undefined
      try {
        search: for (const creator of trustedCreators) for (const editor of actorClaims) {
          const info = Buffer.from(`${targetId}${creator}${editor}Message Edit`, "utf8")
          const prk = hmacSign(secret, Buffer.alloc(32))
          key = hmacSign(Buffer.concat([info, Buffer.from([1])]), prk)
          prk.fill(0)
          try { plaintext = aesDecryptGCM(Buffer.from(encrypted), key, Buffer.from(iv), Buffer.alloc(0)); break search }
          catch { key.fill(0); key = undefined }
        }
        if (!plaintext) return
        const decoded = proto.Message.decode(plaintext)
        const inner = decoded.protocolMessage
        const innerKey = inner?.key
        if (!inner || inner.type !== proto.Message.ProtocolMessage.Type.MESSAGE_EDIT || !inner.editedMessage || (innerKey?.id != null && innerKey.id !== targetId)) return
        const innerRemote = innerKey?.remoteJid
        if (innerRemote != null && (source.direct
          ? ![...trustedCreators, ...peerAliases, ...(innerKey?.fromMe ? ownAliases : [])].includes(jidNormalizedUser(innerRemote))
          : innerRemote !== source.chat)) return
        const innerParticipant = innerKey?.participant
        if (innerParticipant != null && !trustedCreators.includes(jidNormalizedUser(innerParticipant))) return
        editedAt = Number(inner.timestampMs)
        candidate = { protocol: inner, protected: false, malformed: false }
      } catch { return }
      finally { key?.fill(0) }
    } else {
      if (!pm || !candidate) return
      editedAt = Number(pm.timestampMs)
    }
    if (!Number.isSafeInteger(editedAt) || editedAt <= 0 || editedAt > 8_640_000_000_000_000 ||
      editedAt < source.timestamp || editedAt <= source.version.latestEditStamp) return

    // Actor, scope and freshness authorize this container; protected subtrees remain unopened.
    const activeProtocol = candidate?.protocol
    if (!activeProtocol) return
    const editedMessage = raw.key.isViewOnce || candidate?.protected ? undefined : activeProtocol.editedMessage
    const protectedPayload = editedMessage && hasProtectedContent(editedMessage)
    const wrapped = {
      ...raw,
      key: { ...raw.key, id: source.id },
      messageTimestamp: Math.floor(source.timestamp / 1000),
      message: editedMessage
    } as WAMessage
    const parsed = protectedPayload ? undefined : makeWhatsAppParser(me, false, source.direct ? source.chat : undefined, labels)(wrapped)
    if (parsed?.replyToId && parsed.replyToId !== source.parent) return
    source.version.latestEditStamp = editedAt
    store.invalidateOriginal({
      chatId: source.chat, threadId: source.chat, id: source.id, timestamp: source.timestamp,
      sequence: source.sequence, speaker: source.speaker, speakerKey: source.speakerKey,
      speakerName: source.speakerName, text: "", fromSelf: source.fromSelf, isDirect: source.direct,
      mentionsSelf: false, historical: false
    })
    const revision = Object.freeze({ sequence: editedAt, editedAt })
    const speakerName = source.speakerName ?? (source.speakerKey ? labels?.speakerName(source.chat, source.speakerKey) : undefined) ?? null
    const message = Object.freeze({
      chatId: source.chat, threadId: source.chat, id: source.id, timestamp: source.timestamp,
      sequence: source.sequence, ...(source.parent ? { replyToId: source.parent } : {}),
      speaker: speakerName ?? source.speaker,
      speakerKey: source.speakerKey,
      speakerName,
      ...(source.senderHash ? { senderHash: source.senderHash } : {}),
      text: parsed?.text ?? "", fromSelf: source.fromSelf, isDirect: source.direct,
      mentionsSelf: parsed?.mentionsSelf ?? false,
      ...(parsed?.textWithoutSelfMention !== undefined ? { textWithoutSelfMention: parsed.textWithoutSelfMention } : {}),
      ...(parsed?.mentionedSpeakerKeys?.length === 1 ? { mentionedSpeakerKeys: parsed.mentionedSpeakerKeys } : {}),
      historical: false, selfOrigin: source.fromSelf ? "operator" as const : undefined, revision
    })
    this.issued.set(message, source.version)
    return { message, quote: { key: { ...source.nativeKey }, participant: source.nativeKey.participant ?? source.author,
      messageTimestamp: Math.floor(source.timestamp / 1000), message: parsed ? editedMessage : { conversation: "" } } }
  }
}
