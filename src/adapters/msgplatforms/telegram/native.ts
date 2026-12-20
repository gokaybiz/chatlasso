import type { Effect } from "effect"
import type { Credentials } from "./config.js"
import type { TelegramProfile } from "./profile.js"
import type { UserAuthParams } from "teleproto/client/methods/auth.js"

// The small part of teleproto 1.236.0 used at the optional SDK boundary. TL longs are big-integer values.
export interface Peer { readonly className: string; readonly userId?: unknown; readonly chatId?: unknown; readonly channelId?: unknown }
export interface Entity {
  readonly className: string; readonly id?: unknown; readonly bot?: boolean; readonly deleted?: boolean; readonly megagroup?: boolean; readonly broadcast?: boolean
  readonly firstName?: string; readonly lastName?: string; readonly title?: string; readonly left?: boolean; readonly deactivated?: boolean
  readonly self?: boolean; readonly support?: boolean; readonly migratedTo?: unknown; readonly forum?: boolean; readonly noforwards?: boolean
}
export interface Dialog { readonly entity?: Entity; readonly isGroup?: boolean }
export interface ReplyHeader {
  readonly className: string; readonly forumTopic?: boolean; readonly replyToMsgId?: number; readonly replyToTopId?: number
  readonly replyToPeerId?: Peer; readonly replyToScheduled?: boolean
}
/** Structural view of an SDK message entity. Keep the actual TL instance when quoting its original range. */
export interface MessageEntity { readonly className: string; readonly offset: number; readonly length: number }
export interface NativeMessage {
  readonly className: string; readonly id: number; readonly date: number; readonly message?: string
  readonly peerId?: Peer; readonly fromId?: Peer; readonly sender?: Entity; readonly chat?: Entity
  readonly replyTo?: ReplyHeader; readonly post?: boolean; readonly out?: boolean; readonly fwdFrom?: unknown; readonly viaBotId?: unknown
  readonly editDate?: number; readonly fromScheduled?: boolean; readonly noforwards?: boolean; readonly ttlPeriod?: number; readonly entities?: readonly MessageEntity[]
}
export interface RawUpdate { readonly className: string; readonly missed?: boolean; readonly message?: NativeMessage; readonly pts?: number; readonly ptsCount?: number }
export interface SendParams {
  readonly message: string; readonly replyTo: number; readonly topMsgId?: number
  readonly quoteText?: string; readonly quoteOffset?: 0; readonly quoteEntities?: readonly MessageEntity[]
  readonly formattingEntities: []; readonly linkPreview: false
}
export type Send = (peer: Peer, params: SendParams) => Promise<NativeMessage | undefined>
export interface NativeEditParams { readonly message: number; readonly text: string; readonly formattingEntities: []; readonly linkPreview: false }
export interface NativeEditOps {
  readonly lifetime: AbortSignal
  edit(peer: Peer, params: NativeEditParams): Promise<NativeMessage | { readonly unchanged: true }>
  remove(peer: Peer, ids: readonly number[]): Promise<void>
}
export interface TelegramClient {
  start(params: UserAuthParams): Promise<void>
  connect(): Promise<boolean>
  isUserAuthorized(): Promise<boolean>
  getMe(): Promise<Entity>
  iterDialogs(params: { ignoreMigrated: true }): AsyncIterable<Dialog>
  getInputEntity(entity: Peer | bigint): Promise<Peer>
  iterMessages(entity: Peer, params: { limit: number; offsetId: number; offsetDate?: number; fromUser?: Peer; topMsgId?: number }): AsyncIterable<NativeMessage>
  readonly session: { save(): string }
  readonly sendMessage: Send
  setTyping?(peer: Peer, topMsgId?: number): Promise<void>
  editMessage?(peer: Peer, params: NativeEditParams): Promise<NativeMessage>
  deleteMessages?(peer: Peer, ids: number[], options: { revoke: true }): Promise<readonly unknown[]>
  destroy(): Promise<void>
  updates: {
    on(names: ["newMessage", "newChannelMessage"], handler: (update: RawUpdate) => void): () => void
    on(names: ["editMessage", "editChannelMessage"], handler: (update: RawUpdate) => void): () => void
    on(name: "connectionState", handler: (update: { readonly state: number }) => void): () => void
  }
}
/** The transport binds each page reader to one verified connection and one actual incoming peer/topic. */
export interface HistoryReader {
  readonly lifetime: AbortSignal
  verify(): Promise<void>
  page(author: string | undefined, offsetId: number, limit: number, until: number | undefined, signal: AbortSignal): Promise<readonly NativeMessage[]>
}
export interface Handlers {
  readonly ready: (account: string) => void
  /** Absent in passive mode: don't even register a message callback. */
  readonly receive?: (update: RawUpdate, send: Send, history?: HistoryReader, nativeEditOps?: NativeEditOps, typing?: (peer: Peer, topMsgId?: number) => Promise<void>) => void
}
export type ServeTelegram = (auth: Credentials, profile: TelegramProfile, handlers: Handlers) => Effect.Effect<void, Error>
