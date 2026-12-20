import { DateTime, Option, Schema } from "effect"
import { ActivityIntentSchema } from "../evidence/activity-reference.js"
import { MAX_NOTE_CHARS } from "../ports/memory.js"
import { MAX_UTTERANCE_CHARS, type ChatMessage } from "../message.js"

/** Public, bounded archive evidence. Native message and author identifiers are deliberately absent. */
export interface QuotedSubject {
  readonly speaker: string
  readonly time: string
  readonly text: string
  readonly provenance: "authorized-archive"
}

export const QuotedSubjectSchema = Schema.Struct({
  speaker: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  time: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/u)),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)),
  provenance: Schema.Literal("authorized-archive")
})

export const QuotedAuthorizeInputSchema = Schema.Struct({ phase: Schema.Literal("authorize"), utterance: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_UTTERANCE_CHARS)) })
export const QuotedAuthorizeResultSchema = Schema.Struct({ kind: Schema.Literals(["ordinary", "respond", "remember", "privateIdentity", "clarify", "refuse"]) })
export const QuotedResolveInputSchema = Schema.Struct({
  phase: Schema.Literal("resolve"), utterance: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_UTTERANCE_CHARS)),
  subject: QuotedSubjectSchema, permission: Schema.Literals(["respond", "remember"])
})
export const QuotedResolveResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("general"), question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_UTTERANCE_CHARS)) }),
  Schema.Struct({ kind: Schema.Literal("ask"), question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_UTTERANCE_CHARS)), window: Schema.NullOr(Schema.String.check(Schema.isMaxLength(MAX_UTTERANCE_CHARS))), activity: Schema.optional(Schema.NullOr(ActivityIntentSchema)) }),
  Schema.Struct({ kind: Schema.Literal("remember"), text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_NOTE_CHARS)) }),
  Schema.Struct({ kind: Schema.Literal("link") }),
  Schema.Struct({ kind: Schema.Literals(["clarify", "refuse"]) })
])
export type QuotedAuthorizeInput = typeof QuotedAuthorizeInputSchema.Type
export type QuotedAuthorizeResult = typeof QuotedAuthorizeResultSchema.Type
export type QuotedResolveInput = typeof QuotedResolveInputSchema.Type
export type QuotedResolveResult = typeof QuotedResolveResultSchema.Type

/** Projection that can be shown to language models; deliberately excludes native IDs and sender keys. */
export function quotedSubject(message: ChatMessage): QuotedSubject | undefined {
  if (typeof message.speaker !== "string" || !message.speaker.trim() || message.speaker.length > 256 ||
      typeof message.text !== "string" || !message.text.trim() || message.text.length > 4_000 || message.text.includes("\0") ||
      !Number.isSafeInteger(message.timestamp) || message.timestamp < 0) return
  const time = DateTime.make(message.timestamp)
  if (Option.isNone(time)) return
  return Object.freeze({ speaker: message.speaker, time: DateTime.formatIso(time.value), text: message.text, provenance: "authorized-archive" })
}

export function isEligibleQuotedOriginal(request: ChatMessage, source: ChatMessage): boolean {
  return source.id === request.replyToId && source.id !== request.id && source.chatId === request.chatId && source.threadId === request.threadId &&
    source.isDirect === request.isDirect && source.historical === true && source.fromSelf === false && source.selfOrigin === undefined && source.revision === undefined &&
    Number.isSafeInteger(source.timestamp) && source.timestamp >= 0 && (source.timestamp < request.timestamp ||
      (source.timestamp === request.timestamp && typeof source.sequence === "number" && typeof request.sequence === "number" &&
        Number.isSafeInteger(source.sequence) && Number.isSafeInteger(request.sequence) && source.sequence < request.sequence))
}

/** Recheck the private native target and the public snapshot without exposing its ID. */
export function sameQuotedSnapshot(before: ChatMessage, current: ChatMessage | undefined, subject: QuotedSubject): boolean {
  if (!current || current.historical !== true || current.fromSelf !== false || current.selfOrigin !== undefined || current.revision !== undefined ||
      before.id !== current.id || before.chatId !== current.chatId || before.threadId !== current.threadId || before.isDirect !== current.isDirect ||
      before.timestamp !== current.timestamp || before.sequence !== current.sequence ||
      before.speaker !== current.speaker || before.speakerKey !== current.speakerKey || before.senderHash !== current.senderHash ||
      before.text !== current.text) return false
  const projected = quotedSubject(current)
  return !!projected && projected.speaker === subject.speaker && projected.time === subject.time && projected.text === subject.text
}
