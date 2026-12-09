import type { ChatMessage } from "../../../core/message.js"
import type { RawUpdate } from "./native.js"
import { directThreadOf, groupId, threadOf, userPeerId } from "./messages.js"

const MAX_SOURCES = 20_000, RETENTION_MS = 30 * 60_000
interface Version { readonly expires: number; latestPts: number; latestEditDate: number; replyStarted: boolean }
type SourceMetadata = Omit<ChatMessage, "text" | "textWithoutSelfMention" | "mentionsSelf">
interface Source { readonly metadata: SourceMetadata; readonly author: string; readonly pts: number; readonly version: Version }

/** Connection-local native edit proof. It stores source metadata only, never raw SDK messages or bodies. */
export class TelegramLiveEdits {
  private readonly sources = new Map<string, Source>()
  private readonly issued = new WeakMap<ChatMessage, Version>()
  private closed = false
  constructor(private readonly now: () => number = () => performance.now()) {}
  private key(chat: string, id: string) { return `${chat}\0${id}` }
  close() { this.closed = true; this.sources.clear() }
  isCurrent(message: ChatMessage) {
    if (this.closed) return false
    const v = this.issued.get(message)
    if (!v) return message.revision === undefined
    const source = this.sources.get(this.key(message.chatId, message.id))
    return source?.version === v && v.expires > this.now() && (message.revision ? v.latestPts === message.revision.sequence : v.latestPts === 0)
  }
  beginReply(message: ChatMessage) {
    if (!this.isCurrent(message)) return false
    const version = this.issued.get(message)
    if (!version) return message.revision === undefined
    if (message.revision && version.replyStarted) return false
    version.replyStarted = true
    return true
  }
  remember(message: ChatMessage, author: string, pts: number) {
    if (this.closed || !Number.isInteger(pts) || pts <= 0 || pts > 0x7fff_ffff) return false
    const key = this.key(message.chatId, message.id), old = this.sources.get(key)
    if (old) return old.author === author && old.metadata.timestamp === message.timestamp && old.metadata.threadId === message.threadId && old.metadata.replyToId === message.replyToId
    const version: Version = { expires: this.now() + RETENTION_MS, latestPts: 0, latestEditDate: 0, replyStarted: false }
    const { text: _text, textWithoutSelfMention: _withoutMention, mentionsSelf: _mentionsSelf, ...metadata } = message
    this.sources.set(key, { metadata, author, pts, version })
    this.issued.set(message, version)
    while (this.sources.size > MAX_SOURCES) this.sources.delete(this.sources.keys().next().value!)
    return true
  }
  edit(update: RawUpdate, author: string, classify: (update: RawUpdate) => { readonly authorized: boolean; readonly message?: ChatMessage }): ChatMessage | undefined {
    if (this.closed || update.missed !== false || !(update.className === "UpdateEditMessage" || update.className === "UpdateEditChannelMessage")) return
    const m = update.message
    if (!m || m.out || m.post || m.fwdFrom || m.viaBotId || m.fromScheduled ||
      !Number.isInteger(update.pts) || update.pts! <= 0 || update.pts! > 0x7fff_ffff) return
    const peer = m.peerId?.className === "PeerChat" ? `chat:${m.peerId.chatId}` : m.peerId?.className === "PeerUser" ? `user:${m.peerId.userId}` : `supergroup:${m.peerId?.channelId}`
    const key = this.key(peer, String(m.id))
    const source = this.sources.get(key)
    const editedAt = typeof m.editDate === "number" ? m.editDate * 1000 : NaN
    if (!source || source.version.expires <= this.now() || source.author !== author || update.pts! <= Math.max(source.pts, source.version.latestPts) ||
      m.id !== Number(source.metadata.id) || m.date * 1000 !== source.metadata.timestamp || !Number.isSafeInteger(m.editDate) || !Number.isSafeInteger(editedAt) || editedAt <= 0 ||
      editedAt > 8_640_000_000_000_000 || editedAt < source.metadata.timestamp || editedAt < source.version.latestEditDate) return
    const nativeChat = groupId(m.peerId), nativeDirect = userPeerId(m.peerId)
    const thread = nativeChat ? threadOf(nativeChat, m.replyTo) : nativeDirect ? directThreadOf(nativeDirect, m.id, m.replyTo) : undefined
    if (!thread || (nativeChat ?? nativeDirect) !== source.metadata.chatId || thread.threadId !== source.metadata.threadId ||
      thread.replyToId !== source.metadata.replyToId) return
    // A rejected identity/header is not an authorized empty-content cancellation.
    const content = classify(update)
    if (!content.authorized) return
    const body = content.message
    if (body && (body.chatId !== source.metadata.chatId || body.threadId !== source.metadata.threadId || body.replyToId !== source.metadata.replyToId ||
      body.id !== source.metadata.id || body.timestamp !== source.metadata.timestamp || body.isDirect !== source.metadata.isDirect)) return
    source.version.latestPts = update.pts!
    source.version.latestEditDate = editedAt
    const revision = Object.freeze({ sequence: update.pts!, editedAt })
    const message = Object.freeze({ ...source.metadata, text: body?.text ?? "", mentionsSelf: body?.mentionsSelf ?? false,
      ...(body?.textWithoutSelfMention === undefined ? {} : { textWithoutSelfMention: body.textWithoutSelfMention }), historical: false, revision })
    this.issued.set(message, source.version)
    return message
  }
}
