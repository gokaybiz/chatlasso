import { Effect, Exit } from "effect"
import type { ChatDriver, ChatMessage } from "./bot.js"
import type { MessageWindow } from "./windows.js"
import type { StoredTurn } from "./dialogue.js"
import type { ActivitySnapshot } from "./activity-reference.js"

export type AskOrigin =
  | { readonly kind: "grounded"; readonly root: ChatMessage; readonly question: string; readonly window: MessageWindow; readonly language: string; readonly turns: readonly StoredTurn[]; readonly activity?: ActivitySnapshot }
  | { readonly kind: "standalone"; readonly language: string; readonly turns: readonly StoredTurn[] }
export type AskReplyTarget = AskOrigin & { readonly key: string; readonly expires: number; delivered: boolean }
const keyOf = (chat: string, thread: string, id: string) => JSON.stringify([chat, thread, id])

/** A quote is a continuation only if this run actually sent the addressed reply in that room/thread. */
export class AskReplies {
  private readonly targets = new Map<string, AskReplyTarget>()
  lookup(chat: string, thread: string, id: string) {
    const key = keyOf(chat, thread, id), target = this.targets.get(key)
    if (target && target.expires <= Date.now()) { this.targets.delete(key); return }
    return target
  }
  confirmed(target: AskReplyTarget) {
    return target.delivered && target.expires > Date.now() && this.targets.get(target.key) === target
  }
  send(driver: ChatDriver, message: ChatMessage, text: string, origin?: AskOrigin) {
    if (!origin) return driver.reply(message, text)
    let target: AskReplyTarget | undefined, open = true
    return driver.reply(message, text, id => {
      if (!open || target || typeof id !== "string" || !id.trim() || id.length > 256 || id === message.id) return
      const key = keyOf(message.chatId, message.threadId, id)
      if (this.targets.has(key)) return
      target = { ...origin, key, expires: Date.now() + 30 * 60_000, delivered: false }
      this.targets.set(key, target)
      if (this.targets.size > 128) this.targets.delete(this.targets.keys().next().value!)
    }).pipe(Effect.onExit(exit => Effect.sync(() => {
      open = false
      if (!target) return
      if (Exit.isSuccess(exit)) target.delivered = true
      else if (this.targets.get(target.key) === target) this.targets.delete(target.key)
    })))
  }
}
