import { Effect } from "effect"
import type { ChatMessage } from "../../../core/message.js"
import { makeReplyReceipt, type ReplyReceipt } from "../../../core/ports/capabilities.js"
import type { NativeEditOps, NativeMessage, Send } from "./native.js"
import { sendReplyNative, replyChunks, replyMarker, validateReplyTarget } from "./delivery.js"

const TTL = 30 * 60_000, CAPACITY = 128
class SupersededBeforeDispatch extends Error {}
interface Frame {
  readonly account: string
  readonly author: string
  readonly source: string
  readonly epoch: AbortSignal
  readonly expires: number
  readonly ids: number[]
  version: number
  busy: boolean
  revoked: boolean
  uncertain: boolean
}
interface Context {
  readonly native: NativeMessage
  readonly message: ChatMessage
  readonly author: string
  readonly account: string
  readonly ops?: NativeEditOps
  readonly send: Send
  current(): boolean
  snapshot(): boolean
  beginReply(): boolean
  markSent(message: ChatMessage, id: number): void
}
const binding = (m: ChatMessage, author: string) => JSON.stringify([
  m.chatId, m.threadId, m.id, m.timestamp, m.sequence, m.replyToId ?? null, m.isDirect, m.fromSelf, author
])

/** Session-private whole-response ownership. Tokens expose neither native IDs nor SDK objects. */
export class TelegramOwnedReplies {
  private readonly tokens = new WeakMap<ReplyReceipt, Frame>()
  private readonly completed = new Set<Frame>()
  private readonly epochListeners = new WeakSet<AbortSignal>()
  private closed = false
  constructor(private readonly now: () => number = () => performance.now()) {}
  private retire(frame: Frame) { this.completed.delete(frame); frame.revoked = true }
  private bindEpoch(epoch: AbortSignal) {
    if (this.epochListeners.has(epoch)) return
    this.epochListeners.add(epoch)
    const revoke = () => { for (const frame of this.completed) if (frame.epoch === epoch) this.retire(frame) }
    epoch.addEventListener("abort", revoke, { once: true })
    if (epoch.aborted) revoke()
  }
  private retain(frame: Frame) {
    if (this.closed || frame.revoked || frame.expires <= this.now() || frame.epoch.aborted) { this.retire(frame); return }
    this.completed.delete(frame); this.completed.add(frame)
    while (this.completed.size > CAPACITY) this.retire(this.completed.values().next().value!)
  }
  close() { this.closed = true; for (const frame of this.completed) this.retire(frame) }
  private available(context: Context, frame: Frame) {
    return !this.closed && !frame.revoked && !frame.uncertain && frame.expires > this.now() && !frame.epoch.aborted && context.current() &&
      frame.account === context.account && frame.author === context.author && frame.epoch === context.ops?.lifetime &&
      frame.source === binding(context.message, context.author)
  }
  private confirm(context: Context, frame: Frame, id: string) {
    const parsed = Number(id)
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || frame.ids.includes(parsed)) {
      frame.uncertain = true
      throw new Error("Invalid Telegram part ID")
    }
    frame.ids.push(parsed)
    try {
      if (!context.snapshot()) throw new Error("Telegram delivery receipt expired")
      context.markSent(context.message, parsed)
    } catch (error) { frame.uncertain = true; throw error }
  }
  reply(context: Context, text: string, onId?: (id: string) => void, onReceipt?: (r: ReplyReceipt) => void) {
    return Effect.tryPromise({ try: async () => {
      if (this.closed || !context.current() || !context.beginReply()) throw new Error("Telegram source is superseded")
      validateReplyTarget(context.native, text, context.message)
      const beforePart = () => { if (!context.current()) throw new SupersededBeforeDispatch() }
      if (!context.ops) {
        return sendReplyNative(context.native, context.send, text, context.message, onId, id => {
          if (!context.snapshot()) throw new Error("Telegram delivery receipt expired")
          context.markSent(context.message, Number(id))
        }, beforePart)
      }
      const token = makeReplyReceipt()
      const frame: Frame = { account: context.account, author: context.author, source: binding(context.message, context.author),
        epoch: context.ops.lifetime, expires: this.now() + TTL, ids: [], version: context.message.revision?.sequence ?? 0,
        busy: true, revoked: false, uncertain: false }
      this.tokens.set(token, frame); this.bindEpoch(frame.epoch)
      try {
        onReceipt?.(token)
        await sendReplyNative(context.native, context.send, text, context.message, id => {
          if (!this.closed && !frame.revoked && !frame.epoch.aborted) onId?.(id)
        }, id => this.confirm(context, frame, id), beforePart)
      } catch (error) {
        // A stopped, never-dispatched tail is known missing; a failed send may have an unknown ID.
        if (!(error instanceof SupersededBeforeDispatch) && frame.ids.length < Array.from(replyChunks(text)).length) frame.uncertain = true
        throw error
      } finally { frame.busy = false; this.retain(frame) }
    }, catch: () => new Error("Telegram reply unavailable") })
  }
  edit(context: Context, text: string, token: ReplyReceipt, onId?: (id: string) => void) {
    return Effect.tryPromise({ try: async () => {
      const frame = this.tokens.get(token)
      if (!frame || !this.available(context, frame) || frame.busy || !context.message.revision ||
          context.message.revision.sequence <= frame.version || !context.ops || !text.trim())
        throw new Error("Telegram owned reply unavailable")
      frame.busy = true; this.completed.delete(frame); frame.version = context.message.revision.sequence
      try {
        const parts = Array.from(replyChunks(text)), peer = context.native.peerId
        if (!peer) throw new Error("Telegram edit peer unavailable")
        const common = { formattingEntities: [] as [], linkPreview: false as const }
        const retained = Math.min(parts.length, frame.ids.length)
        for (let i = 0; i < retained; i++) {
          if (!this.available(context, frame)) throw new SupersededBeforeDispatch()
          await context.ops.edit(peer, { message: frame.ids[i]!, text: replyMarker + parts[i]!, ...common })
          if (!context.snapshot()) throw new Error("Telegram delivery receipt expired")
        }
        if (parts.length < frame.ids.length) {
          if (!this.available(context, frame)) throw new SupersededBeforeDispatch()
          try { await context.ops.remove(peer, frame.ids.slice(parts.length)) }
          catch (error) { frame.uncertain = true; throw error }
          frame.ids.splice(parts.length)
          if (!context.snapshot()) throw new Error("Telegram delivery receipt expired")
        } else {
          for (let i = frame.ids.length; i < parts.length; i++) {
            if (!this.available(context, frame)) throw new SupersededBeforeDispatch()
            try {
              await sendReplyNative(context.native, context.send, parts[i]!, context.message, undefined,
                id => this.confirm(context, frame, id), () => { if (!this.available(context, frame)) throw new SupersededBeforeDispatch() })
            } catch (error) {
              if (!(error instanceof SupersededBeforeDispatch)) frame.uncertain = true
              throw error
            }
          }
        }
        // Currentness may have changed during the last dispatched call; the core confirms only its latest generation.
        if (!frame.epoch.aborted && !frame.revoked && !this.closed) onId?.(String(frame.ids.at(-1)!))
      } finally { frame.busy = false; this.retain(frame) }
    }, catch: () => new Error("Telegram owned reply edit unavailable") })
  }
}
