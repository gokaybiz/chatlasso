import { DateTime, Effect, Option, Schema } from "effect"
import type { ChatDriver, SummaryProvider } from "../ports/capabilities.js"
import type { BotPersona } from "../interaction/persona.js"
import { assertsBotIdentity } from "../interaction/bot-disclosure.js"
import { publicUtterance } from "../routing.js"
import { isControlText, messageBody, type ChatMessage } from "../message.js"
import { botReply, MAX_ANSWER_CHARS, type BotReply } from "../conversation/reply.js"
import type { AskOrigin, AskReplies } from "../conversation/ask-replies.js"
import { appendStandaloneTurn, appendTurn, prepareFollowUpInput, prepareQuestion, sourceRefs, type SourceRef } from "../conversation/dialogue.js"
import { inHistoryBounds, largerWindow, timeSince, type MessageWindow } from "../conversation/windows.js"
import { activityIntent, activityResult } from "../evidence/activity.js"
import type { ActivitySnapshot } from "../evidence/activity-reference.js"
import { canonicalHash, senderHashOf, redactSenderHashes } from "../evidence/sender-privacy.js"
import { omitInventedOrdinals } from "../evidence/source-markers.js"
import { answerQuestion, decodeFollowUpPlan, GeneralAnswerSchema, type AnswerInput, type FollowUpPlan, type FollowUpVerification } from "../evidence/questions.js"
import type { WindowScope } from "../evidence/window-reasoning.js"
import { questionLanguage, selectLanguage } from "../i18n/language.js"
import { mentionText, replyText } from "../i18n/catalog.js"
import { summarizeRecords } from "../summary/batches.js"
import type { Summary } from "../summary/content.js"
import { renderSummary, type SummaryReport } from "../summary/render.js"
import type { SummaryWindow } from "../summary/scope.js"

type Task = { kind: "summary"; window: SummaryWindow; root: ChatMessage; language: string } | { kind: "ask"; window: MessageWindow; question: string } | { kind: "general"; question: string }
interface Job {
  message: ChatMessage; task: Task; followup?: AskOrigin
  /** Inherit the confirmed parent's cutoff unless a different scope was requested. */
  inheritWindow?: boolean
  /** A chat intent may edit a quoted grounded draft but never authorizes reading its archive. */
  dialogueOnly?: true
}
function referenceFor(job: Job): AskOrigin | undefined {
  const prior = job.followup
  if (!prior || prior.kind === "standalone" || job.inheritWindow) return prior
  if (job.task.kind !== "ask") return
  // New count/date, new evidence scope. Keep what was said, not the old report, focus or citation slots.
  return { kind: "grounded", root: job.message, window: job.task.window, question: job.task.question,
    language: prior.language, turns: prior.turns.map(t => ({ ...t, sources: [] })) }
}
interface ReportReply extends BotReply { readonly standalone?: true; readonly sources?: readonly SourceRef[]; readonly activity?: ActivitySnapshot; readonly language?: string }

interface TaskContext {
  readonly driver: ChatDriver
  readonly provider: SummaryProvider
  readonly max: number
  readonly monthMax: number
  readonly maxChars: number
  readonly persona: BotPersona & { readonly botName: string }
}

const report = Effect.fn("ChatLasso.report")(function*(
  { driver, provider, max, monthMax, maxChars, persona }: TaskContext, { message, task, dialogueOnly }: Job,
  followup: AskOrigin | undefined, fallback: string, privateTags: Set<string>
): Effect.fn.Return<ReportReply, Error> {
  const anchorMessage = task.kind === "summary" ? task.root : followup?.kind === "grounded" ? followup.root : message
  if (task.kind === "general" && followup?.kind !== "standalone") {
    const ui = replyText(fallback)
    if (!provider.answerGeneral) return botReply(ui.generalUnsupported)
    const result = yield* provider.answerGeneral(task.question, { language: fallback, ...persona })
    const decoded = yield* Schema.decodeUnknownEffect(GeneralAnswerSchema, { onExcessProperty: "error" })(result)
    if (decoded.status === "unknown") return botReply(ui.generalUnknown)
    if (decoded.status === "refused") return botReply(ui.generalRefused)
    const answer = decoded.answer.trim()
    if (!answer || answer.length > MAX_ANSWER_CHARS) return botReply(ui.generalFailed)
    return { ...botReply(answer, provider.planFollowUp && provider.verifyFollowUp ? "answer" : null), standalone: true, language: fallback }
  }
  const identity = { botName: persona.botName }
  const snapshot = followup?.kind === "grounded" ? followup.activity : undefined
  let plan: FollowUpPlan | undefined
  if ((task.kind === "ask" || task.kind === "general") && followup && provider.planFollowUp) {
    const input = prepareFollowUpInput(followup, message, task.question, maxChars)
    const language = followup.language
    if (input) {
      plan = yield* Effect.suspend(() => provider.planFollowUp!(input, { language, ...persona })).pipe(
        Effect.flatMap(decodeFollowUpPlan), Effect.catch(() => Effect.succeed(undefined)))
      if (plan?.kind === "reuse" && !input.priorVerifiedSourcesAvailable) return botReply(replyText(language).unconfirmed)
      if ((plan?.kind === "context" || plan?.kind === "clarify") && provider.verifyFollowUp) {
        const answer = omitInventedOrdinals(plan.answer.trim(), snapshot?.rows.map(r => ({ speaker:r.label, speakerKey:String(r.rank) })) ?? [])
        const focus = plan.focus
        const check: FollowUpVerification = { kind: plan.kind, question: task.question, answer, dialogue: input.dialogue, ...(focus === undefined ? {} : { focus }) }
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
  const since = selectedWindow.kind === "dates" ? selectedWindow.since : selectedWindow.kind === "time" ? timeSince(anchor.value, selectedWindow) : undefined
  // When the range includes the request day, the native receipt (with its sequence tie-breaker) is the tighter cutoff.
  const until = selectedWindow.kind === "dates" && selectedWindow.until <= before ? selectedWindow.until : undefined
  if (selectedWindow.kind === "time" && since === undefined) return botReply(mentionText(fallback).clarify)
  if (task.kind === "ask" && !provider.answer && !provider.windowReasoner && plan?.kind !== "activity") return botReply(replyText(fallback).unsupported)
  // One extra eligible row distinguishes an exactly-full time range from an oversized one.
  const limit = selectedWindow.kind === "count" ? selectedWindow.count : monthMax + 1
  const page = yield* driver.history(anchorMessage, { limit, since, ...(until === undefined ? {} : { until }) })
  const unique = new Map<string, ChatMessage>()
  let complete = page.complete
  for (const item of page.messages) {
    if (!inHistoryBounds(item, anchorMessage, since, until)) {
      if (selectedWindow.kind === "dates") complete = false // a nonconforming reader may have applied its limit to other days
      continue
    }
    const body = messageBody(item)
    if (isControlText(body) || publicUtterance(persona.botName, item) !== undefined || item.isDirect !== anchorMessage.isDirect || item.chatId !== anchorMessage.chatId || item.threadId !== anchorMessage.threadId || item.id === anchorMessage.id ||
        item.fromSelf || item.selfOrigin === "bot" || !item.text.trim() || Option.isNone(DateTime.make(item.timestamp))) continue
    unique.set(item.id, item)
  }
  const eligibleLimit = selectedWindow.kind === "count" ? limit : monthMax
  const eligible = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp || (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-eligibleLimit)
  for (const m of eligible) { const h = senderHashOf(m); if (h) privateTags.add(h) }
  const language = selectLanguage(eligible.map(item => item.text), fallback)
  const context = { language, ...identity }, writing = { language, ...persona }
  const ui = replyText(language)
  const timeTruncated = since !== undefined && unique.size > monthMax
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
    const windowEnd = DateTime.formatIso(anchor.value)
    const windowScope: WindowScope | undefined = reasoner ? { window: task.window, end: windowEnd,
      ...(since !== undefined && { start: DateTime.formatIso(DateTime.makeUnsafe(since)) }),
      available: records.length, complete: complete && !timeTruncated } : undefined
    const input: AnswerInput = { ...prepared.input, windowEnd, ...(windowScope && { windowScope }), ...(requesterSenderHash && { requesterSenderHash }) }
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
    }, input, { kind: task.window.kind, max, next: timeTruncated ? undefined : largerWindow(task.window, max, anchor.value) }, maxChars, language, prior).pipe(
      Effect.map(reply => ({ ...reply, language, sources: sourceRefs(reply.sourcePositions ?? [], eligible),
        text: coverage && reply.text !== ui.refused && reply.text !== ui.askFailed ? `${coverage} ${reply.text}` : reply.text })),
      Effect.catch(() => Effect.succeed(botReply(ui.askFailed)))
    )
  }

  const format = (summary: Summary | null) => Effect.try(() => {
    const report: SummaryReport = {
      language, window: selectedWindow.kind === "count" ? { kind: "count", requestedCount: limit, before } : { kind: "time", before: until ?? before, since: since! },
      included: eligible.length, coverage: { complete: complete && !timeTruncated,
        note: timeTruncated ? ui.limitedHistory(eligible.length) : page.coverage ?? (complete ? "" : "Only available history was included.") },
      ...(timeTruncated ? { truncated: { limit: monthMax } } : {}), summary
    }
    const result = driver.formatSummary ? driver.formatSummary(report) : renderSummary(report)
    if (typeof result !== "string" || !result.trim()) throw new Error("Empty summary format")
    return omitInventedOrdinals(result, eligible)
  })
  const rendered = records.length ? summarizeRecords(records, provider, maxChars, writing).pipe(
    Effect.flatMap(summary => {
      if (summary === undefined) return Effect.succeed(ui.summaryTooLarge)
      if (summary === null) return Effect.succeed(ui.summaryNoContent)
      return format(summary)
    })
  ) : format(null)
  return yield* rendered.pipe(Effect.catch(() => Effect.succeed(ui.summaryFailed)), Effect.map(text => botReply(text)))
})

export function makeTaskRunner(context: TaskContext, replies: AskReplies, defaultLanguage: string) {
  const { driver } = context
  return (job: Job) => {
    const branch = referenceFor(job)
    const fallback = job.followup?.language ?? (job.task.kind === "summary" ? job.task.language : questionLanguage(job.task.question, defaultLanguage))
    // The branch can answer without a history read. Protect its exact tags until *this* send,
    // independently of other traffic, driver caches or whether this outcome registers a new turn.
    const privateTags = new Set<string>()
    const groundedActivity = job.followup?.kind === "grounded" ? job.followup.activity : undefined
    for (const value of [senderHashOf(job.message), job.task.kind === "summary" ? senderHashOf(job.task.root) : undefined,
      ...(groundedActivity?.rows.map(r => r.senderHash) ?? []),
      ...(job.followup?.turns.map(t => t.authorSenderHash) ?? [])]) {
      const hash = canonicalHash(value); if (hash) privateTags.add(hash)
    }
    return report(context, job, branch, fallback, privateTags).pipe(
      Effect.catch(() => {
        const ui = replyText(fallback)
        return Effect.succeed(botReply(job.task.kind === "general" ? ui.generalFailed : job.task.kind === "ask" ? ui.askFailed : ui.summaryFailed))
      }),
      // Do not retry sends blindly: a rejected send may already have reached the chat.
      Effect.flatMap((reply: ReportReply) => {
        const text = privateTags.size ? redactSenderHashes(reply.text, h => privateTags.has(h)) : reply.text
        if ((job.task.kind === "general" || reply.standalone) && assertsBotIdentity(text)) return Effect.void
        if (reply.followUp === null) return replies.send(driver, job.message, text)
        const language = reply.language ?? fallback
        if (reply.standalone && (job.task.kind === "general" || job.task.kind === "ask")) {
          const prior = branch?.kind === "standalone" ? branch.turns : []
          return replies.send(driver, job.message, text, { kind: "standalone", language,
            turns: appendStandaloneTurn(prior, job.task.question, text) })
        }
        if (job.task.kind !== "ask") return replies.send(driver, job.message, text)
        const origin = branch?.kind === "grounded" ? branch : undefined
        return replies.send(driver, job.message, text, { kind: "grounded", root: origin?.root ?? job.message,
          window: job.task.window, question: origin?.question ?? job.task.question, language,
          turns: appendTurn(branch?.turns ?? [], job.message, job.task.question, text, reply.sources ?? []),
          activity: reply.activity ?? origin?.activity })
      })
    )
  }
}
