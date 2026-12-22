import { Cause, Clock, Effect, Fiber, Option, Schema } from "effect"
import type { ChatDriver, SummaryProvider, BotOptions } from "./ports/capabilities.js"
import { messageBody, type ChatMessage } from "./message.js"
import { scopeHistory } from "./conversation/history.js"
import { routeMessage, type Route } from "./routing.js"
import { AskReplies, type ReplyTarget } from "./conversation/ask-replies.js"
import { appendStandaloneTurn } from "./conversation/dialogue.js"
import { MAX_MESSAGES, parseCalendarWindow, type QuotedNeighborhood } from "./conversation/windows.js"
import { senderHashOf, redactSenderHashes } from "./evidence/sender-privacy.js"
import { languageCode, questionLanguage } from "./i18n/language.js"
import { mentionText, replyText, uiLanguage } from "./i18n/catalog.js"
import { addressedAction, fillSummaryScope } from "./interaction/addressed.js"
import { addressedText } from "./interaction/bot-name.js"
import { readPersona } from "./interaction/persona.js"
import { DispatchQueue } from "./runtime/dispatch-queue.js"
import { RequestRevisions } from "./runtime/request-revisions.js"
import { makeTaskRunner } from "./runtime/execute-task.js"
import { withTyping } from "./runtime/typing.js"
import { ListenerRateLimit, quotaNotice, quotaSubject } from "./runtime/rate-limit.js"
import { MAX_NOTE_CHARS, publicMemoryLabel } from "./ports/memory.js"
import { parseWindow } from "./conversation/windows.js"
import { isEligibleQuotedOriginal, QuotedAuthorizeResultSchema, QuotedResolveResultSchema, quotedSubject, sameQuotedSnapshot } from "./interaction/quoted-task.js"
import type { SummaryDecision } from "./summary/scope.js"
import { makeWeatherHandler } from "./weather/handler.js"
import { emitRoutingTrace } from "./ports/routing-trace.js"
import { type CalculationInput, CalculationInputSchema, CalculationPacketSchema, resolveCalculationPlan, calculationAnswerCoversFinals, calculationPlanUsesDependencies, validRateProvenance, expressionCurrencies, completeAdjacentCurrencyRates, rejectedPlanExpressions, checkedCalculatorFunctionGuidance, type CalculationPacket } from "./calculation.js"

export type { TopicInput, TopicReport } from "./evidence/activity-topics.js"
export { SummarySchema, type Summary } from "./summary/content.js"
export type { UnifiedData, ChatMessage, PlatformParser } from "./message.js"
export type { BotMood, BotPersona } from "./interaction/persona.js"
export type { ParticipantHint } from "./evidence/participants.js"
export type { RateLimitOptions } from "./runtime/rate-limit.js"
export type { LinkReader } from "./ports/link-reader.js"
export type { WindowReasoner, WindowScope, WindowFrame, WindowPacket, WindowDraft, WindowRoute } from "./evidence/window-reasoning.js"
export type { LanguageContext, ReplyLanguage } from "./i18n/language.js"
export type { IntentPlan } from "./interaction/intent.js"
export type { QuotedSubject, QuotedAuthorizeInput, QuotedAuthorizeResult, QuotedResolveInput, QuotedResolveResult } from "./interaction/quoted-task.js"
export type { SummarySlot } from "./summary/scope.js"
export type { MemoryIdentity, MemoryQuery, MemoryScope, MemoryStore } from "./ports/memory.js"
export type { SummaryReport } from "./summary/render.js"
export { AnswerReviewSchema, AnswerSchema, GeneralAnswerSchema, type AnswerReviewDecision, type Answer, type AnswerInput, type AnswerVerification, type DialogueContext, type DialogueTurn, type EvidenceSelection, type ExampleAnswerInput, type ExampleScope, type FollowUpInput, type FollowUpPlan, type FollowUpVerification, type GeneralAnswer } from "./evidence/questions.js"
export { MAX_MESSAGES } from "./conversation/windows.js"
export { makeReplyReceipt } from "./ports/capabilities.js"
export type { ChatDriver, HistoryPage, HistoryQuery, ReplyReceipt, SummaryProvider, BotOptions } from "./ports/capabilities.js"
export type { WeatherData, WeatherMetric, WeatherMode, WeatherPlace, WeatherQuery, WeatherService, WeatherUnits } from "./ports/weather.js"
export type { ChatChoice, ChatGrant, ChatInventory, ChatSelection } from "./ports/chat-selection.js"

interface Incoming { readonly message: ChatMessage; readonly route: Route<ReplyTarget>; readonly retryAt?: number; readonly current: () => boolean; readonly deliveryCheckpoint: number }

export const runBot = Effect.fn("ChatLasso.run")(function*(driver: ChatDriver, provider: SummaryProvider, options: BotOptions = {}) {
  const persona = yield* Effect.try({ try: () => readPersona(options),
    catch: error => error instanceof Error ? error : new Error("Invalid bot name or mood") })
  const { botName } = persona
  const allowedDirectChats = new Set(options.allowedDirectChats ?? [])
  if (allowedDirectChats.has("*") && allowedDirectChats.size !== 1) return yield* Effect.fail(new Error("An account-wide DM grant cannot be mixed with individual peers."))
  const defaultLanguage = languageCode(options.defaultLanguage ?? "en")
  if (!defaultLanguage) return yield* Effect.fail(new Error("Expected a language code such as en or tr"))
  const max = options.maxMessages ?? MAX_MESSAGES
  const monthMax = options.maxMonthMessages ?? MAX_MESSAGES
  const maxChars = options.maxTranscriptChars ?? 60_000
  if (!Number.isSafeInteger(max) || max < 1 || max > MAX_MESSAGES || !Number.isSafeInteger(monthMax) || monthMax < 1 || monthMax > MAX_MESSAGES || !Number.isSafeInteger(maxChars) || maxChars < 3) {
    return yield* Effect.fail(new Error(`Message limits must be between 1 and ${MAX_MESSAGES}; transcript limit must be at least 3`))
  }
  if (!botName) return yield* Effect.fail(new Error("Active routing requires a public bot name (AI_BOT_NAME)."))
  if (typeof provider.planIntent !== "function") return yield* Effect.fail(new Error("Active routing requires a provider with planIntent."))
  const clock = yield* Clock.Clock
  const quota = yield* Effect.try({ try: () => new ListenerRateLimit(options.rateLimit, () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n)),
    catch: () => new Error("Invalid rate limit: expected a positive integer message allowance.") })
  const jobs = yield* DispatchQueue.make<Incoming>()
  let capacityRejects = 0
  const maintain = Effect.suspend(() => {
    quota.prune()
    const count = capacityRejects; capacityRejects = 0
    return count ? Effect.logWarning(`Chat dispatch capacity rejected ${count} requests`) : Effect.void
  })
  yield* Effect.forkChild(Effect.forever(Effect.andThen(Effect.sleep("5 seconds"), maintain)))
  const replies = new AskReplies(options.routingTrace)
  const revisions = new RequestRevisions<ReplyTarget>(() => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n))
  const feed = driver.run(message => {
    emitRoutingTrace(options.routingTrace, { stage: "core-received", outcome: "accepted", chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId })
    const deliveryCheckpoint = replies.checkpoint()
    // Revision handling requires an actual adapter replacement capability, not metadata alone.
    if (message.revision !== undefined && typeof driver.editReply !== "function") {
      emitRoutingTrace(options.routingTrace, { stage: "source", outcome: "filtered", kind: "edit", chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId })
      return
    }
    const accepted = revisions.accept(message, () => {
      const liveParent = message.replyToId ? replies.lookup(message.chatId, message.threadId, message.replyToId) : undefined
      const retainedParent = message.revision && message.replyToId ? revisions.parentFor(message) : undefined
      const target = liveParent ?? (retainedParent?.key === JSON.stringify([message.chatId, message.threadId, message.replyToId]) &&
        retainedParent.expires > Date.now() ? retainedParent : undefined)
      return routeMessage(message, botName, target, allowedDirectChats)
    })
    if (!accepted) {
      emitRoutingTrace(options.routingTrace, { stage: "source", outcome: "filtered", kind: message.revision ? "edit" : "unknown", chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId })
      return
    }
    if (message.revision) replies.supersedeSource(message)
    const route = accepted.route
    if (!route) { emitRoutingTrace(options.routingTrace, { stage: "parent", outcome: "no-route", parentPresent: !!message.replyToId, chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId }); revisions.finish(message, false); return }
    const routedParent = route.kind === "help" ? undefined : route.target
    emitRoutingTrace(options.routingTrace, { stage: "parent", outcome: routedParent ? "found" : "missing", parentPresent: !!message.replyToId, confirmed: !!routedParent && parentConfirmed(routedParent, message), kind: route.kind, chatId: message.chatId, threadId: message.threadId, sourceId: message.id, parentId: message.replyToId })
    const jobId = JSON.stringify([message.id, message.revision?.sequence ?? 0])
    const status = jobs.admit(JSON.stringify([message.chatId, message.threadId]), jobId, () => {
      if (!accepted.current()) {
        emitRoutingTrace(options.routingTrace, { stage: "source", outcome: "current-drop", kind: message.revision ? "edit" : "unknown", chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
        return
      }
      if (route.kind === "help") return { message, route, current: accepted.current, deliveryCheckpoint }
      const admission = quota.admit(quotaSubject(driver, message))
      emitRoutingTrace(options.routingTrace, { stage: "quota", outcome: admission.kind === "quiet" ? "quiet" : admission.kind === "limited" ? "limited" : "admitted", chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
      if (admission.kind === "quiet") return
      return admission.kind === "limited" ? { message, route, retryAt: admission.retryAt, current: accepted.current, deliveryCheckpoint } : { message, route, current: accepted.current, deliveryCheckpoint }
    })
    if (status !== "accepted") revisions.finish(message, false)
    if (status === "full") capacityRejects++
    if (status === "full") emitRoutingTrace(options.routingTrace, { stage: "quota", outcome: "full", chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
  }, (chat, thread, id) => replies.tracked(chat, thread, id),
    text => addressedText(botName, text) !== undefined).pipe(Effect.tap(() => jobs.end()), Effect.ensuring(maintain))

  const publicCalculatorCapabilities = provider.planCalculation && provider.answerCalculation && provider.verifyCalculation
    ? options.calculator?.publicCapabilities?.slice(0, 4).filter(item => typeof item === "string" && item.length <= 180 && !!item.trim())
    : undefined
  const taskRunner = makeTaskRunner({ driver, provider, memory: options.memory, publicCalculatorCapabilities, ambientReplies: (chatId, threadId, checkpoint) => replies.ambientReplies(chatId, threadId, checkpoint),
    max, monthMax, maxChars, persona: { ...persona, botName }, routingTrace: options.routingTrace }, replies, defaultLanguage)
  const handleTask = (job: Parameters<typeof taskRunner>[0]) => {
    const quoted = job.quoted ?? job.followup?.quoted
    const check = job.quotedCurrent ?? (quoted ? () => driver.quotedOriginal
      ? driver.quotedOriginal(quoted.request).pipe(Effect.map(value => sameQuotedSnapshot(quoted.source, value, quoted.subject)), Effect.catch(() => Effect.succeed(false)))
      : Effect.succeed(false) : undefined)
    return taskRunner({ ...job, quoted,
      quotedCurrent: check ? () => revisions.generate(job.message, Effect.suspend(check)).pipe(Effect.map(result => Option.isSome(result) && result.value)) : undefined,
      isCurrent: () => revisions.isCurrent(job.message), generate: effect => revisions.generate(job.message, effect) })
  }
  const parentConfirmed = (parent: ReplyTarget, message: ChatMessage) => replies.confirmedForSource(parent, message) ||
    !!message.revision && revisions.authorizedParent(message, parent) && parent.expires > Date.now()

  const sendReply = (message: ChatMessage, text: string, origin?: Parameters<AskReplies["send"]>[3]) =>
    replies.send(driver, message, text, origin, () => revisions.isCurrent(message), options.routingTrace)

  const weatherHandler = makeWeatherHandler({ provider, weather: options.weather, botName, mood: persona.mood,
    generate: (message, effect) => revisions.generate(message, effect),
    presentation: message => revisions.generate(message, driver.history(message, { limit: 50 }).pipe(
      Effect.map(page => scopeHistory(page.messages, message, { limit: 50 }, page.complete, text => addressedText(botName, text) !== undefined).messages
        .map(row => messageBody(row)).filter(text => !!text).slice(-8).map(text => text.slice(0, 160))),
      Effect.catchCause(cause => Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed([] as string[]))))
      .pipe(Effect.map(value => Option.getOrElse(value, () => [] as string[]))),
    send: sendReply,
    ordinary: (message, utterance, language, _parent, current, deliveryCheckpoint) =>
      handleAddressed(message, utterance, language, undefined, current, undefined, deliveryCheckpoint) })
  const handleWeather = (message: ChatMessage, utterance: string, language: string, parent: ReplyTarget | undefined, current: () => boolean, deliveryCheckpoint?: number) =>
    withTyping(driver, message, current, weatherHandler(message, utterance, language, parent,
      () => current() && (!parent || parentConfirmed(parent, message)), deliveryCheckpoint))

  const summaryStep = (message: ChatMessage, root: ChatMessage, language: string, step: SummaryDecision) =>
    step.kind === "summary" ? handleTask({ message, task: { ...step, root, language } }) :
      sendReply(message, mentionText(language).summaryScope(step.slot, botName, driver.providesReplyIds === true), { kind: "summary-scope", root, language, slot: step.slot })

  const handleQuoted = Effect.fnUntraced(function*(message: ChatMessage, utterance: string, language: string, current: () => boolean, deliveryCheckpoint: number): Effect.fn.Return<boolean, Error> {
    const ui = mentionText(language)
    if (!provider.planQuotedTask) return false
    if (!message.replyToId) return false
    const authorization = yield* revisions.generate(message, provider.planQuotedTask({ phase: "authorize", utterance }, { language, botName })
      .pipe(Effect.map(value => Schema.decodeUnknownOption(QuotedAuthorizeResultSchema, { onExcessProperty: "error" })(value)),
        Effect.catch(() => Effect.succeed(Option.none()))))
    if (Option.isNone(authorization) || !current()) return true
    const authorize = authorization.value
    if (Option.isNone(authorize)) { yield* sendReply(message, ui.quotedUnavailable); return true }
    const permission = authorize.value.kind
    if (permission === "privateIdentity") return true
    if (permission === "ordinary") return false
    if (permission === "clarify") { yield* sendReply(message, ui.clarify); return true }
    if (permission === "refuse") { yield* sendReply(message, replyText(language).generalRefused); return true }
    if (permission === "remember" && message.revision) { yield* sendReply(message, ui.editedNote); return true }
    if (!driver.quotedOriginal) { yield* sendReply(message, ui.quotedUnavailable); return true }
    const lookup = yield* revisions.generate(message, driver.quotedOriginal(message).pipe(Effect.catch(() => Effect.succeed(undefined))))
    if (Option.isNone(lookup) || !current()) return true
    const original = lookup.value
    if (!original || !isEligibleQuotedOriginal(message, original)) { yield* sendReply(message, ui.quotedUnavailable); return true }
    if (typeof original.text === "string" && original.text.length > 4_000) { yield* sendReply(message, ui.quotedTooLarge); return true }
    const subject = quotedSubject(original)
    if (!subject) { yield* sendReply(message, ui.quotedUnavailable); return true }
    const resolveInput = { phase: "resolve" as const, utterance, subject, permission }
    if (JSON.stringify(resolveInput).length > maxChars) { yield* sendReply(message, ui.quotedTooLarge); return true }
    const resolution = yield* revisions.generate(message, provider.planQuotedTask(resolveInput, { language, botName })
      .pipe(Effect.map(value => Schema.decodeUnknownOption(QuotedResolveResultSchema, { onExcessProperty: "error" })(value)),
        Effect.catch(() => Effect.succeed(Option.none()))))
    if (Option.isNone(resolution) || !current()) return true
    const resolved = resolution.value
    const stillCurrent = () => revisions.generate(message, driver.quotedOriginal!(message).pipe(
      Effect.map(value => sameQuotedSnapshot(original, value, subject)), Effect.catch(() => Effect.succeed(false)))
    ).pipe(Effect.map(result => Option.isSome(result) && result.value))
    const quoteContext = { request: message, source: original, subject }
    if (Option.isNone(resolved)) { yield* sendReply(message, ui.clarify); return true }
    const result = resolved.value
    if (result.kind === "remember") {
      if (permission !== "remember" || message.revision || result.text.length > MAX_NOTE_CHARS || !result.text.trim() ||
          result.text !== result.text.trim() || !subject.text.includes(result.text)) { yield* sendReply(message, message.revision ? ui.editedNote : ui.clarify); return true }
      const identity = yield* Effect.try({ try: () => driver.memoryIdentity?.(message), catch: () => new Error("Unavailable requester identity") })
        .pipe(Effect.catch(() => Effect.succeed(undefined)))
      const validIdentity = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 512 && !value.includes("\0")
      if (!options.memory || !identity || !validIdentity(identity.namespace) || !validIdentity(identity.author)) { yield* sendReply(message, ui.unavailable); return true }
      if (!current() || !(yield* stillCurrent())) { yield* sendReply(message, ui.quotedUnavailable); return true }
      const saved = yield* options.memory.add({ namespace: identity.namespace, chatId: message.chatId, threadId: message.threadId }, identity.author, result.text,
        { savedByLabel: publicMemoryLabel(message.speaker), sourceLabel: publicMemoryLabel(original.speaker), sourceTime: original.timestamp })
      if (!current()) return true
      yield* sendReply(message, saved === "added" ? ui.added : saved === "duplicate" ? ui.duplicate : saved === "full" ? ui.full : ui.failed)
      return true
    }
    if (permission !== "respond" && permission !== "remember") { yield* sendReply(message, ui.clarify); return true }
    if (result.kind === "link") {
      if (permission !== "respond") { yield* sendReply(message, ui.clarify); return true }
      if (!(yield* stillCurrent()) || !current()) { yield* sendReply(message, ui.quotedUnavailable); return true }
      yield* sendReply(message, ui.quotedLinkUnavailable)
      return true
    }
    if (result.kind === "clarify") { yield* sendReply(message, ui.clarify); return true }
    if (result.kind === "refuse") { yield* sendReply(message, replyText(language).generalRefused); return true }
    if (!(yield* stillCurrent()) || !current()) { yield* sendReply(message, ui.quotedUnavailable); return true }
    if (result.kind === "general") {
      if (JSON.stringify({ question: message.text, subject }).length > maxChars) { yield* sendReply(message, ui.quotedTooLarge); return true }
      yield* handleTask({ message, task: { kind: "general", question: message.text, subject }, quotedCurrent: stillCurrent, quoted: quoteContext, deliveryCheckpoint })
      return true
    }
    if (result.kind !== "ask") { yield* sendReply(message, ui.clarify); return true }
    if (JSON.stringify({ question: message.text, subject }).length > maxChars) { yield* sendReply(message, ui.quotedTooLarge); return true }
    const sourceTime = original.timestamp
    const neighborhood: QuotedNeighborhood | undefined = result.window === null ? {
      kind: "quoted-neighborhood", sourceTime, since: sourceTime - 30 * 60_000, until: sourceTime + 30 * 60_000,
      beforeLimit: Math.floor(Math.min(50, max) / 2), afterLimit: Math.ceil(Math.min(50, max) / 2)
    } : undefined
    const window = result.window === null ? { kind: "count" as const, count: Math.min(50, max) } :
      parseWindow(result.window, max) ?? parseCalendarWindow(result.window, message.timestamp)
    if (!window) { yield* sendReply(message, ui.clarify); return true }
    yield* handleTask({ message, task: { kind: "ask", question: message.text, window, ...(result.activity && { activity: result.activity }), ...(neighborhood && { neighborhood }), subject }, quotedCurrent: stillCurrent, quoted: quoteContext, deliveryCheckpoint })
    return true
  })

  // Both ordinary addressing and a new task attached to a scope prompt use the same dispatcher.
  const handleAddressed: (message: ChatMessage, utterance: string, language: string, parent: Exclude<ReplyTarget, { readonly kind: "summary-scope" | "conversation" | "weather" }> | undefined, current: () => boolean, contextParent?: ReplyTarget, deliveryCheckpoint?: number) => Effect.Effect<void, Error> = Effect.fnUntraced(function*(message: ChatMessage, utterance: string, language: string,
    parent: Exclude<ReplyTarget, { readonly kind: "summary-scope" | "conversation" | "weather" }> | undefined, current: () => boolean, contextParent?: ReplyTarget, deliveryCheckpoint?: number): Effect.fn.Return<void, Error> {
    const parentContext = contextParent && parentConfirmed(contextParent, message) &&
      (contextParent.kind === "conversation" || contextParent.kind === "standalone")
      ? replies.ownedParent(contextParent, message) : undefined
    const pending = parentContext && contextParent?.kind === "standalone" ? contextParent.pendingCalculation : undefined
    const intentParent = pending ?? (parentContext ? {
      question: parentContext.initiator.text.slice(0, 600),
      response: parentContext.text.slice(0, 600)
    } : undefined)
    const conversationFollowup = parentContext ? { kind: "standalone" as const, language,
      turns: [{ utterance: parentContext.initiator.text, author: "user", reply: parentContext.text, sources: [] }] } : undefined
    const planned = yield* revisions.generate(message, addressedAction({ planner: provider,
      inheritedLanguage: parent?.language ?? defaultLanguage,
      memory: options.memory, identity: driver.memoryIdentity && (r => driver.memoryIdentity!(r)),
      confirmNoteAuthorAbsent: driver.confirmNoteAuthorAbsent && ((r, author) => driver.confirmNoteAuthorAbsent!(r, author)), routingTrace: options.routingTrace },
      message, utterance, { language, botName }, max, maxChars, current, intentParent).pipe(
      Effect.catch(() => {
        emitRoutingTrace(options.routingTrace, { stage: "intent", outcome: "invalid", kind: "unknown", chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
        return Effect.succeed({ kind: "reply" as const, text: mentionText(language).failed, language })
      })))
    if (Option.isNone(planned) || !current()) {
      emitRoutingTrace(options.routingTrace, { stage: "source", outcome: "current-drop", chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
      return
    }
    const action = planned.value
    language = action.language ?? language
    if (action.kind === "privateIdentity") return
    if (action.kind === "weather") return yield* handleWeather(message, utterance, language, parent, current, deliveryCheckpoint)
    const calculate = Effect.fnUntraced(function*(reason: "direct" | "calculate" | "unknown") {
      const unavailable = reason === "unknown" ? replyText(language).generalUnknown : replyText(language).generalFailed
      const calculator = options.calculator
      if (!calculator || !provider.planCalculation || !provider.answerCalculation || !provider.verifyCalculation) return yield* sendReply(message, unavailable)
      const functionGuidance = checkedCalculatorFunctionGuidance(calculator.functionGuidance)
      const observations: CalculationPacket["observations"][number][] = []
      const observationRounds: number[] = []
      const expressions = new Set<string>()
      let finished = false
      let correction: CalculationInput["correction"]
      let expressionCorrectionUsed = false
      const rejectedCode = (invalid: readonly string[]): CalculationInput["correction"] => {
        const expressions = [...new Set(invalid)].slice(0, 6)
        const names = expressions.flatMap(expression => calculator.unsupportedIdentifiers?.(expression) ?? [])
        return { kind: "invalidExpression", expressions, ...(names.length && {
          unsupportedIdentifiers: [...new Set(names)].slice(0, 8).map(name => name.slice(0, 64))
        }) }
      }
      let verifiedSteps: CalculationPacket["steps"]
      for (let round = 0; round < 3 && !finished; round++) {
        const input = { utterance, ...(functionGuidance && { functionGuidance }), ...(intentParent && { parent: intentParent }), observations: [...observations], round, ...(correction && { correction }) }
        correction = undefined
        if (JSON.stringify(input).length > maxChars || Option.isNone(Schema.decodeUnknownOption(CalculationInputSchema, { onExcessProperty: "error" })(input))) return yield* sendReply(message, unavailable)
        const planned = yield* revisions.generate(message, provider.planCalculation(input, { language, botName }).pipe(
          Effect.catch(() => Effect.succeed(null))))
        if (Option.isNone(planned) || !current() || (contextParent && !parentConfirmed(contextParent, message))) return
        if (planned.value === null) return yield* sendReply(message, unavailable)
        const resolvedPlan = resolveCalculationPlan(planned.value)
        if (!resolvedPlan) {
          const invalid = calculator.preflight ? rejectedPlanExpressions(planned.value) : []
          if (invalid.length && !expressionCorrectionUsed && round < 2) {
            expressionCorrectionUsed = true
            correction = rejectedCode(invalid)
            continue
          }
          if (!expressionCorrectionUsed && observations.length && round < 2) {
            correction = "invalidPlan"
            continue
          }
          return yield* sendReply(message, unavailable)
        }
        const plan = typeof calculator.calculateWithBreakdown === "function"
          ? completeAdjacentCurrencyRates(resolvedPlan) : resolvedPlan
        if (plan.kind === "calculate" && typeof calculator.preflight === "function") {
          const invalid = plan.calls.flatMap((call, index) => calculator.preflight!({ expression: call.expression, currencies: call.currencies },
            index === plan.calls.length - 1 ? plan.steps?.map(step => step.expression) : undefined).slice(0, 6))
          if (invalid.length) {
            if (expressionCorrectionUsed || round >= 2) return yield* sendReply(message, unavailable)
            expressionCorrectionUsed = true
            correction = rejectedCode(invalid)
            continue
          }
        }
        if (plan.kind === "nonQuantitative") {
          if (pending && round === 0 && (action.kind === "chat" || action.kind === "clarify")) return "unrelated" as const
          return yield* sendReply(message, unavailable)
        }
        if (plan.kind === "clarify") {
          if (reason === "direct" && round === 0 && !plan.question) continue
          if (reason === "direct" && !observations.length && plan.question) {
            const text = plan.question
            if (text !== text.trim() || !/^[^?？؟\x00-\x1f\x7f]+[?？؟]$/u.test(text)) {
              return yield* sendReply(message, mentionText(language).clarify)
            }
            const clarifications = pending
              ? [...(pending.clarifications ?? []), { prompt: pending.response, answer: utterance }] : []
            const question = pending?.question ?? message.text
            if (question.length > 600 || utterance.length > 600 || clarifications.length > 4) {
              return yield* sendReply(message, unavailable)
            }
            return yield* sendReply(message, text, { kind: "standalone", language,
              pendingCalculation: { question, response: text, clarifications },
              turns: appendStandaloneTurn([], utterance, text) })
          }
          if (observations.length) {
            if (reason !== "direct" || observations.some(item => item.request.final)) return yield* sendReply(message, unavailable)
            if (round < 2) {
              correction = "missingInputs"
              continue
            }
          }
          return yield* sendReply(message, reason === "unknown" ? unavailable : mentionText(language).clarify)
        }
        if (plan.kind === "unavailable") return yield* sendReply(message, unavailable)
        if (plan.kind === "finish") {
          if (!observations.some(observation => observation.request.final)) return yield* sendReply(message, unavailable)
          finished = true
          break
        }
        if (observations.length + plan.calls.length > 6) return yield* sendReply(message, unavailable)
        if (plan.calls.some(call => expressions.has(call.expression))) correction = "repeatedCall"
        else if (!plan.more && !calculationPlanUsesDependencies(observations, observationRounds,
          plan.calls.map(call => call.expression), round)) correction = "unusedResult"
        if (correction) {
          if (round < 2) continue
          return yield* sendReply(message, unavailable)
        }
        for (const call of plan.calls) {
          expressions.add(call.expression)
          const request = { expression: call.expression, currencies: call.currencies }
          if (plan.steps?.length) {
            if (!call.final || typeof calculator.calculateWithBreakdown !== "function" || observations.length + 1 + plan.steps.length > 6) return yield* sendReply(message, unavailable)
            const detailed = yield* revisions.generate(message, calculator.calculateWithBreakdown(request, plan.steps.map(step => step.expression))
              .pipe(Effect.catch(() => Effect.succeed(undefined))))
            if (Option.isNone(detailed) || !current() || (contextParent && !parentConfirmed(contextParent, message))) return
            const result = detailed.value
            if (!result || !Array.isArray(result.steps) || result.steps.length !== plan.steps.length || !validRateProvenance(request, result.result)) return yield* sendReply(message, unavailable)
            const steps = plan.steps.map((step, index) => {
              const stepRequest = { expression: step.expression, currencies: expressionCurrencies(step.expression) }
              const stepResult = result.steps[index]
              return stepResult && validRateProvenance(stepRequest, stepResult)
                ? { label: step.label, request: { ...stepRequest, final: false }, result: stepResult }
                : undefined
            })
            if (steps.some(step => !step)) return yield* sendReply(message, unavailable)
            observations.push({ request: { ...request, final: call.final, ...(call.period && { period: call.period }) }, result: result.result })
            verifiedSteps = steps as NonNullable<typeof verifiedSteps>
          } else {
            const result = yield* revisions.generate(message, calculator.calculate(request).pipe(Effect.catch(() => Effect.succeed(undefined))))
            if (Option.isNone(result) || !current() || (contextParent && !parentConfirmed(contextParent, message))) return
            if (!result.value || !validRateProvenance(request, result.value)) return yield* sendReply(message, unavailable)
            observations.push({ request: { ...request, final: call.final, ...(call.period && { period: call.period }) }, result: result.value })
          }
          observationRounds.push(round)
          const rateDates = new Set([...observations, ...(verifiedSteps ?? [])].filter(item => item.request.currencies.length).map(item => item.result.rateDate))
          if (rateDates.size > 1 || (rateDates.has(undefined) && [...observations, ...(verifiedSteps ?? [])].some(item => item.request.currencies.length))) return yield* sendReply(message, unavailable)
        }
        if (!plan.more) {
          if (!observations.some(observation => observation.request.final)) return yield* sendReply(message, unavailable)
          finished = true
        } else if (round === 2 || observations.length >= 6) return yield* sendReply(message, unavailable)
      }
      if (!finished || !current() || (contextParent && !parentConfirmed(contextParent, message))) return
      const rawPacket = { utterance, ...(functionGuidance && { functionGuidance }), ...(intentParent && { parent: intentParent }), observations: [...observations], ...(verifiedSteps && { steps: verifiedSteps }) }
      const decodedPacket = Schema.decodeUnknownOption(CalculationPacketSchema, { onExcessProperty: "error" })(rawPacket)
      if (Option.isNone(decodedPacket)) return yield* sendReply(message, unavailable)
      const packet = decodedPacket.value
      const answer = yield* revisions.generate(message, provider.answerCalculation(packet, { language, botName }).pipe(Effect.catch(() => Effect.succeed(undefined))))
      if (Option.isNone(answer) || !current() || (contextParent && !parentConfirmed(contextParent, message))) return
      if (!answer.value) return yield* sendReply(message, unavailable)
      const answerText = answer.value.answer
      const periods = packet.observations.flatMap(({ request }) => {
        if (!request.final || !request.period) return []
        const { count, unit, estimated } = request.period
        const duration = new Intl.NumberFormat(uiLanguage(language) ?? "en", {
          style: "unit", unit, unitDisplay: "long", useGrouping: false
        }).format(count)
        return [`⏱ ${estimated ? "≈ " : ""}${duration}`]
      })
      const finalValue = packet.observations.find(item => item.request.final)?.result.value
      const stepLines = packet.steps?.filter(({ result }) => result.value !== finalValue).map(({ label, request, result }) => {
        const rate = /^\s*1\s*([A-Z]{3})\s*->\s*([A-Z]{3})\s*$/.exec(request.expression)
        if (rate) return `1 ${rate[1]} ≈ ${result.value}`
        return label ? `${label}: ${result.value}` : result.value
      }) ?? []
      const checkedText = [answerText, ...stepLines, ...periods].join("\n")
      if (checkedText.length > 1200) return yield* sendReply(message, unavailable)
      const check = { packet, answer: checkedText }
      const verified = yield* revisions.generate(message, provider.verifyCalculation(check, { language, botName }).pipe(
        Effect.mapError(() => new Error("Calculation verification unavailable")),
        Effect.map(value => value && calculationAnswerCoversFinals(answerText, packet.observations, observationRounds)), Effect.catch(() => Effect.succeed(false))))
      if (Option.isNone(verified) || !current() || (contextParent && !parentConfirmed(contextParent, message))) return
      if (!verified.value) return yield* sendReply(message, unavailable)
      const rateDate = packet.observations.find(item => item.request.currencies.length)?.result.rateDate
      const attribution = rateDate ? `ECB · ${rateDate}` : ""
      const text = [checkedText, attribution].filter(Boolean).join("\n")
      return yield* sendReply(message, text, { kind: "standalone", language, turns: appendStandaloneTurn([], utterance, text) })
    })
    if (action.kind === "calculate") return yield* withTyping(driver, message, current, calculate("direct").pipe(Effect.asVoid))
    if (pending && (action.kind === "chat" || action.kind === "clarify")) {
      const outcome = yield* withTyping(driver, message, current, calculate("direct"))
      if (outcome !== "unrelated" || !current() || !contextParent || !parentConfirmed(contextParent, message)) return
    }
    if (action.kind === "reply") {
      const sender = senderHashOf(message)
      const text = sender ? redactSenderHashes(action.text, h => h === sender) : action.text
      return yield* sendReply(message, text, "followUp" in action && action.followUp === "answer"
        ? { kind: "standalone", language, turns: appendStandaloneTurn([], utterance, text) } : undefined)
    }
    if (action.kind === "summary-needs-input" || action.kind === "summary") return yield* summaryStep(message, message, language, action)
    // Recheck after classification: an expired quote must not swallow an independently addressed request.
    const confirmedTarget = parent && parentConfirmed(parent, message) ? parent : undefined
    const confirmedContextParent = contextParent && parentConfirmed(contextParent, message) ? contextParent : undefined
    const target = confirmedTarget
    if (target) revisions.authorizeParent(message, target)
    const groundedJob = (grounded: Extract<ReplyTarget, { readonly kind: "grounded" }>, question: string) => {
      const quoted = grounded.quoted
      return handleTask({ message, followup: grounded, inheritWindow: true, deliveryCheckpoint,
        ...(quoted && { quoted, quotedCurrent: () => driver.quotedOriginal
          ? driver.quotedOriginal(quoted.request).pipe(Effect.map(value => sameQuotedSnapshot(quoted.source, value, quoted.subject)), Effect.catch(() => Effect.succeed(false)))
          : Effect.succeed(false) }),
        task: { kind: "ask", question, window: grounded.window, ...(grounded.neighborhood && { neighborhood: grounded.neighborhood }),
          ...(quoted && { subject: quoted.subject }) } })
    }
    const conversationalParent = confirmedContextParent ?? confirmedTarget
    const ambientParent = conversationalParent?.kind === "conversation" || conversationalParent?.kind === "standalone"
      ? () => current() && parentConfirmed(conversationalParent, message) ? replies.ownedParent(conversationalParent, message) : undefined
      : undefined
    if (action.kind === "clarify") {
      if (target?.kind === "grounded") return yield* groundedJob(target, message.text)
      if (!ambientParent) return yield* sendReply(message, mentionText(language).clarify)
      return yield* handleTask({ message, task: { kind: "general", question: message.text }, ambientParent, deliveryCheckpoint })
    }
    if (action.kind === "chat") {
      if (message.isDirect && !message.revision && driver.recordDirectOriginal) yield* driver.recordDirectOriginal(message)
      if (target?.kind === "grounded") return yield* groundedJob(target, message.text)
      const recoverCalculation = !contextParent && !parent && !message.replyToId && options.calculator &&
        provider.planCalculation && provider.answerCalculation && provider.verifyCalculation
        ? (reason: "unknown" | "calculate") => calculate(reason).pipe(Effect.as(true))
        : undefined
      return yield* handleTask({ message, task: { kind: "general", question: message.text, language }, recoverCalculation,
        followup: target?.kind === "standalone" ? { ...target, language } : undefined,
        ambientParent, deliveryCheckpoint })
    }
    const inherit = !action.explicitWindow && target?.kind === "grounded" ? target : undefined
    if (inherit) return yield* groundedJob(inherit, message.text)
    return yield* handleTask({ message, task: { kind: "ask", window: action.window, question: message.text, language, ...(action.activity && { activity: action.activity }) },
      followup: target ? { ...target, language } : conversationFollowup ? { ...conversationFollowup, language } : undefined, deliveryCheckpoint,
      ...(!action.explicitWindow && { autoSearch: true as const }) })
  })

  const handle = Effect.fnUntraced(function*({ message, route, retryAt, current, deliveryCheckpoint }: Incoming) {
    if (!current()) {
      emitRoutingTrace(options.routingTrace, { stage: "source", outcome: "current-drop", kind: message.revision ? "edit" : "unknown", chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
      return
    }
    if (route.kind === "help") return yield* sendReply(message, mentionText(defaultLanguage).help(botName))
    const { utterance, target: parent } = route
    if (retryAt !== undefined) {
      if (parent && (route.kind === "continue" || parent.kind === "summary-scope") && !parentConfirmed(parent, message)) return
      const language = parent && parentConfirmed(parent, message) && "language" in parent ? parent.language : questionLanguage(utterance, defaultLanguage)
      const notice = quotaNotice(language, quota.retrySeconds(retryAt))
      if (notice && current()) yield* sendReply(message, notice)
      return
    }
    if (parent?.kind === "summary-scope") {
      if (!parentConfirmed(parent, message)) return
      const interpreted = yield* revisions.generate(message, fillSummaryScope(provider, parent.slot, utterance, { language: parent.language, botName }, parent.root.timestamp, max, maxChars))
      if (Option.isNone(interpreted) || !current() || !parentConfirmed(parent, message)) return
      if (interpreted.value.kind === "privateIdentity") return
      if (interpreted.value.kind === "not-argument" && route.kind === "addressed") {
        return yield* handleAddressed(message, utterance, questionLanguage(utterance, defaultLanguage), undefined, current, undefined, deliveryCheckpoint)
      }
      if (parent.state === "delivered" && !replies.consumeScope(parent, message)) return
      revisions.authorizeParent(message, parent)
      return yield* summaryStep(message, parent.root, parent.language, interpreted.value.kind === "not-argument"
        ? { kind: "summary-needs-input", slot: parent.slot } : interpreted.value)
    }
    if (route.kind === "continue") {
      const prior = parent
      if (!prior || !parentConfirmed(prior, message)) return
      revisions.authorizeParent(message, prior)
      if (prior.kind === "weather") return yield* handleWeather(message, utterance, prior.language, prior, current, deliveryCheckpoint)
      if (prior.kind === "conversation") return yield* handleAddressed(message, utterance, questionLanguage(utterance, defaultLanguage), undefined, current, prior, deliveryCheckpoint)
      if (prior.kind === "standalone") return yield* handleAddressed(message, utterance, prior.language, prior, current, prior, deliveryCheckpoint)
      return yield* handleAddressed(message, utterance, prior.language, prior, () => current() && parentConfirmed(prior, message), undefined, deliveryCheckpoint)
    }
    const confirmedParent = parent && parentConfirmed(parent, message) ? parent : undefined
    const language = confirmedParent && "language" in confirmedParent ? confirmedParent.language : questionLanguage(utterance, defaultLanguage)
    if (route.kind === "addressed" && confirmedParent?.kind === "weather")
      return yield* handleWeather(message, utterance, confirmedParent.language, confirmedParent, current, deliveryCheckpoint)
    if (route.kind === "addressed" && message.replyToId && !confirmedParent) {
      // Only planning/lookup is cancellable. A dispatched native send must retain its settled identity.
      if ((yield* handleQuoted(message, utterance, language, current, deliveryCheckpoint)) || !current()) return
    }
    return yield* handleAddressed(message, utterance, language,
      confirmedParent && confirmedParent.kind !== "weather" && confirmedParent.kind !== "conversation" ? confirmedParent : undefined,
      current, confirmedParent, deliveryCheckpoint)
  })
  const workers = yield* jobs.runWorkers(queued => handle(queued).pipe(
    Effect.catchCause(cause => Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logWarning("Could not deliver a chat reply")),
    Effect.ensuring(Effect.sync(() => revisions.finish(queued.message, true)))
  )).pipe(Effect.forkChild)
  // Ensure consumers are waiting before a synchronous finite feed can close the ready queue.
  yield* Effect.yieldNow
  // Finite feeds drain every admitted job. A disconnect error or interruption cancels all runners.
  yield* feed
  yield* Fiber.join(workers)
})
