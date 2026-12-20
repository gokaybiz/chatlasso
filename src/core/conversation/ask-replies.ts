import { Effect, Exit } from "effect"
import type { ChatDriver, ReplyReceipt } from "../ports/capabilities.js"
import type { ChatMessage } from "../message.js"
import { senderHashOf } from "../evidence/sender-privacy.js"
import { emitRoutingTrace, type RoutingTrace } from "../ports/routing-trace.js"

export interface OwnedReplyContext {
  readonly id: string
  readonly replyToId: string
  readonly text: string
  readonly timestamp: number
  readonly ordinal: number
  readonly initiator: { readonly id: string; readonly speaker: string; readonly text: string; readonly timestamp: number; readonly replyToId?: string;
    /** Internal attribution metadata, projected only to a packet-local reference when unnamed. */
    readonly speakerKey?: string; readonly senderHash?: string; readonly unnamed?: true }
  readonly expires: number
  readonly chatId: string
  readonly threadId: string
}
import type { HistoryWindow, QuotedNeighborhood } from "./windows.js"
import type { ActivitySnapshot } from "../evidence/activity-reference.js"
import type { StoredTurn } from "./dialogue.js"
import type { SummarySlot } from "../summary/scope.js"
import type { QuotedSubject } from "../interaction/quoted-task.js"
import type { WeatherPlace } from "../ports/weather.js"
import type { WeatherPlan } from "../weather/plan.js"

export interface QuotedContext { readonly request: ChatMessage; readonly source: ChatMessage; readonly subject: QuotedSubject }
export interface WeatherContext {
  readonly kind: "weather"
  readonly query: string
  readonly goal: string
  readonly requestPlan: WeatherPlan
  readonly language: string
  readonly place?: WeatherPlace
  readonly candidates?: readonly WeatherPlace[]
  readonly countryCode?: string
}
export type AskOrigin =
  | { readonly kind: "grounded"; readonly root: ChatMessage; readonly question: string; readonly window: HistoryWindow; readonly language: string; readonly turns: readonly StoredTurn[]; readonly activity?: ActivitySnapshot; readonly neighborhood?: QuotedNeighborhood; readonly quoted?: QuotedContext }
  | { readonly kind: "standalone"; readonly pendingCalculation?: import("../calculation.js").CalculationParent; readonly language: string; readonly turns: readonly StoredTurn[]; readonly quoted?: QuotedContext }
type SummaryPrompt = { readonly kind: "summary-scope"; readonly root: ChatMessage; readonly slot: SummarySlot; readonly language: string }
interface Receipt {
  readonly key: string
  readonly source: string
  readonly expires: number
  state: "reserved" | "delivered" | "consumed"
  consumedBySource?: string
}
interface Response {
  readonly expires: number
  busy: boolean
  receipt?: ReplyReceipt
  target?: ReplyTarget
  lastId?: string
  owned?: OwnedReplyContext
}
export type ReplyTarget = (AskOrigin | WeatherContext | SummaryPrompt | { readonly kind: "conversation" }) & Receipt
const keyOf = (chat: string, thread: string, id: string) => JSON.stringify([chat, thread, id])
const sourceOf = (m: ChatMessage) => JSON.stringify([m.chatId, m.threadId, m.id, m.isDirect, m.speakerKey ?? null])
const RETENTION_MS = 30 * 60_000

/** Only native IDs reserved by this run can become confirmed continuation targets. */
export class AskReplies {
  private readonly targets = new Map<string, ReplyTarget>()
  private readonly responses = new Map<string, Response>()
  private deliveryOrdinal = 0
  constructor(private readonly routingTrace?: RoutingTrace) {}
  checkpoint(): number { return this.deliveryOrdinal }
  ambientReplies(chat: string, thread: string, checkpoint = this.deliveryOrdinal): readonly OwnedReplyContext[] {
    const now = Date.now()
    return [...this.responses.values()].flatMap(response => response.owned && response.owned.ordinal <= checkpoint && response.owned.expires > now &&
      response.owned.chatId === chat && response.owned.threadId === thread ? [response.owned] : [])
  }
  private live(chat: string, thread: string, id: string) {
    const key = keyOf(chat, thread, id), target = this.targets.get(key)
    if (target && target.expires <= Date.now()) { this.targets.delete(key); return }
    return target
  }
  /** Keep superseded/consumed IDs as interaction markers, never as new routing authority. */
  tracked(chat: string, thread: string, id: string) { return this.live(chat, thread, id) !== undefined }
  lookup(chat: string, thread: string, id: string) {
    const target = this.live(chat, thread, id)
    return target?.state === "consumed" ? undefined : target
  }
  confirmed(target: ReplyTarget) {
    return target.state === "delivered" && target.expires > Date.now() && this.targets.get(target.key) === target
  }
  confirmedForSource(target: ReplyTarget, message: ChatMessage) {
    return this.confirmed(target) || (target.kind === "summary-scope" && target.state === "consumed" && target.expires > Date.now() &&
      this.targets.get(target.key) === target && target.consumedBySource === sourceOf(message))
  }
  /** Return only the owned conversational turn proven by this current native parent ID. */
  ownedParent(target: ReplyTarget, message: ChatMessage): OwnedReplyContext | undefined {
    if ((target.kind !== "conversation" && target.kind !== "standalone") || !message.replyToId ||
        !this.confirmed(target) || target.key !== keyOf(message.chatId, message.threadId, message.replyToId)) return
    const owned = this.responses.get(target.source)?.owned
    return owned?.id === message.replyToId && owned.chatId === message.chatId && owned.threadId === message.threadId && owned.expires > Date.now()
      ? owned : undefined
  }
  supersedeSource(message: ChatMessage) {
    const response = this.responses.get(sourceOf(message))
    if (response?.target) response.target.state = "consumed"
  }
  consumeScope(target: SummaryPrompt & Receipt, message: ChatMessage) {
    if (!this.confirmed(target)) return false
    target.state = "consumed"
    target.consumedBySource = sourceOf(message)
    return true
  }
  private trimTargets() {
    const active = (target: ReplyTarget) => {
      const response = this.responses.get(target.source)
      return response?.busy === true && response.target === target
    }
    let completed = [...this.targets.values()].filter(target => !active(target)).length
    for (const [key, target] of this.targets) {
      if (completed <= 128) break
      if (!active(target)) { this.targets.delete(key); completed-- }
    }
  }
  private trimResponses() {
    let completed = [...this.responses.values()].filter(response => !response.busy).length
    for (const [source, response] of this.responses) {
      if (completed <= 128) break
      if (!response.busy) { this.responses.delete(source); completed-- }
    }
  }
  send(driver: ChatDriver, message: ChatMessage, text: string, origin?: AskOrigin | WeatherContext | SummaryPrompt, isCurrent: () => boolean = () => true, routingTrace?: RoutingTrace) {
    const trace = routingTrace ?? this.routingTrace
    return Effect.suspend(() => {
      if (!isCurrent()) {
        emitRoutingTrace(trace, { stage: "delivery-settled", outcome: "current-drop", kind: message.revision ? "edit" : "reply", chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId })
        return Effect.void
      }
      const source = sourceOf(message), prior = this.responses.get(source)
      const replacing = message.revision !== undefined && prior !== undefined
      if (prior?.busy) return Effect.fail(new Error("A reply delivery is already active for this source"))
      if (replacing && (prior.expires <= Date.now() || !prior.receipt || !driver.editReply)) return Effect.void
      // A started delivery remains recorded even on failure: it might already be visible remotely.
      const response: Response = prior ?? { expires: Date.now() + RETENTION_MS, busy: false }
      response.busy = true
      if (!prior) this.responses.set(source, response)
      let target: ReplyTarget | undefined, open = true
      const reserve = (id: string) => {
        if (!open || typeof id !== "string" || !id.trim() || id.length > 256 || id === message.id) return
        const key = keyOf(message.chatId, message.threadId, id), existing = this.targets.get(key)
        if (existing && existing.source !== source) return
        response.lastId = id
        if (target?.key === key) return
        if (target) target.state = "consumed"
        target = { ...(origin ?? { kind: "conversation" as const }), source, key, expires: response.expires, state: "reserved" }
        response.target = target
        this.targets.set(key, target)
        this.trimTargets()
        emitRoutingTrace(trace, { stage: "delivery-issued", outcome: "accepted", kind: replacing ? "edit" : "reply", chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId, outgoingId: id })
      }
      // A quote can arrive during an update. Reserve its new context now, but confirm only on success.
      if (replacing && response.lastId) reserve(response.lastId)
      const delivery = Effect.suspend(() => replacing
        ? driver.editReply!(message, text, response.receipt!, reserve)
        : driver.reply(message, text, reserve, receipt => {
          if (open && !response.receipt && receipt && typeof receipt === "object") response.receipt = receipt
        }))
      return delivery.pipe(Effect.onExit(exit => Effect.sync(() => {
        open = false
        response.busy = false
        if (this.responses.get(source) === response) { this.responses.delete(source); this.responses.set(source, response) }
        this.trimResponses()
        const succeeded = Exit.isSuccess(exit)
        // Keep delivery bookkeeping and currentness checks independent of observer timing.
        if (succeeded && isCurrent() && response.lastId) {
          response.owned = { id: response.lastId, replyToId: message.id, text, timestamp: Date.now(), ordinal: ++this.deliveryOrdinal,
            initiator: { id: message.id, speaker: message.speaker, text: message.text, timestamp: message.timestamp,
              ...(message.replyToId && { replyToId: message.replyToId }), ...(message.speakerKey && { speakerKey: message.speakerKey }),
              ...(senderHashOf(message) && { senderHash: senderHashOf(message) }), ...(message.speakerName == null && { unnamed: true as const }) },
            expires: response.expires, chatId: message.chatId, threadId: message.threadId }
        }
        if (target) {
          target.state = succeeded && isCurrent() ? "delivered" : "consumed"
          if (this.targets.get(target.key) === target) { this.targets.delete(target.key); this.targets.set(target.key, target) }
        }
        this.trimTargets()
        if (trace) {
          const current = succeeded && isCurrent()
          emitRoutingTrace(trace, { stage: "delivery-settled", outcome: !succeeded ? "failed" : current ? "success" : "current-drop", kind: replacing ? "edit" : "reply", chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId, outgoingId: response.lastId })
          const ownedConfirmed = current && !!response.lastId && response.owned?.id === response.lastId && !!target && target.state === "delivered" && this.targets.get(target.key) === target
          if (ownedConfirmed) emitRoutingTrace(trace, { stage: "delivery-owned", outcome: "confirmed", kind: replacing ? "edit" : "reply", chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId, outgoingId: response.lastId })
        }
      })))
    })
  }
}
