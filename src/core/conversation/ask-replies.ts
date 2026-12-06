import { Effect, Exit } from "effect"
import type { ChatDriver } from "../ports/capabilities.js"
import type { ChatMessage } from "../message.js"
import type { MessageWindow } from "./windows.js"
import type { StoredTurn } from "./dialogue.js"
import type { ActivitySnapshot } from "../evidence/activity-reference.js"
import type { SummarySlot } from "../summary/scope.js"

export type AskOrigin =
  | { readonly kind: "grounded"; readonly root: ChatMessage; readonly question: string; readonly window: MessageWindow; readonly language: string; readonly turns: readonly StoredTurn[]; readonly activity?: ActivitySnapshot }
  | { readonly kind: "standalone"; readonly language: string; readonly turns: readonly StoredTurn[] }
type SummaryPrompt = { readonly kind: "summary-scope"; readonly root: ChatMessage; readonly slot: SummarySlot; readonly language: string }
interface Receipt { readonly key: string; readonly expires: number; state: "reserved" | "delivered" | "consumed" }
export type ReplyTarget = (AskOrigin | SummaryPrompt) & Receipt
const keyOf = (chat: string, thread: string, id: string) => JSON.stringify([chat, thread, id])

/** A quote is a continuation only if this run actually sent the addressed reply in that room/thread. */
export class AskReplies {
  private readonly targets = new Map<string, ReplyTarget>()
  private live(chat: string, thread: string, id: string) {
    const key = keyOf(chat, thread, id), target = this.targets.get(key)
    if (target && target.expires <= Date.now()) { this.targets.delete(key); return }
    return target
  }
  /** Retain consumed IDs as interaction markers for history exclusion, not as routing targets. */
  tracked(chat: string, thread: string, id: string) { return this.live(chat, thread, id) !== undefined }
  lookup(chat: string, thread: string, id: string) {
    const target = this.live(chat, thread, id)
    return target?.state === "consumed" ? undefined : target
  }
  confirmed(target: ReplyTarget) {
    return target.state === "delivered" && target.expires > Date.now() && this.targets.get(target.key) === target
  }
  consumeScope(target: SummaryPrompt & Receipt) {
    if (!this.confirmed(target)) return false
    // Keep an inert ID until eviction: late answers to the prompt are still bot interactions, not evidence.
    target.state = "consumed"
    return true
  }
  send(driver: ChatDriver, message: ChatMessage, text: string, origin?: AskOrigin | SummaryPrompt) {
    if (!origin) return driver.reply(message, text)
    let target: ReplyTarget | undefined, open = true
    return driver.reply(message, text, id => {
      if (!open || target || typeof id !== "string" || !id.trim() || id.length > 256 || id === message.id) return
      const key = keyOf(message.chatId, message.threadId, id)
      if (this.targets.has(key)) return
      target = { ...origin, key, expires: Date.now() + 30 * 60_000, state: "reserved" }
      this.targets.set(key, target)
      if (this.targets.size > 128) this.targets.delete(this.targets.keys().next().value!)
    }).pipe(Effect.onExit(exit => Effect.sync(() => {
      open = false
      if (!target) return
      if (Exit.isSuccess(exit)) target.state = "delivered"
      else if (this.targets.get(target.key) === target) this.targets.delete(target.key)
    })))
  }
}
