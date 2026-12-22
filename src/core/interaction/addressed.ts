import { Effect } from "effect"
import { MAX_UTTERANCE_CHARS, messageBody, type ChatMessage } from "../message.js"
import type { SummaryProvider } from "../ports/capabilities.js"
import { emitRoutingTrace, type RoutingTrace } from "../ports/routing-trace.js"
import { intentInput, decodeIntentPlan, resolveDecodedIntent, type AskIntent, type IntentParentContext } from "./intent.js"
import { selectReplyLanguage } from "../i18n/language.js"
import type { LanguageContext } from "../i18n/language.js"
import { MAX_NOTE_CHARS, MAX_NOTES, publicMemoryLabel, selectedNotes, type MemoryIdentity, type MemoryStore } from "../ports/memory.js"
import { mentionText, projectReply, renderedMemoryRowMatches, renderMemoryRow, replyText } from "../i18n/catalog.js"
import { countText, hasLetterOperands } from "./count-text.js"
import { decideSummaryScope, needsScope, numericScopeLiteral, type SummarySlot, type SummaryDecision } from "../summary/scope.js"
import { intentClockContext } from "../conversation/windows.js"

type Action = (AskIntent | SummaryDecision | { readonly kind: "chat" } | { readonly kind: "weather" } | { readonly kind: "calculate" } | { readonly kind: "privateIdentity" } | { readonly kind: "clarify" } | { readonly kind: "reply"; readonly text: string; readonly followUp?: "answer" }) & { readonly language?: string }
const validKey = (s: unknown): s is string => typeof s === "string" && !!s.trim() && s.length <= 512 && !s.includes("\0")
const oneEditApart = (left: string, right: string): boolean => {
  const a = Array.from(left.normalize("NFC"))
  const b = Array.from(right.normalize("NFC"))
  if (Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 1) return false
  let i = 0, j = 0, edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else { i++; j++ }
  }
  return edits + (i < a.length || j < b.length ? 1 : 0) === 1
}
interface Services {
  readonly planner: Pick<SummaryProvider, "planIntent" | "pickMemories">
  readonly inheritedLanguage?: string
  readonly memory?: MemoryStore
  readonly identity?: (request: ChatMessage) => MemoryIdentity | undefined
  readonly confirmNoteAuthorAbsent?: (request: ChatMessage, author: string) => Effect.Effect<boolean, Error>
  readonly routingTrace?: RoutingTrace
}

/** Interpret a pending argument without granting authority to execute a different task. */
export const fillSummaryScope = Effect.fn("ChatLasso.fillSummaryScope")(function*(planner: Pick<SummaryProvider, "planIntent">, slot: SummarySlot,
  utterance: string, context: LanguageContext, anchor: number, max: number, maxChars: number): Effect.fn.Return<SummaryDecision | { readonly kind: "not-argument" } | { readonly kind: "privateIdentity" }> {
  let clock = intentClockContext(anchor)
  const literal = decideSummaryScope(utterance, max, anchor, slot, clock)
  if (literal) return literal
  if (clock && JSON.stringify(intentInput(utterance, slot.missing, undefined, clock)).length > maxChars) clock = undefined
  if (numericScopeLiteral(utterance) || !planner.planIntent || JSON.stringify(intentInput(utterance, slot.missing)).length > maxChars) return needsScope(slot)
  const raw = yield* planner.planIntent(utterance, context, slot.missing, undefined, clock).pipe(Effect.catch(() => Effect.succeed(undefined)))
  const decoded = decodeIntentPlan(raw)
  if (!decoded) return needsScope(slot)
  const result = resolveDecodedIntent(decoded, utterance, max, anchor, slot, clock)
  if (result?.kind === "privateIdentity") return { kind: "privateIdentity" }
  if (result?.kind === "summary" || result?.kind === "summary-needs-input") return result
  const independent = resolveDecodedIntent(decoded, utterance, max, anchor, undefined, clock)
  return independent && independent.kind !== "summary" && independent.kind !== "summary-needs-input" && independent.kind !== "clarify" && independent.kind !== "refuse"
    ? { kind: "not-argument" } : needsScope(slot)
})

/** No history or delivery capability here. Only a checked intent can reach a scoped memory function. */
export const addressedAction = Effect.fn("ChatLasso.addressedAction")(function*(services: Services, message: ChatMessage,
  utterance: string, context: LanguageContext, max: number, maxChars: number, isCurrent?: () => boolean, parentContext?: IntentParentContext): Effect.fn.Return<Action, Error> {
  const reply = (text: string, followUp?: "answer"): Action => ({
    kind: "reply", text, language: context.language, ...(followUp && { followUp })
  })
  const { planner, memory } = services
  // Optional context must not crowd out an otherwise valid current request.
  let clock = intentClockContext(message.timestamp)
  if (parentContext && JSON.stringify(intentInput(utterance, undefined, parentContext, clock)).length > maxChars) parentContext = undefined
  if (clock && JSON.stringify(intentInput(utterance, undefined, parentContext, clock)).length > maxChars) clock = undefined
  if (!planner.planIntent || JSON.stringify(intentInput(utterance, undefined, parentContext)).length > maxChars) {
    emitRoutingTrace(services.routingTrace, { stage: "intent", outcome: "invalid", kind: "unknown", chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
    return reply(mentionText(context.language).failed)
  }
  // A bare name can be the grammatical subject. Never use the extra context as an operand.
  const body = messageBody(message)
  const addressedForm = body !== utterance && !body.startsWith("@") && body.length <= MAX_UTTERANCE_CHARS &&
    JSON.stringify(intentInput(utterance, undefined, parentContext, clock, body)).length <= maxChars ? body : undefined
  const inherited = services.inheritedLanguage ?? context.language
  const raw = yield* planner.planIntent(utterance, { ...context, language: inherited }, undefined, parentContext, clock, addressedForm)
  const decoded = decodeIntentPlan(raw)
  context = { ...context, language: decoded ? selectReplyLanguage(decoded.kind, decoded.replyLanguage, context.language, inherited) : context.language }
  const ui = mentionText(context.language)
  const intent = decoded && resolveDecodedIntent(decoded, utterance, max, message.timestamp, undefined, clock)
  const kind = intent?.kind === "clarify" ? "clarify" : intent?.kind === "ask" ? "ask" : intent?.kind === "summary" || intent?.kind === "summary-needs-input" ? "summary" : intent?.kind === "weather" ? "weather" : intent?.kind === "calculate" ? "calculate" : intent?.kind === "chat" ? "general" : intent?.kind === "refuse" ? "refuse" : intent?.kind === "remember" ? "remember" : "unknown"
  emitRoutingTrace(services.routingTrace, { stage: "intent", outcome: intent ? "valid" : "invalid", kind, chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
  if (!intent) return reply(ui.clarify)
  if (isCurrent && !isCurrent()) return reply(ui.failed)
  switch (intent.kind) {
    case "countCharacters": case "countWords": case "countLetter": {
      const supplied = intent.kind === "countLetter" ? hasLetterOperands(message.text, intent.text, intent.needle) : message.text.includes(intent.text)
      if (!supplied) return reply(ui.clarify)
      const count = countText(intent.kind, intent.text, intent.kind === "countLetter" ? intent.needle : undefined, context.language)
      return reply(String(count), "answer")
    }
    case "readLink": return reply(ui.clarify)
    case "chat": return { kind: "chat", language: context.language }
    case "weather": return { kind: "weather", language: context.language }
    case "calculate": return { kind: "calculate", language: context.language }
    case "privateIdentity": return { kind: "privateIdentity", language: context.language }
    case "ask": case "summary": case "summary-needs-input": return { ...intent, language: context.language }
    case "project": return reply(projectReply(context.language), "answer")
    case "help": return reply(ui.help(context.botName!))
    case "clarify": return { kind: "clarify", language: context.language }
    case "refuse": return reply(replyText(context.language).generalRefused)
  }
  // Edits are requests to replace a message, never authorization to rewrite persistent notes.
  if ((intent.kind === "remember" || intent.kind === "forget") && message.revision) return reply(ui.editedNote)
  // Removing a mid-sentence handle can join two fragments that were never one note in the original.
  if ((intent.kind === "remember" || intent.kind === "forget") && !message.text.includes(intent.text)) return reply(ui.clarify)
  if (!memory || !services.identity) return reply(ui.unavailable)
  const identity = yield* Effect.try(() => services.identity!(message))
  if (!identity || !validKey(identity.namespace) || !validKey(identity.author)) return reply(ui.unavailable)
  const scope = { namespace: identity.namespace, chatId: message.chatId, threadId: message.threadId }
  if (isCurrent && !isCurrent()) return reply(ui.failed)
  switch (intent.kind) {
    case "remember": {
      const result = yield* memory.add(scope, identity.author, intent.text, { savedByLabel: publicMemoryLabel(message.speaker) })
      return reply(result === "added" ? ui.added : result === "duplicate" ? ui.duplicate : result === "full" ? ui.full : ui.failed)
    }
    case "forget": {
      const requestSnapshot = { id: message.id, chatId: message.chatId, threadId: message.threadId, text: message.text,
        timestamp: message.timestamp, fromSelf: message.fromSelf, isDirect: message.isDirect, historical: message.historical, revision: message.revision }
      if ((yield* memory.forget(scope, identity.author, intent.text)) === true) return reply(ui.removed)
      const groupEligible = !message.isDirect && !message.historical && !message.revision && !!memory.groupDeletionCandidate && !(isCurrent && !isCurrent())
      const candidate = groupEligible ? yield* memory.groupDeletionCandidate!(scope, intent.text,
        entry => renderedMemoryRowMatches(entry, intent.text)) : undefined
      const unchanged = () => {
        if (isCurrent && !isCurrent()) return false
        try {
          const currentIdentity = services.identity!(message)
          return currentIdentity?.namespace === identity.namespace && currentIdentity.author === identity.author &&
            message.id === requestSnapshot.id && message.chatId === requestSnapshot.chatId && message.threadId === requestSnapshot.threadId &&
            message.text === requestSnapshot.text && message.timestamp === requestSnapshot.timestamp && message.fromSelf === requestSnapshot.fromSelf &&
            message.isDirect === requestSnapshot.isDirect && message.historical === requestSnapshot.historical && message.revision === requestSnapshot.revision &&
            message.chatId === scope.chatId && message.threadId === scope.threadId && !message.isDirect && !message.historical && !message.revision
        } catch { return false }
      }
      if (candidate && (!validKey(candidate.author) || !unchanged())) return reply(ui.notOwned)
      if (candidate && candidate.author !== identity.author && !candidate.unlabeled) {
        if (!services.confirmNoteAuthorAbsent) return reply(ui.notOwned)
        const absent = yield* services.confirmNoteAuthorAbsent(message, candidate.author).pipe(Effect.catch(() => Effect.succeed(false)))
        if (!absent || !unchanged()) return reply(ui.notOwned)
      }
      if (candidate) {
        if (!unchanged()) return reply(ui.notOwned)
        return reply((yield* candidate.removeIfUnchanged()) ? ui.removed : ui.notOwned)
      }
      if (!memory.listOwned || (isCurrent && !isCurrent())) return reply(ui.notOwned)
      const owned = yield* memory.listOwned(scope, identity.author)
      if (!Array.isArray(owned) || owned.length > MAX_NOTES || owned.some(note =>
        typeof note?.text !== "string" || !note.text.trim() || note.text.length > MAX_NOTE_CHARS || note.text.includes("\0"))) return reply(ui.notOwned)
      const close = owned.filter(note => oneEditApart(intent.text, note.text))
      return reply(close.length === 1 ? ui.forgetHint(close[0]!.text) : ui.notOwned)
    }
    case "listNotes": case "recall": {
      const rows = yield* memory.list(scope)
      if (!Array.isArray(rows) || rows.length > MAX_NOTES || rows.some(note => typeof note.text !== "string" || !note.text.trim() || note.text.length > MAX_NOTE_CHARS || note.text.includes("\0"))) return reply(ui.failed)
      if (!rows.length) return reply(ui.noNotes)
      const notes = Object.freeze(rows.map(note => Object.freeze({ ...note })))
      let selectedRows = notes
      if (intent.kind === "recall") {
        if (!planner.pickMemories) return reply(ui.unavailable)
        const query = { utterance, notes }
        if (JSON.stringify(query).length > maxChars) return reply(ui.failed)
        const matches = selectedNotes(yield* planner.pickMemories(query, context), notes)
        if (!matches) return reply(ui.failed)
        selectedRows = matches
      }
      return selectedRows.length
        ? reply(selectedRows.map(note => renderMemoryRow(note, context.language)).join("\n"), "answer")
        : reply(ui.noNotes)
    }
  }
})
