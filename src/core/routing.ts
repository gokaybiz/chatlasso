import { addressedText } from "./interaction/bot-name.js"
import { asksBotIdentity } from "./interaction/bot-disclosure.js"
import { isControlText, MAX_UTTERANCE_CHARS, messageBody, type UnifiedData } from "./message.js"

export type Route<Target> =
  | { readonly kind: "help" }
  | { readonly kind: "addressed"; readonly utterance: string; readonly target?: Target }
  | { readonly kind: "continue"; readonly utterance: string; readonly target: Target }

/** Only a handle in the original can summon the bot. Use the cleaned text so a native self ID never replaces the handle. */
export function publicUtterance(name: string | undefined, message: UnifiedData) {
  const original = addressedText(name, message.text)
  if (original === undefined) return
  const body = messageBody(message)
  return body === message.text.trim() || isControlText(original) ? original : addressedText(name, body) ?? body
}

/** Pure admission. The host resolves the branch by exact room/thread/native parent, then confirms delivery before work. */
export function routeMessage<Target>(message: UnifiedData, name: string, target?: Target, allowedDirectChats: ReadonlySet<string> = new Set()): Route<Target> | undefined {
  const direct = message.isDirect === true
  if (message.historical !== false || (direct
      ? (allowedDirectChats.has("*") ? allowedDirectChats.size !== 1 : !allowedDirectChats.has(message.chatId)) || !message.chatId || message.chatId === "*" || message.threadId !== message.chatId
      : message.isDirect !== false) ||
      (direct ? message.fromSelf !== false || message.selfOrigin !== undefined :
        !(message.fromSelf === false && message.selfOrigin === undefined || message.fromSelf === true && message.selfOrigin === "operator"))) return
  const addressed = publicUtterance(name, message)
  // A new plain DM has no native parent. A quote may continue only an actual, delivered branch.
  if (addressed === undefined && target === undefined && (!direct || message.replyToId !== undefined)) return
  const utterance = addressed ?? messageBody(message)
  if (isControlText(utterance) || isControlText(message.text) || isControlText(messageBody(message)) || asksBotIdentity(utterance, name)) return
  if (!utterance || utterance.length > MAX_UTTERANCE_CHARS) return addressed === undefined ? undefined : { kind: "help" }
  if (addressed === undefined && target !== undefined) return { kind: "continue", utterance, target }
  return { kind: "addressed", utterance, target }
}
