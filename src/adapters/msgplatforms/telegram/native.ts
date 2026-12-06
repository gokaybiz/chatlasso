import type { Effect } from "effect"
import type { Credentials } from "./config.js"

// The small part of teleproto 1.236.0 used at the optional SDK boundary. TL longs are big-integer values.
export interface Peer { readonly className: string; readonly userId?: unknown; readonly chatId?: unknown; readonly channelId?: unknown }
export interface Entity {
  readonly className: string; readonly id?: unknown; readonly bot?: boolean; readonly megagroup?: boolean; readonly broadcast?: boolean
  readonly firstName?: string; readonly lastName?: string
}
export interface ReplyHeader {
  readonly className: string; readonly forumTopic?: boolean; readonly replyToMsgId?: number; readonly replyToTopId?: number
  readonly replyToPeerId?: Peer; readonly replyToScheduled?: boolean
}
export interface NativeMessage {
  readonly className: string; readonly id: number; readonly date: number; readonly message?: string
  readonly peerId?: Peer; readonly fromId?: Peer; readonly sender?: Entity; readonly chat?: Entity
  readonly replyTo?: ReplyHeader; readonly post?: boolean; readonly out?: boolean; readonly fwdFrom?: unknown; readonly viaBotId?: unknown
  readonly noforwards?: boolean; readonly ttlPeriod?: number
}
export interface RawUpdate { readonly className: string; readonly missed?: boolean; readonly message?: NativeMessage }
export interface SendParams { readonly message: string; readonly replyTo: number; readonly topMsgId?: number; readonly formattingEntities: []; readonly linkPreview: false }
export type Send = (peer: Peer, params: SendParams) => Promise<NativeMessage | undefined>
export interface Handlers {
  /** Only after bot login and matching getMe().id. */
  readonly ready: (account: string) => void
  /** Absent in passive mode: don't even register a message callback. */
  readonly receive?: (update: RawUpdate, send: Send) => void
}
export type ServeTelegram = (auth: Credentials, handlers: Handlers) => Effect.Effect<void, Error>
