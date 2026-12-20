import type { Effect } from "effect"
import type { ChatInventory, ChatSelection } from "./chat-selection.js"
import type { ChatMessage } from "../message.js"
import type { MemoryIdentity, MemoryQuery, MemoryStore } from "./memory.js"
import type { BotPersona } from "../interaction/persona.js"
import type { LanguageContext } from "../i18n/language.js"
import type { WeatherService } from "./weather.js"
import type { CalculatorService } from "./calculator.js"
import type { CalculationInput, CalculationPlan, CalculationPacket, CalculationAnswer } from "../calculation.js"
import type { WeatherPlanInput, WeatherPlan } from "../weather/plan.js"
import type { WeatherAnswerPacket, WeatherAnswer, WeatherAnswerCheck } from "../weather/answer.js"
import type { Summary } from "../summary/content.js"
import type { SummaryReport } from "../summary/render.js"
import type { TopicInput, TopicReport } from "../evidence/activity-topics.js"
import type { WindowReasoner } from "../evidence/window-reasoning.js"
import type { AmbientContext, Answer, AnswerInput, AnswerReviewDecision, AnswerVerification, EvidenceSelection, ExampleAnswerInput, FollowUpInput, FollowUpPlan, FollowUpVerification, GeneralAnswer } from "../evidence/questions.js"
import type { SummarySlot } from "../summary/scope.js"
import type { IntentPlan } from "../interaction/intent.js"
import type { QuotedAuthorizeInput, QuotedAuthorizeResult, QuotedResolveInput, QuotedResolveResult, QuotedSubject } from "../interaction/quoted-task.js"
import type { RateLimitOptions } from "../runtime/rate-limit.js"
import type { LinkReader } from "./link-reader.js"
import type { RoutingTrace } from "./routing-trace.js"

export interface HistoryQuery {
  /** Newest eligible rows up to this limit, prior to the request. */
  readonly limit: number
  /** Inclusive UTC lower bound, in epoch milliseconds. */
  readonly since?: number
  /** Exclusive UTC upper bound for calendar dates. Apply before limit, in addition to the request cutoff. */
  readonly until?: number
}
export interface HistoryPage {
  readonly messages: readonly ChatMessage[]
  /** True only when the requested slice is known to have no gaps. */
  readonly complete: boolean
  readonly coverage?: string
}
const replyReceiptBrand: unique symbol = Symbol("ChatLasso.ReplyReceipt")
/** Opaque session-local adapter receipt; it carries no native IDs and is not ownership proof by itself. */
export type ReplyReceipt = { readonly [replyReceiptBrand]: true }
export const makeReplyReceipt = (): ReplyReceipt => Object.freeze({ [replyReceiptBrand]: true })

export interface ChatDriver {
  /** Presentation-only guarantee that outgoing reply IDs are provided; never authenticates an incoming reply. */
  readonly providesReplyIds?: boolean
  /** Optional, operator-initiated one-time linking/login. Token-only drivers can omit it. */
  readonly setup?: Effect.Effect<void, Error>
  /** Optional, operator-only discovery of conversation IDs; never a chat task. */
  readonly listChats?: Effect.Effect<readonly { id: string; name: string }[], Error>
  /** Private operator discovery, including separately selectable direct conversations when supported. */
  readonly discoverChats?: Effect.Effect<ChatInventory, Error>
  /** Return a driver bound to exactly this account and selection, before any message storage or delivery. */
  withSelection?(selection: ChatSelection): ChatDriver
  /** Optional passive session: no archive, model, or chat sends. Notify once connected. */
  listenOnly?(onConnected: () => void): Effect.Effect<void, Error>
  /** Emit only authorized conversation messages. Drivers may use isNameAddress on the original text
   * to exclude bot interactions before history limits. It does not authenticate a mention or a sender. */
  run(onMessage: (message: ChatMessage) => void, isTrackedReply?: (chatId: string, threadId: string, nativeParentId: string) => boolean, isNameAddress?: (text: string) => boolean): Effect.Effect<void, Error>
  /** Optional, ephemeral native typing pulse for this exact admitted request. Drivers must not inspect content. */
  typing?(request: ChatMessage): Effect.Effect<void, Error>
  history(request: ChatMessage, query: HistoryQuery): Effect.Effect<HistoryPage, Error>
  /** Optional exact lookup of an eligible archived human original named by this admitted request. No preview or server-freshness guarantee. */
  quotedOriginal?(request: ChatMessage): Effect.Effect<ChatMessage | undefined, Error>
  /** Native drivers may publish the actual outgoing ID once reserved. The continuation is usable only if delivery succeeds. */
  /** The optional receipt is adapter-owned (typically WeakMap-backed); callers must preserve its object identity. */
  reply(request: ChatMessage, text: string, onNativeId?: (outgoingId: string) => void, onReceipt?: (receipt: ReplyReceipt) => void): Effect.Effect<void, Error>
  /** Replace the response associated with this exact adapter-issued logical response. No fallback send is implied. */
  editReply?(request: ChatMessage, text: string, receipt: ReplyReceipt, onNativeId?: (outgoingId: string) => void): Effect.Effect<void, Error>
  /** Confirm a plain 1:1 turn is conversation, not an instruction to save/read/erase notes or history.
   * Adapters defer its evidence body until this authenticated receipt is confirmed. */
  recordDirectOriginal?(request: ChatMessage): Effect.Effect<void, Error>
  /** Optional fresh proof that an author is absent from this admitted live group; never cached. */
  confirmNoteAuthorAbsent?(request: ChatMessage, author: string): Effect.Effect<boolean, Error>
  /** Optional account namespace and author for this admitted live request; never inferred from a label. */
  memoryIdentity?(request: ChatMessage): MemoryIdentity | undefined
  /** Optional synchronous presentation hook; default delivery is readable plain text. */
  formatSummary?(report: SummaryReport): string
}
export interface SummaryProvider {
  /** JSON array of chronological { time, speaker, text, senderHash? } records; no credentials or routing IDs. */
  summarize(transcript: string, language?: LanguageContext, repair?: "repair-empty"): Effect.Effect<Summary, Error>
  /** Combine summaries of adjacent transcript batches. On either writer, repair-empty requests a new body for exactly the same input. */
  merge?(summaries: readonly Summary[], language?: LanguageContext, repair?: "repair-empty"): Effect.Effect<Summary, Error>
  /** Optional: identify discussion topics using only bounded, anonymized per-speaker examples. */
  describeTopics?(input: TopicInput, language?: LanguageContext): Effect.Effect<TopicReport, Error>
  /** Optional model-led interpretation, synthesis and independent check over a scoped window. */
  readonly windowReasoner?: WindowReasoner
  /** Optional tool-free selection of original records for a bounded final answer. */
  selectEvidence?(input: AnswerInput, language?: LanguageContext): Effect.Effect<EvidenceSelection, Error>
  /** Optional semantic interpreter for bounded native continuations; receives no native IDs. */
  planFollowUp?(input: FollowUpInput, language?: LanguageContext): Effect.Effect<FollowUpPlan, Error>
  /** Independently support-check a context reply against prior dialogue and displayed report facts. */
  verifyFollowUp?(input: FollowUpVerification, language?: LanguageContext): Effect.Effect<boolean, Error>
  /** Optional grounded answer over the exact supplied chronological records. */
  answer?(input: AnswerInput, language?: LanguageContext): Effect.Effect<Answer, Error>
  /** Optional non-exhaustive comparison after candidate overflow; requires selectEvidence and reviewAnswer.
   * May propose supported examples, or decline a question that needs a complete comparison. */
  answerExamples?(input: ExampleAnswerInput, language?: LanguageContext): Effect.Effect<Answer, Error>
  /** Certify that cited originals support the proposal. Without either review method only a whole-message quote can be posted. */
  verifyAnswer?(check: AnswerVerification, language?: LanguageContext): Effect.Effect<boolean, Error>
  /** Optional structured review replacing verifyAnswer for grounded answers. */
  reviewAnswer?(check: AnswerVerification, language?: LanguageContext): Effect.Effect<AnswerReviewDecision, Error>
  /** Optional informational answer; context is bounded, scoped and separate from historical evidence. */
  answerGeneral?(question: string, language?: LanguageContext, subject?: QuotedSubject, ambientContext?: AmbientContext, publicCapabilities?: readonly string[]): Effect.Effect<GeneralAnswer, Error>
  /** Optional two-phase interpretation of an explicitly addressed human quote. Authorization receives no quote or history. */
  planQuotedTask?(input: QuotedAuthorizeInput | QuotedResolveInput, language?: LanguageContext): Effect.Effect<QuotedAuthorizeResult | QuotedResolveResult, Error>
  /** Optional tool-free weather request planner. Inputs contain only current text and bounded weather context. */
  planWeather?(input: WeatherPlanInput, language?: LanguageContext): Effect.Effect<WeatherPlan, Error>
  /** Optional weather-specific writer and independent support-checker over one normalized API packet. */
  answerWeather?(input: WeatherAnswerPacket, language?: LanguageContext): Effect.Effect<WeatherAnswer, Error>
  verifyWeatherAnswer?(input: WeatherAnswerCheck, language?: LanguageContext): Effect.Effect<boolean, Error>
  /** Strict tool-free calculation planner, writer, and independent answer verifier. */
  planCalculation?(input: CalculationInput, language?: LanguageContext): Effect.Effect<CalculationPlan, Error>
  answerCalculation?(input: CalculationPacket, language?: LanguageContext): Effect.Effect<CalculationAnswer, Error>
  verifyCalculation?(input: { readonly packet: CalculationPacket; readonly answer: string }, language?: LanguageContext): Effect.Effect<boolean, Error>
  /** A fresh request carries only the utterance. A native scope reply may also name the missing summary argument. */
  planIntent?(utterance: string, language?: LanguageContext, missingSummaryArgument?: SummarySlot["missing"], parentContext?: import("../interaction/intent.js").IntentParentContext, clock?: import("../conversation/windows.js").IntentClockContext, addressedForm?: string): Effect.Effect<IntentPlan, Error>
  /** Propose 1-based slots. The host resolves them only against the exact presented notes. */
  pickMemories?(input: MemoryQuery, language?: LanguageContext): Effect.Effect<readonly number[], Error>
}
export interface BotOptions extends BotPersona {
  /** Authorized direct peer IDs, or the sole entry "*" for an explicitly account-wide listener. Omitted means none. */
  readonly allowedDirectChats?: readonly string[]
  /** Soft per-sender message limit per rolling five minutes; accepted jobs run to completion. */
  readonly rateLimit?: RateLimitOptions
  /** Optional explicit-URL reader. Never made available as a model tool. */
  readonly linkReader?: LinkReader
  readonly memory?: MemoryStore
  /** Optional explicit weather capability; omitted means no weather network access. */
  readonly weather?: WeatherService
  /** Optional deterministic calculator. The library never creates one implicitly. */
  readonly calculator?: CalculatorService
  /** Used when no history language is known, including for help. Defaults to English. */
  readonly defaultLanguage?: string
  readonly maxMessages?: number
  readonly maxMonthMessages?: number
  readonly maxTranscriptChars?: number
  /** Optional trusted-host observer; receives bounded stage metadata only. */
  readonly routingTrace?: RoutingTrace
}
