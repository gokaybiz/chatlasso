import { createHash } from "node:crypto"
import { MAX_UTTERANCE_CHARS, type ChatMessage } from "../message.js"
import type { AskOrigin } from "./ask-replies.js"
import { share } from "../evidence/activity-reference.js"
import { senderHashOf } from "../evidence/sender-privacy.js"
import { matchParticipants, type ParticipantHint } from "../evidence/participants.js"
import { withReplyLinks } from "../evidence/question-context.js"
import type { AmbientContext, AnswerInput, DialogueContext, DialogueTurn, FollowUpInput, FollowUpPlan, PriorEvidence, TranscriptRecord } from "../evidence/questions.js"
import type { QuotedSubject } from "../interaction/quoted-task.js"

const MAX_TURNS = 20, UTTERANCE_CHARS = 800, REPLY_CHARS = 1800
const clip = (s: string, n: number) => s.length <= n ? s : s.slice(0, Math.floor((n - 1) / 2)) + "…" + s.slice(-Math.ceil((n - 1) / 2))
const label = (m: ChatMessage) => clip((m.speakerName === undefined ? m.speaker : m.speakerName ?? "").replace(/[\p{C}\s]+/gu, " ").trim(), 80) || "👤"
const senderKey = (m: ChatMessage) => m.speakerKey && m.speakerKey.length <= 256 ? m.speakerKey : undefined

export interface SourceRef { readonly id: string; readonly digest: string }
export interface StoredTurn {
  readonly utterance: string; readonly author: string; readonly reply: string
  readonly authorKey?: string; readonly authorSenderHash?: string; readonly sources: readonly SourceRef[]
}
// Do not retain native envelopes or copies of whole source messages. Enrichment of a label for
// the same speaker is fine; a reassigned ID, different text, author, timestamp or parent is not.
const digest = (m: ChatMessage) => createHash("sha256").update(JSON.stringify([
  m.timestamp, m.speakerKey ?? senderHashOf(m) ?? null, m.speakerKey || senderHashOf(m) ? null : m.speaker, m.text, m.replyToId ?? null
])).digest("hex")
export function sourceRefs(positions: readonly number[], originals: readonly ChatMessage[]): SourceRef[] {
  const refs: SourceRef[] = []
  for (const n of new Set(positions)) {
    const m = originals[n - 1]
    if (!m || m.id.length > 256 || refs.length === 3) return [] // never retain half a multi-source explanation
    refs.push({ id: m.id, digest: digest(m) })
  }
  return refs
}
function reboundPositions(turn: StoredTurn | undefined, originals: readonly ChatMessage[]) {
  const refs = new Map(turn?.sources.map(s => [s.id, s.digest]))
  return refs.size ? originals.flatMap((m, i) => refs.has(m.id) && refs.get(m.id) === digest(m) ? [i + 1] : []) : []
}
export function appendTurn(turns: readonly StoredTurn[], message: ChatMessage, utterance: string, reply: string, sources: readonly SourceRef[]) {
  return [...turns.slice(1 - MAX_TURNS), {
    utterance: clip(utterance, UTTERANCE_CHARS), author: label(message), authorKey: senderKey(message), authorSenderHash: senderHashOf(message), reply: clip(reply, REPLY_CHARS), sources
  }]
}

// Standalone questions and delivered answers are already bounded to 2,000 characters.
// Keep the full draft (including its middle) so a requested revision doesn't lose constraints.
export function appendStandaloneTurn(turns: readonly StoredTurn[], utterance: string, reply: string): readonly StoredTurn[] {
  return [...turns.slice(1 - MAX_TURNS), { utterance, author: "user", reply, sources: [] }]
}
function dialogueContext(branch: AskOrigin, message: ChatMessage, latestUtterance: string): DialogueContext {
  if (branch.kind === "standalone") return { standalone: true, latestUtterance, currentRequester: "user",
    turns: branch.turns.map(({ utterance, reply }) => ({ utterance, author: "user", reply })) }
  const { turns, activity } = branch
  const key = senderKey(message), currentHash = senderHashOf(message)
  const publicTurns = turns.map(({ utterance, author, reply, authorKey, authorSenderHash, sources }): DialogueTurn => {
    const row = authorKey ? activity?.rows.find(r => r.speakerKey === authorKey) : undefined
    return { utterance, author, reply, ...(authorSenderHash ? { authorSenderHash } : {}), ...(key && authorKey ? { authorIsCurrent: key === authorKey } : {}),
      ...(row && { authorActivityRank: row.rank }), ...(sources.length > 0 && { hasCitations: true }) }
  })
  return { latestUtterance, currentRequester: label(message), ...(currentHash && { currentRequesterSenderHash: currentHash }), turns: publicTurns,
    ...(activity && { activity: { ...activity.intent, total: activity.total, focus: activity.focus,
      rows: activity.rows.map(({ rank, label, count, named, speakerKey, senderHash }) => ({
        rank, label, count, share: share(count, activity.total, activity.language), named, ...(senderHash && { senderHash }),
        ...(key && key === speakerKey ? { isCurrentRequester: true as const } : {})
      })) } }) }
}
/** Compatibility text for existing providers. Never cut the new question to make room for an old one. */
function branchQuestion(root: string, previous: readonly string[], latest: string) {
  let question = latest
  const delimiter = "\nFollow-up: "
  for (const prior of [...previous.filter(s => s !== clip(root, UTTERANCE_CHARS)), root]) {
    const room = MAX_UTTERANCE_CHARS - question.length - delimiter.length
    if (room < 24) break
    question = clip(prior, room) + delimiter + question
  }
  return question
}
interface People { readonly hints: readonly ParticipantHint[]; readonly ambiguous?: readonly string[] }
function branchParticipants(latest: string, previous: readonly string[], messages: readonly ChatMessage[]): People {
  // Name matches only suggest records to retrieve. Never use a nickname or a previous turn
  // to identify the person sending the current message.
  const current = matchParticipants(latest, messages)
  if (current.ambiguous || current.hints.length) return current
  for (const utterance of previous) {
    const prior = matchParticipants(utterance, messages)
    if (prior.ambiguous) return { hints: [] }
    if (prior.hints.length) return prior
  }
  return current
}
interface PreparedQuestion { readonly input: AnswerInput; readonly ambiguous?: readonly string[]; readonly prior?: PriorEvidence }

/** Project only the scoped page and the one addressed branch onto provider-safe fields. */
export function prepareQuestion(latest: string, message: ChatMessage, records: readonly TranscriptRecord[], originals: readonly ChatMessage[],
  branch?: AskOrigin, plan?: FollowUpPlan, includeAssessment = true): PreparedQuestion {
  const previous = branch ? [...branch.turns].reverse().map(t => t.utterance) : []
  const question = plan?.kind === "search" ? plan.question : latest
  const newScope = branch?.kind === "standalone" || branch?.root === message
  const participants = branchParticipants(question, newScope ? [] : previous, originals)
  const mentionKey = includeAssessment && message.mentionedSpeakerKeys?.length === 1 ? message.mentionedSpeakerKeys[0] : undefined
  const nativeTarget = mentionKey ? originals.find(original => original.speakerKey === mentionKey && !original.fromSelf) : undefined
  const namedTarget = includeAssessment && !mentionKey && participants.hints.length === 1 ? participants.hints[0] : undefined
  const namedOriginals = namedTarget ? originals.filter(original => !original.fromSelf && original.speaker === namedTarget.speaker &&
    (!namedTarget.senderHash || senderHashOf(original) === namedTarget.senderHash)) : []
  const targetSpeaker = nativeTarget ?? (namedOriginals.length ? namedOriginals[namedOriginals.length - 1] : undefined)
  const recentSpeaker = mentionKey || namedTarget ? {
    name: targetSpeaker ? label(targetSpeaker) : namedTarget?.name ?? "👤",
    speaker: targetSpeaker?.speaker ?? namedTarget?.speaker ?? "👤",
    ...(targetSpeaker && senderHashOf(targetSpeaker) ? { senderHash: senderHashOf(targetSpeaker) } : namedTarget?.senderHash ? { senderHash: namedTarget.senderHash } : {}),
    available: !!targetSpeaker
  } : undefined
  const hints = participants.hints.length || recentSpeaker ? {
    ...(participants.hints.length ? { participantHints: participants.hints } : {}), ...(recentSpeaker && { recentSpeaker })
  } : {}
  const linked = withReplyLinks(records, originals).map((record, i) => {
    const original = originals[i]!
    const isTarget = mentionKey ? original.speakerKey === mentionKey && !original.fromSelf :
      !!namedTarget && !original.fromSelf && original.speaker === namedTarget.speaker &&
        (!namedTarget.senderHash || senderHashOf(original) === namedTarget.senderHash)
    return isTarget ? { ...record, isRecentSpeakerOriginal: true as const } : record
  })
  if (!branch) return { ambiguous: participants.ambiguous, input: { question: latest, messages: linked, ...hints } }
  const key = senderKey(message)
  const markRequester = (record: TranscriptRecord, i: number): TranscriptRecord =>
    key && key === originals[i]!.speakerKey ? { ...record, byCurrentRequester: true } : record
  if (newScope) return { ambiguous: participants.ambiguous,
    input: { question, messages: linked.map(markRequester), ...hints, dialogue: dialogueContext(branch, message, latest) } }

  const last = branch.turns.at(-1), cited = [...branch.turns].reverse().find(t => t.sources.length)
  const rebound = reboundPositions(cited, originals)
  // Compare to the same turn we rebound: an intervening conversational reply has no sources of its own.
  const positions = rebound.length === cited?.sources.length ? rebound : [], priorRows = new Set(positions)
  const ranks = new Map(branch.activity?.rows.flatMap(r => r.speakerKey ? [[r.speakerKey, r.rank] as const] : []))
  const messages = linked.map((record, i): TranscriptRecord => {
    const sender = originals[i]!.speakerKey, rank = sender ? ranks.get(sender) : undefined
    return { ...markRequester(record, i),
      ...(priorRows.has(i + 1) ? { citedInPreviousAnswer: true } : {}), ...(rank ? { activityRank: rank } : {}) }
  })
  const referenceOnly = plan?.kind === "reuse"
  return {
    ambiguous: referenceOnly ? undefined : participants.ambiguous,
    input: { question: branchQuestion(branch.question, previous, question), messages, ...hints,
      ...(last ? { previousReply: clip(last.reply, 900) } : {}), dialogue: dialogueContext(branch, message, latest) },
    prior: { positions, referenceOnly }
  }
}

/** Drop older turns before clipping the quoted exchange. Never clip the current utterance or requester relations. */
function* dialogueVariants(d: DialogueContext) {
  yield d
  for (let i = 1; i < d.turns.length; i++) yield { ...d, turns: d.turns.slice(i) }
  if (d.standalone) return // Do not silently rewrite an amputated draft.
  const last = d.turns.at(-1)
  if (last) for (const n of [360, 100, 60]) yield {
    ...d, turns: [{ ...last, utterance: clip(last.utterance, n), reply: clip(last.reply, n) }]
  }
}
export function prepareFollowUpInput(branch: AskOrigin, message: ChatMessage, latestUtterance: string, maxChars: number, subject?: QuotedSubject, ambientContext?: FollowUpInput["ambientContext"]): FollowUpInput | undefined {
  const priorVerifiedSourcesAvailable = branch.turns.some(t => t.sources.length > 0)
  for (const dialogue of dialogueVariants(dialogueContext(branch, message, latestUtterance))) {
    const input = { latestUtterance, dialogue, priorVerifiedSourcesAvailable, ...(subject && { subject }), ...(ambientContext && { ambientContext }) }
    const fitted = fitAmbientContext(input, candidate => JSON.stringify(candidate).length <= maxChars)
    if (JSON.stringify(fitted).length <= maxChars) return fitted
  }
}

type Fields = Omit<AnswerInput, "messages">
/** Shrink optional ambient history before touching the current scoped question or evidence. */
function* ambientVariants<T extends { readonly ambientContext?: AmbientContext }>(fields: T): Generator<T> {
  const original = fields.ambientContext
  if (!original) return
  let messages = [...original.messages]
  let notes = [...original.notes]
  const project = (): T => {
    if (!messages.length && !notes.length) {
      const { ambientContext: _ambientContext, ...retained } = fields
      return retained as T
    }
    return { ...fields, ambientContext: { ...original,
      ...(messages.length < original.messages.length ? { coverage: "partial/unknown" } : {}), messages, notes } } as T
  }
  while (messages.length) {
    messages.shift()
    messages = messages.map(message => {
      const parent = message.replyToPosition !== undefined && message.replyToPosition > 1 ? message.replyToPosition - 1 : undefined
      const { replyToPosition: _replyToPosition, ...retained } = message
      return parent ? { ...retained, replyToPosition: parent } : retained
    })
    yield project()
  }
  while (notes.length) { notes.shift(); yield project() }
  yield project()
}
function fitAmbientContext<T extends { readonly ambientContext?: AmbientContext }>(fields: T, fits: (candidate: T) => boolean): T {
  if (fits(fields)) return fields
  let candidate = fields
  for (candidate of ambientVariants(fields)) if (fits(candidate)) return candidate
  return candidate
}

/** Prefer removing optional ambient context, then duplicated dialogue, to dropping original evidence. */
export function fitDialogue(fields: Fields, fits: (candidate: Fields) => boolean): Fields {
  if (fits(fields)) return fields
  let base = fitAmbientContext(fields, fits)
  if (fits(base)) return base
  const d = base.dialogue
  if (!d) return base
  const { previousReply: _previousReply, ...retained } = base
  const dialogueBase = { ...retained, question: d.latestUtterance }
  let candidate: Fields = base
  for (const dialogue of dialogueVariants(d)) {
    candidate = { ...dialogueBase, dialogue }
    if (fits(candidate)) break
  }
  // Even the smallest result retains the quoted exchange. Callers fail closed if it cannot fit.
  return candidate
}
