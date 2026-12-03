import { Effect } from "effect"
import type { ChatMessage, SummaryProvider } from "./bot.js"
import { resolveIntent } from "./intent.js"
import type { LanguageContext } from "./language.js"
import { MAX_NOTE_CHARS, MAX_NOTES, selectedNotes, type MemoryIdentity, type MemoryStore } from "./memory.js"
import { mentionText } from "./mention-text.js"
import { replyText } from "./reply-text.js"
import type { MessageWindow } from "./windows.js"

type Action = { readonly kind: "chat" } | { readonly kind: "summary" | "ask"; readonly window: MessageWindow; readonly explicitWindow: boolean }
  | { readonly kind: "reply"; readonly text: string }
const reply = (text: string): Action => ({ kind: "reply", text })
const validKey = (s: unknown): s is string => typeof s === "string" && !!s.trim() && s.length <= 512 && !s.includes("\0")
interface Services {
  readonly planner: Pick<SummaryProvider, "planIntent" | "pickMemories">
  readonly memory?: MemoryStore
  readonly identity?: (request: ChatMessage) => MemoryIdentity | undefined
}

/** No history or delivery capability here. Only a checked intent can reach a scoped memory function. */
export const addressedAction = Effect.fn("ChatSummarizer.addressedAction")(function*(services: Services, message: ChatMessage,
  utterance: string, context: LanguageContext, max: number, maxChars: number): Effect.fn.Return<Action, Error> {
  const ui = mentionText(context.language), { planner, memory } = services
  if (!planner.planIntent || JSON.stringify({ utterance }).length > maxChars) return reply(ui.failed)
  const raw = yield* planner.planIntent(utterance, context)
  const intent = resolveIntent(raw, utterance, max)
  if (!intent) return reply(ui.clarify)
  switch (intent.kind) {
    case "chat": return { kind: "chat" }
    case "ask": case "summary": return { ...intent, explicitWindow: raw.window !== null }
    case "help": return reply(ui.help(context.botName!))
    case "clarify": return reply(ui.clarify)
    case "refuse": return reply(replyText(context.language).generalRefused)
  }
  // Removing a mid-sentence handle can join two fragments that were never one note in the original.
  if ((intent.kind === "remember" || intent.kind === "forget") && !message.text.includes(intent.text)) return reply(ui.clarify)
  if (!memory || !services.identity) return reply(ui.unavailable)
  const identity = yield* Effect.try(() => services.identity!(message))
  if (!identity || !validKey(identity.namespace) || !validKey(identity.author)) return reply(ui.unavailable)
  const scope = { namespace: identity.namespace, chatId: message.chatId, threadId: message.threadId }
  switch (intent.kind) {
    case "remember": {
      const result = yield* memory.add(scope, identity.author, intent.text)
      return reply(result === "added" ? ui.added : result === "duplicate" ? ui.duplicate : result === "full" ? ui.full : ui.failed)
    }
    case "forget": return reply((yield* memory.forget(scope, identity.author, intent.text)) === true ? ui.removed : ui.notOwned)
    case "recall": {
      if (!planner.pickMemories) return reply(ui.unavailable)
      const rows = yield* memory.list(scope)
      if (!Array.isArray(rows) || rows.length > MAX_NOTES || [...rows].some(s => typeof s !== "string" || !s.trim() || s.length > MAX_NOTE_CHARS || s.includes("\0"))) return reply(ui.failed)
      if (!rows.length) return reply(ui.noNotes)
      const query = { utterance, notes: Object.freeze([...rows]) }
      if (JSON.stringify(query).length > maxChars) return reply(ui.failed)
      const chosen = selectedNotes(yield* planner.pickMemories(query, context), query.notes)
      return reply(!chosen ? ui.failed : chosen.length ? chosen.map(text => "• " + text).join("\n") : ui.noNotes)
    }
  }
})
