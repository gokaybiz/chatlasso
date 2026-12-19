import { Cause, DateTime, Effect, Option, Schema } from "effect"
import type { ChatDriver, SummaryProvider } from "../ports/capabilities.js"
import { publicMemoryLabel, type MemoryStore } from "../ports/memory.js"
import type { BotPersona } from "../interaction/persona.js"
import { assertsBotIdentity } from "../interaction/bot-disclosure.js"
import { addressedText } from "../interaction/bot-name.js"
import type { ChatMessage } from "../message.js"
import { scopeHistory } from "../conversation/history.js"
import { botReply, MAX_ANSWER_CHARS, type BotReply } from "../conversation/reply.js"
import type { AskOrigin, AskReplies, QuotedContext, OwnedReplyContext } from "../conversation/ask-replies.js"
import { appendStandaloneTurn, appendTurn, prepareFollowUpInput, prepareQuestion, sourceRefs, type SourceRef } from "../conversation/dialogue.js"
import { MAX_AUTOMATIC_HISTORY_MESSAGES, largerWindow, timeSince, type HistoryWindow, type QuotedNeighborhood } from "../conversation/windows.js"
import { activityIntent, activityResult } from "../evidence/activity.js"
import type { ActivitySnapshot } from "../evidence/activity-reference.js"
import { canonicalHash, senderHashOf, redactSenderHashes } from "../evidence/sender-privacy.js"
import { omitInventedOrdinals } from "../evidence/source-markers.js"
import { answerQuestion, decodeFollowUpPlan, GeneralAnswerSchema, MAX_AMBIENT_MESSAGES, type AmbientContext, type AnswerInput, type FollowUpPlan, type FollowUpVerification } from "../evidence/questions.js"
import type { WindowScope } from "../evidence/window-reasoning.js"
import { questionLanguage, selectLanguage } from "../i18n/language.js"
import { mentionText, projectReply, replyText } from "../i18n/catalog.js"
import { summarizeRecords } from "../summary/batches.js"
import type { Summary } from "../summary/content.js"
import { renderSummary, type SummaryReport } from "../summary/render.js"
import type { SummaryWindow } from "../summary/scope.js"
import type { QuotedSubject } from "../interaction/quoted-task.js"
import { emitRoutingTrace, type RoutingTrace } from "../ports/routing-trace.js"

type Task = { kind: "summary"; window: SummaryWindow; root: ChatMessage; language: string } | { kind: "ask"; window: HistoryWindow; question: string; neighborhood?: QuotedNeighborhood; subject?: QuotedSubject } | { kind: "general"; question: string; subject?: QuotedSubject }
interface Job {
  message: ChatMessage; task: Task; followup?: AskOrigin
  deliveryCheckpoint?: number
  /** Inherit the confirmed parent's cutoff unless a different scope was requested. */
  inheritWindow?: boolean
  /** A chat intent may edit a quoted grounded draft but never authorizes reading its archive. */
  dialogueOnly?: true
  /** Host-only opt-in for geometrically widening a fresh, unscoped historical question. */
  autoSearch?: true
  isCurrent?: () => boolean
  generate?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>
  quotedCurrent?: () => Effect.Effect<boolean, Error>
  quoted?: QuotedContext
  /** A just-confirmed native conversational parent, admitted only for this exact general-answer task. */
  ambientParent?: () => OwnedReplyContext | undefined
  /** Fresh addressed general tasks may escalate only typed calculation outcomes. */
  recoverCalculation?: (reason: "unknown" | "calculate" | "audit") => Effect.Effect<boolean, Error>
}

function referenceFor(job: Job): AskOrigin | undefined {
  const prior = job.followup
  if (!prior || prior.kind === "standalone" || job.inheritWindow) return prior
  if (job.task.kind !== "ask") return
  // New count/date, new evidence scope. Keep what was said, not the old report, focus or citation slots.
  return { kind: "grounded", root: job.message, window: job.task.window, question: job.task.question,
    language: prior.language, turns: prior.turns.map(t => ({ ...t, sources: [] })), ...(prior.quoted && { quoted: prior.quoted }) }
}
interface ReportReply extends BotReply { readonly generalStatus?: "unknown" | "calculate"; readonly standalone?: true; readonly sources?: readonly SourceRef[]; readonly activity?: ActivitySnapshot; readonly language?: string; readonly retryableMissing?: true; readonly inspected?: number; readonly exhausted?: true; readonly effectiveWindow?: HistoryWindow }
const MemoryIdentitySchema = Schema.Struct({ namespace: Schema.String, author: Schema.String })

interface TaskContext {
  readonly driver: ChatDriver
  readonly provider: SummaryProvider
  readonly memory?: MemoryStore
  readonly publicCalculatorCapabilities?: readonly string[]
  readonly ambientReplies: (chatId: string, threadId: string, checkpoint: number) => readonly OwnedReplyContext[]
  readonly max: number
  readonly monthMax: number
  readonly maxChars: number
  readonly persona: BotPersona & { readonly botName: string }
  readonly routingTrace?: RoutingTrace
}

const report = Effect.fn("ChatLasso.report")(function*(
  { driver, provider, memory, publicCalculatorCapabilities, ambientReplies, max, monthMax, maxChars, persona, routingTrace }: TaskContext, { message, task, dialogueOnly, autoSearch, quotedCurrent, ambientParent, deliveryCheckpoint }: Job,
  followup: AskOrigin | undefined, fallback: string, privateTags: Set<string>
): Effect.fn.Return<ReportReply, Error> {
  const anchorMessage = task.kind === "summary" ? task.root : followup?.kind === "grounded" ? followup.root : message
  const subject = "subject" in task ? task.subject : followup?.quoted?.subject
  const traceHistory = (outcome: "accepted" | "success" | "failed", count?: number, complete?: boolean,
    historyPhase?: "ambient" | "window" | "quoted-before" | "quoted-after", limit?: number) => emitRoutingTrace(routingTrace, {
    stage: "history", outcome, ...(count !== undefined && { count }), ...(complete !== undefined && { complete }), historyPhase, limit,
    chatId: message.chatId, threadId: message.threadId, sourceId: message.id
  })
  if (subject && quotedCurrent && !(yield* quotedCurrent())) return botReply(replyText(fallback).unconfirmed)
  let ambientContext: AmbientContext | undefined
  const needsAmbient = task.kind === "general"
    ? !!provider.answerGeneral || followup?.kind === "standalone" && !!provider.planFollowUp
    : task.kind === "ask" && (dialogueOnly ? !!followup && !!provider.planFollowUp : !!provider.answer || !!provider.windowReasoner)
  if (needsAmbient) {
    const query = { limit: MAX_AMBIENT_MESSAGES }
    traceHistory("accepted", undefined, undefined, "ambient", query.limit)
    const page = yield* driver.history(message, query).pipe(Effect.catchCause(cause => {
      if (Cause.hasInterrupts(cause)) return Effect.interrupt
      return Effect.succeed(undefined)
    }))
    traceHistory(page ? "success" : "failed", page?.messages.length, page?.complete, "ambient", query.limit)
    const scoped = page ? scopeHistory(page.messages, message, query, page.complete, text => addressedText(persona.botName, text) !== undefined) : undefined
    let notes: AmbientContext["notes"] = []
    if (memory && driver.memoryIdentity) {
      const identity = yield* Effect.try({ try: () => driver.memoryIdentity!(message), catch: () => undefined }).pipe(Effect.catch(() => Effect.succeed(undefined)))
      const validIdentity = Schema.is(MemoryIdentitySchema)(identity) &&
        [identity.namespace, identity.author].every(value => value.length > 0 && value.length <= 512 && value === value.trim() && !/[\p{C}]/u.test(value))
      if (validIdentity && identity) {
        const entries: readonly unknown[] = yield* memory.list({ namespace: identity.namespace, chatId: message.chatId, threadId: message.threadId })
          .pipe(Effect.catch(() => Effect.succeed([])))
        if (entries.length <= 16) {
          const safe = entries.map((entry): AmbientContext["notes"][number] | undefined => {
            if (typeof entry !== "object" || entry === null || !("text" in entry) || typeof entry.text !== "string" ||
                !entry.text.trim() || entry.text.length > 240 || entry.text.includes("\0")) return
            const row = entry as { text: string; savedByLabel?: unknown; sourceLabel?: unknown; sourceTime?: unknown }
            const validLabel = (label: unknown): label is string | undefined => label === undefined || typeof label === "string" && publicMemoryLabel(label) === label
            if (!validLabel(row.savedByLabel) || !validLabel(row.sourceLabel) || row.sourceTime !== undefined && (!Number.isSafeInteger(row.sourceTime) || Option.isNone(DateTime.make(row.sourceTime as number)))) return
            return { text: row.text, ...(row.savedByLabel && { savedByLabel: row.savedByLabel }),
              ...(row.sourceLabel && { sourceLabel: row.sourceLabel }), ...(typeof row.sourceTime === "number" && { sourceTime: row.sourceTime }) }
          })
          if (safe.every((entry): entry is AmbientContext["notes"][number] => entry !== undefined)) notes = safe
        }
      }
    }
    const causalParent = ambientParent?.()
    const owned = ambientReplies(message.chatId, message.threadId, deliveryCheckpoint ?? 0).filter(row =>
      (row.timestamp < message.timestamp && row.initiator.timestamp < message.timestamp ||
        deliveryCheckpoint !== undefined && row.ordinal <= deliveryCheckpoint && Math.floor(row.timestamp / 1_000) === Math.floor(message.timestamp / 1_000) &&
          row.initiator.timestamp <= message.timestamp) ||
      row.id === causalParent?.id && row.replyToId === causalParent.replyToId)
    const knownHumans = new Set((scoped?.messages ?? []).map(row => row.id))
    const initiatingTurns = owned.map(row => row.initiator).filter(row => row.id !== message.id &&
      (!knownHumans.has(row.id) || row.id === causalParent?.initiator.id))
    const messageById = new Map([...(scoped?.messages ?? []), message].map(row => [row.id, row]))
    const humans = [...(scoped?.messages ?? []).filter(row => row.id !== message.id && row.id !== causalParent?.initiator.id), ...initiatingTurns, message]
      .map(row => {
        const source = messageById.get(row.id)
        const senderKey = source ? source.speakerKey === null ? undefined : source.speakerKey ?? senderHashOf(source) :
          "speakerKey" in row ? row.speakerKey ?? row.senderHash : undefined
        const unnamed = source ? source.speakerName == null : "unnamed" in row && row.unnamed === true
        return { id: row.id, replyToId: "replyToId" in row && typeof row.replyToId === "string" ? row.replyToId : undefined, timestamp: row.timestamp,
          speaker: row.speaker, role: "human" as const, text: row.text, ...(unnamed && senderKey && { senderKey, unnamed: true as const }) }
      })
    const bots = owned.map(row => ({ id: row.id, replyToId: row.replyToId, timestamp: row.timestamp,
      speaker: persona.botName, role: "assistant" as const, text: row.text }))
    const chronological = (a: (typeof humans)[number] | (typeof bots)[number], b: (typeof humans)[number] | (typeof bots)[number]) =>
      a.id === message.id ? (b.id === message.id ? 0 : 1) : b.id === message.id ? -1 : a.timestamp - b.timestamp
    const allRecent = [...humans, ...bots].sort(chronological)
    let boundedRecent = allRecent.slice(-MAX_AMBIENT_MESSAGES)
    if (causalParent) {
      const causalIds = new Set([causalParent.id, causalParent.initiator.id])
      const present = new Set(boundedRecent.map(row => row.id))
      boundedRecent = [...boundedRecent, ...allRecent.filter(row => causalIds.has(row.id) && !present.has(row.id))]
        .sort(chronological)
      while (boundedRecent.length > MAX_AMBIENT_MESSAGES) {
        const index = boundedRecent.findIndex(row => !causalIds.has(row.id))
        if (index < 0) break
        boundedRecent.splice(index, 1)
      }
    }
    let boundedNotes = notes
    let trimmed = allRecent.length > MAX_AMBIENT_MESSAGES
    const budget = Math.min(8_000, Math.max(256, Math.floor(maxChars / 3)))
    const projectRecent = (rows: typeof boundedRecent) => {
      const unique = [...new Map(rows.map(row => [row.id, row])).values()]
      const positions = new Map(unique.map((row, i) => [row.id, i + 1]))
      const referenceName = (index: number) => {
        let n = index + 1, suffix = ""
        while (n > 0) { n--; suffix = String.fromCharCode(65 + n % 26) + suffix; n = Math.floor(n / 26) }
        return `Person ${suffix}`
      }
      const anonymous = new Map<string, string>()
      for (const row of unique) if (row.role === "human" && row.unnamed && row.senderKey && !anonymous.has(row.senderKey))
        anonymous.set(row.senderKey, referenceName(anonymous.size))
      return unique.map(row => ({ speaker: row.speaker, role: row.role,
        ...(row.role === "human" && row.unnamed && row.senderKey && anonymous.has(row.senderKey) && { senderRef: anonymous.get(row.senderKey) }),
        text: row.text, ...(row.replyToId && positions.has(row.replyToId) && { replyToPosition: positions.get(row.replyToId) }) }))
    }
    const serialized = () => JSON.stringify({ messages: projectRecent(boundedRecent), notes: boundedNotes })
    while (serialized().length > budget && (boundedRecent.length || boundedNotes.length)) {
      if (boundedRecent.length) boundedRecent = boundedRecent.slice(1)
      else boundedNotes = boundedNotes.slice(1)
      trimmed = true
    }
    const projected = projectRecent(boundedRecent)
    const coverage = trimmed ? "partial/unknown" : page && scoped?.complete ? "complete" : page ? "partial/unknown" : "unavailable"
    ambientContext = { messages: projected, coverage, notes: boundedNotes }
  }
  if (task.kind === "general" && followup?.kind !== "standalone") {
    const ui = replyText(fallback)
    if (!provider.answerGeneral) return botReply(ui.generalUnsupported)
    // Optional service details must never crowd out the current question.
    const capabilities = publicCalculatorCapabilities?.length && JSON.stringify({
      question: task.question, subject, ambientContext, publicCapabilities: publicCalculatorCapabilities
    }).length <= maxChars ? publicCalculatorCapabilities : undefined
    const result = yield* provider.answerGeneral(task.question, { language: fallback, ...persona }, subject, ambientContext, capabilities)
    const decoded = yield* Schema.decodeUnknownEffect(GeneralAnswerSchema, { onExcessProperty: "error" })(result)
    if (decoded.status === "project") return decoded.answer.trim() ? botReply(ui.generalUnknown)
      : { ...botReply(projectReply(fallback), "answer"), standalone: true, language: fallback }
    if (decoded.status === "unknown" || decoded.status === "calculate") {
      if (decoded.answer.trim()) return botReply(ui.generalUnknown)
      return { ...botReply(ui.generalUnknown), generalStatus: decoded.status }
    }
    if (decoded.status === "refused") return botReply(ui.generalRefused)
    const answer = decoded.answer.trim()
    if (!answer || answer.length > MAX_ANSWER_CHARS) return botReply(ui.generalFailed)
    return { ...botReply(answer, provider.planFollowUp && provider.verifyFollowUp ? "answer" : null), standalone: true, language: fallback }
  }
  const identity = { botName: persona.botName }
  const snapshot = followup?.kind === "grounded" ? followup.activity : undefined
  let plan: FollowUpPlan | undefined
  // A standalone answer is only conversational context for a newly admitted history ask; it cannot
  // veto that task or replace the originals the user requested. Draft revisions are classified as chat.
  const freshHistoryAsk = autoSearch === true && task.kind === "ask" && followup?.kind === "standalone" && !dialogueOnly
  if ((task.kind === "ask" || task.kind === "general") && followup && provider.planFollowUp && !freshHistoryAsk) {
    const input = prepareFollowUpInput(followup, message, task.question, maxChars, subject, ambientContext)
    const language = followup.language
    if (input) {
      plan = yield* Effect.suspend(() => provider.planFollowUp!(input, { language, ...persona })).pipe(
        Effect.flatMap(decodeFollowUpPlan), Effect.catch(() => Effect.succeed(undefined)))
      if (plan?.kind === "reuse" && !input.priorVerifiedSourcesAvailable) return botReply(replyText(language).unconfirmed)
      if ((plan?.kind === "context" || plan?.kind === "clarify") && provider.verifyFollowUp) {
        const answer = omitInventedOrdinals(plan.answer.trim(), snapshot?.rows.map(r => ({ speaker:r.label, speakerKey:String(r.rank) })) ?? [])
        const focus = plan.focus
        const check: FollowUpVerification = { kind: plan.kind, question: task.question, answer, dialogue: input.dialogue,
          ...(ambientContext && { ambientContext }), ...(input.subject && { subject: input.subject }), ...(focus === undefined ? {} : { focus }) }
        if ((focus === undefined || snapshot?.rows.some(row => row.rank === focus)) && JSON.stringify(check).length <= maxChars) {
          const supported = yield* Effect.suspend(() => provider.verifyFollowUp!(check, { language, ...identity })).pipe(Effect.catch(() => Effect.succeed(false)))
          if (supported === true) return { ...botReply(answer, plan.kind === "clarify" ? "clarification" : "answer"),
            ...(followup.kind === "standalone" && { standalone: true as const }), language,
            activity: snapshot && focus !== undefined ? { ...snapshot, focus } : snapshot }
        }
        return botReply(replyText(language).unconfirmed)
      }
    }
  }
  if (task.kind === "general" || dialogueOnly) return botReply(replyText(fallback).unconfirmed)
  const selectedWindow = task.window, before = anchorMessage.timestamp
  const anchor = DateTime.make(before)
  if (Option.isNone(anchor)) return botReply(mentionText(fallback).clarify)
  const activity = task.kind !== "ask" ? undefined : plan?.kind === "activity"
    ? { topics: plan.topics, top: plan.top }
    : followup ? undefined : activityIntent(task.question)
  const neighborhood = task.kind === "ask" ? task.neighborhood : undefined
  const since = neighborhood?.since ?? (selectedWindow.kind === "dates" ? selectedWindow.since : selectedWindow.kind === "time" ? timeSince(anchor.value, selectedWindow) : undefined)
  // Calendar upper bounds are applied before the limit; the original request receipt remains a tighter cutoff.
  const until = neighborhood?.until ?? (selectedWindow.kind === "dates" ? selectedWindow.until : undefined)
  if (selectedWindow.kind === "time" && since === undefined) return botReply(mentionText(fallback).clarify)
  if (task.kind === "ask" && !provider.answer && !provider.windowReasoner && plan?.kind !== "activity") return botReply(replyText(fallback).unsupported)
  // One extra eligible row distinguishes an exactly-full time range from an oversized one.
  const limit = selectedWindow.kind === "count" ? selectedWindow.count : monthMax + 1
  const isAddressed = (text: string) => addressedText(persona.botName, text) !== undefined
  let messages: readonly ChatMessage[], complete: boolean, timeTruncated: boolean, historyCoverage = ""
  if (neighborhood) {
    const beforeQuery = { limit: neighborhood.beforeLimit, since: neighborhood.since, until: neighborhood.sourceTime }
    const afterQuery = { limit: neighborhood.afterLimit, since: neighborhood.sourceTime, until: neighborhood.until }
    traceHistory("accepted", undefined, undefined, "quoted-before", beforeQuery.limit)
    const beforePage = neighborhood.beforeLimit > 0 ? yield* driver.history(anchorMessage, beforeQuery).pipe(Effect.tap(page => Effect.sync(() => traceHistory("success", page.messages.length, page.complete, "quoted-before", beforeQuery.limit))), Effect.catchCause(cause => {
      if (Cause.hasInterrupts(cause)) return Effect.interrupt
      traceHistory("failed", undefined, undefined, "quoted-before", beforeQuery.limit); return Effect.failCause(cause)
    })) : { messages: [], complete: false }
    if (neighborhood.beforeLimit === 0) traceHistory("success", 0, false, "quoted-before", 0)
    if (subject && quotedCurrent && !(yield* quotedCurrent())) return botReply(replyText(fallback).unconfirmed)
    traceHistory("accepted", undefined, undefined, "quoted-after", afterQuery.limit)
    const afterPage = neighborhood.afterLimit > 0 ? yield* driver.history(anchorMessage, afterQuery).pipe(Effect.tap(page => Effect.sync(() => traceHistory("success", page.messages.length, page.complete, "quoted-after", afterQuery.limit))), Effect.catchCause(cause => {
      if (Cause.hasInterrupts(cause)) return Effect.interrupt
      traceHistory("failed", undefined, undefined, "quoted-after", afterQuery.limit); return Effect.failCause(cause)
    })) : { messages: [], complete: false }
    if (neighborhood.afterLimit === 0) traceHistory("success", 0, false, "quoted-after", 0)
    if (subject && quotedCurrent && !(yield* quotedCurrent())) return botReply(replyText(fallback).unconfirmed)
    const beforeRows = scopeHistory(beforePage.messages, anchorMessage, beforeQuery, beforePage.complete, isAddressed)
    const afterRows = scopeHistory(afterPage.messages, anchorMessage, afterQuery, afterPage.complete, isAddressed)
    messages = [...beforeRows.messages, ...afterRows.messages].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0))
    complete = beforeRows.complete && afterRows.complete && beforeRows.messages.length < beforeQuery.limit && afterRows.messages.length < afterQuery.limit
    timeTruncated = !complete
  } else {
    const query = { limit: limit!, since, ...(until === undefined ? {} : { until }) }
    traceHistory("accepted", undefined, undefined, "window", query.limit)
    const page = yield* driver.history(anchorMessage, query).pipe(Effect.tap(value => Effect.sync(() => traceHistory("success", value.messages.length, value.complete, "window", query.limit))), Effect.catchCause(cause => {
      if (Cause.hasInterrupts(cause)) return Effect.interrupt
      traceHistory("failed", undefined, undefined, "window", query.limit); return Effect.failCause(cause)
    }))
    if (subject && quotedCurrent && !(yield* quotedCurrent())) return botReply(replyText(fallback).unconfirmed)
    const scoped = scopeHistory(page.messages, anchorMessage, query, page.complete, isAddressed)
    historyCoverage = page.coverage ?? ""
    messages = scoped.messages
    complete = scoped.complete
    timeTruncated = since !== undefined && messages.length > monthMax
  }
  const eligible = timeTruncated && !neighborhood ? messages.slice(-monthMax) : messages
  emitRoutingTrace(routingTrace, { stage: "history", outcome: "success", kind: task.kind === "ask" ? "ask" : task.kind === "summary" ? "summary" : "general",
    count: eligible.length, historyPhase: "eligible", complete: complete && !timeTruncated, chatId: message.chatId, threadId: message.threadId, sourceId: message.id })
  for (const m of eligible) { const h = senderHashOf(m); if (h) privateTags.add(h) }
  const language = selectLanguage(eligible.map(item => item.text), fallback)
  const context = { language, ...identity }, writing = { language, ...persona }
  const ui = replyText(language)
  const reasoner = provider.windowReasoner
  const groupReport = activity && { intent: activity, render: () =>
    activityResult(activity, eligible, language, provider.describeTopics ? input => provider.describeTopics!(input, context) : undefined, maxChars).pipe(
      Effect.map(result => ({ ...botReply(result.text, eligible.length ? "answer" : null), activity: result.snapshot }))) }
  // A report is an option for the semantic window planner, never an alternate router for fresh requests.
  if (groupReport && snapshot && plan?.kind === "activity") {
    const report = yield* groupReport.render()
    return { ...report, language, text: timeTruncated ? `${ui.limitedHistory(eligible.length)}\n${report.text}` : report.text }
  }
  const records = eligible.map(m => {
    const senderHash = senderHashOf(m)
    return { time: DateTime.formatIso(DateTime.makeUnsafe(m.timestamp)), speaker: m.speaker, text: m.text, ...(senderHash && { senderHash }) }
  })
  if (task.kind === "ask") {
    const prepared = prepareQuestion(task.question, message, records, eligible, followup, plan)
    const { ambiguous, prior } = prepared
    const requesterSenderHash = followup ? undefined : senderHashOf(message)
    const windowEnd = DateTime.formatIso(DateTime.makeUnsafe(until === undefined ? before : Math.min(until, before)))
    const windowScope: WindowScope | undefined = reasoner ? { ...(neighborhood ? { neighborhood } : { window: task.window }), end: windowEnd,
      ...(since !== undefined && { start: DateTime.formatIso(DateTime.makeUnsafe(since)) }),
      available: records.length, complete: complete && !timeTruncated } : undefined
    const input: AnswerInput = { ...prepared.input, ...(ambientContext && { ambientContext }), ...(subject && { subject }), windowEnd, ...(windowScope && { windowScope }), ...(requesterSenderHash && { requesterSenderHash }) }
    if (ambiguous) return { ...botReply(ui.whichPerson(ambiguous), "clarification"), language }
    const coverage = timeTruncated ? ui.limitedHistory(records.length) : ""
    return yield* answerQuestion({
      windowReasoner: reasoner && {
        plan: frame => reasoner.plan(frame, context), write: packet => reasoner.write(packet, packet.stage === "observe" ? context : writing),
        check: (packet, proposal) => reasoner.check(packet, proposal, context)
      }, groupReport,
      answer: provider.answer ? input => provider.answer!(input, writing) : undefined,
      answerExamples: provider.answerExamples ? input => provider.answerExamples!(input, writing) : undefined,
      verify: !provider.reviewAnswer && provider.verifyAnswer ? check => provider.verifyAnswer!(check, context) : undefined,
      review: provider.reviewAnswer ? check => provider.reviewAnswer!(check, context) : undefined,
      select: provider.selectEvidence ? input => provider.selectEvidence!(input, context) : undefined
    }, input, { kind: task.window.kind === "dates" ? "time" : task.window.kind,
      max: autoSearch && task.window.kind === "count" ? Math.min(MAX_AUTOMATIC_HISTORY_MESSAGES, max) : max,
      next: neighborhood || timeTruncated || task.window.kind === "dates" ? undefined : autoSearch && task.window.kind === "count"
        ? (task.window.count < Math.min(MAX_AUTOMATIC_HISTORY_MESSAGES, max) ? String(Math.min(task.window.count * 2, MAX_AUTOMATIC_HISTORY_MESSAGES, max)) : undefined)
        : largerWindow(task.window, max, anchor.value) }, maxChars, language, prior).pipe(
      Effect.map(reply => ({ ...reply, language, sources: sourceRefs(reply.sourcePositions ?? [], eligible),
        ...(reply.retryableMissing && { retryableMissing: true as const }), inspected: eligible.length,
        ...(task.window.kind === "count" && complete && eligible.length < task.window.count && { exhausted: true as const }), effectiveWindow: task.window,
        text: coverage && reply.text !== ui.refused && reply.text !== ui.askFailed ? `${coverage} ${reply.text}` : reply.text })),
      Effect.catch(() => Effect.succeed(botReply(ui.askFailed)))
    )
  }

  const format = (summary: Summary | null) => Effect.try(() => {
    const report: SummaryReport = {
      language, window: selectedWindow.kind === "count" ? { kind: "count", requestedCount: limit, before } :
        { kind: "time", before: until === undefined ? before : Math.min(until, before), since: since! },
      included: eligible.length, coverage: { complete: complete && !timeTruncated,
        note: timeTruncated ? ui.limitedHistory(eligible.length) : historyCoverage || (complete ? "" : "Only available history was included.") },
      ...(timeTruncated ? { truncated: { limit: monthMax } } : {}), summary
    }
    const result = driver.formatSummary ? driver.formatSummary(report) : renderSummary(report)
    if (typeof result !== "string" || !result.trim()) throw new Error("Empty summary format")
    return omitInventedOrdinals(result, eligible)
  })
  const rendered = records.length ? summarizeRecords(records, provider, maxChars, writing).pipe(
    Effect.flatMap(summary => {
      if (summary === undefined) return Effect.succeed(botReply(ui.summaryTooLarge))
      if (summary === null) return Effect.succeed(botReply(ui.summaryNoContent))
      return format(summary).pipe(Effect.map(text => botReply(text, "answer")))
    })
  ) : format(null).pipe(Effect.map(text => botReply(text)))
  return yield* rendered.pipe(Effect.catch(() => Effect.succeed(botReply(ui.summaryFailed))))
})

export function makeTaskRunner(context: TaskContext, replies: AskReplies, defaultLanguage: string) {
  const { driver } = context
  return (job: Job) => {
    const branch = referenceFor(job)
    const send = (text: string, origin?: Parameters<AskReplies["send"]>[3]) =>
      replies.send(driver, job.message, text, origin, job.isCurrent)
    const taskUtterance = addressedText(context.persona.botName, job.task.kind === "summary" ? job.task.root.text : job.task.question) ??
      (job.task.kind === "summary" ? job.task.root.text : job.task.question)
    const fallback = job.followup?.language ?? (job.task.kind === "summary" ? job.task.language : questionLanguage(taskUtterance, defaultLanguage))
    // The branch can answer without a history read. Protect its exact tags until *this* send,
    // independently of other traffic, driver caches or whether this outcome registers a new turn.
    const privateTags = new Set<string>()
    const groundedActivity = job.followup?.kind === "grounded" ? job.followup.activity : undefined
    for (const value of [senderHashOf(job.message), job.task.kind === "summary" ? senderHashOf(job.task.root) : undefined,
      ...(groundedActivity?.rows.map(r => r.senderHash) ?? []),
      ...(job.followup?.turns.map(t => t.authorSenderHash) ?? [])]) {
      const hash = canonicalHash(value); if (hash) privateTags.add(hash)
    }
    const runBoundedSearch = () => Effect.gen(function*() {
      let currentJob = job
      let previousInspected: number | undefined
      while (true) {
        const reply = yield* report(context, currentJob, branch, fallback, privateTags)
        if (!job.autoSearch || !reply.retryableMissing || reply.exhausted || currentJob.task.kind !== "ask" || currentJob.task.window.kind !== "count") return reply
        const cap = Math.min(MAX_AUTOMATIC_HISTORY_MESSAGES, context.max)
        const nextCount = Math.min(currentJob.task.window.count * 2, cap)
        if (nextCount <= currentJob.task.window.count || previousInspected !== undefined && reply.inspected !== undefined && reply.inspected <= previousInspected) return reply
        previousInspected = reply.inspected
        currentJob = { ...currentJob, task: { ...currentJob.task, window: { kind: "count", count: nextCount } } }
      }
    })
    const generated = runBoundedSearch().pipe(
      Effect.catch(() => {
        const ui = replyText(fallback)
        return Effect.succeed(botReply(job.task.kind === "general" ? ui.generalFailed : job.task.kind === "ask" ? ui.askFailed : ui.summaryFailed))
      })
    )
    return (job.generate ? job.generate(generated) : Effect.map(generated, Option.some)).pipe(
      // Do not retry sends blindly: a rejected send may already have reached the chat.
      Effect.flatMap(result => Effect.gen(function*() {
        if (Option.isNone(result)) {
          emitRoutingTrace(context.routingTrace, { stage: "source", outcome: "current-drop", chatId: job.message.chatId, threadId: job.message.threadId, sourceId: job.message.id })
          return
        }
        if (job.quotedCurrent && !(yield* job.quotedCurrent())) {
          emitRoutingTrace(context.routingTrace, { stage: "source", outcome: "filtered", chatId: job.message.chatId, threadId: job.message.threadId, sourceId: job.message.id, parentId: job.message.replyToId })
          return
        }
        const reply: ReportReply = result.value
        if (job.isCurrent && !job.isCurrent()) {
          emitRoutingTrace(context.routingTrace, { stage: "source", outcome: "current-drop", chatId: job.message.chatId, threadId: job.message.threadId, sourceId: job.message.id })
          return
        }
        if (reply.generalStatus && job.recoverCalculation) {
          yield* job.recoverCalculation(reply.generalStatus)
          return
        }
        if (job.task.kind === "general" && reply.standalone && job.recoverCalculation && /\p{Nd}/u.test(reply.text)) {
          const handled = yield* job.recoverCalculation("audit")
          if (handled) return
        }
        const text = privateTags.size ? redactSenderHashes(reply.text, h => privateTags.has(h)) : reply.text
        if ((job.task.kind === "general" || reply.standalone) && assertsBotIdentity(text)) {
          emitRoutingTrace(context.routingTrace, { stage: "source", outcome: "filtered", kind: "general", chatId: job.message.chatId, threadId: job.message.threadId, sourceId: job.message.id })
          return
        }
        if (reply.followUp === null) return yield* send(text)
        const language = reply.language ?? fallback
        const effectiveWindow = reply.effectiveWindow ?? (job.task.kind === "ask" ? job.task.window : undefined)
        if (reply.standalone && (job.task.kind === "general" || job.task.kind === "ask")) {
          const prior = branch?.kind === "standalone" ? branch.turns : []
          return yield* send(text, { kind: "standalone", language,
            turns: appendStandaloneTurn(prior, job.task.question, text), ...(job.quoted && { quoted: job.quoted }) })
        }
        if (job.task.kind === "summary") {
          return yield* send(text, { kind: "grounded", root: job.task.root, window: job.task.window,
            question: job.task.root.text, language, turns: appendTurn([], job.task.root, job.task.root.text, text, []) })
        }
        if (job.task.kind !== "ask" || !effectiveWindow) return yield* send(text)
        const origin = branch?.kind === "grounded" ? branch : undefined
        return yield* send(text, { kind: "grounded", root: origin?.root ?? job.message,
          window: effectiveWindow, question: origin?.question ?? job.task.question, language,
          ...(job.task.neighborhood && { neighborhood: job.task.neighborhood }),
          turns: appendTurn(branch?.turns ?? [], job.message, job.task.question, text, reply.sources ?? []),
          activity: reply.activity ?? origin?.activity, ...(job.quoted && { quoted: job.quoted }) })
      }))
    )
  }
}
