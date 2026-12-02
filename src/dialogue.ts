import { createHash } from "node:crypto"
import type { ChatMessage } from "./core.js"
import type { AskOrigin } from "./ask-replies.js"
import { matchParticipants, normalizedWords, type ParticipantHint } from "./participants.js"
import { withReplyLinks } from "./question-context.js"
import type { AnswerInput, DialogueContext, DialogueTurn, PriorEvidence, TranscriptRecord } from "./questions.js"

const MAX_TURNS = 4, UTTERANCE_CHARS = 800, REPLY_CHARS = 1800
const clip = (s: string, n: number) => s.length <= n ? s : s.slice(0, Math.floor((n - 1) / 2)) + "…" + s.slice(-Math.ceil((n - 1) / 2))
const label = (m: ChatMessage) => clip((m.speakerName === undefined ? m.speaker : m.speakerName ?? "").replace(/[\p{C}\s]+/gu, " ").trim(), 80) || "👤"
const senderKey = (m: ChatMessage) => m.speakerKey && m.speakerKey.length <= 256 ? m.speakerKey : undefined

export interface SourceRef { readonly id: string; readonly digest: string }
export interface StoredTurn {
  readonly utterance: string; readonly author: string; readonly reply: string
  readonly authorKey?: string; readonly sources: readonly SourceRef[]
}
// Do not retain native envelopes or copies of whole source messages. Enrichment of a label for
// the same speaker is fine; a reassigned ID, different text, author, timestamp or parent is not.
const digest = (m: ChatMessage) => createHash("sha256").update(JSON.stringify([
  m.timestamp, m.speakerKey ?? null, m.speakerKey ? null : m.speaker, m.text, m.replyToId ?? null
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
    utterance: clip(utterance, UTTERANCE_CHARS), author: label(message), authorKey: senderKey(message), reply: clip(reply, REPLY_CHARS), sources
  }]
}

function dialogueContext({ turns, activity }: AskOrigin, message: ChatMessage, latestUtterance: string): DialogueContext {
  const key = senderKey(message)
  const publicTurns = turns.map(({ utterance, author, reply, authorKey }): DialogueTurn => ({
    utterance, author, reply, ...(key && authorKey ? { authorIsCurrent: key === authorKey } : {})
  }))
  const rows = activity?.rows.map(({ rank, label, count, named, speakerKey }) => ({
    rank, label, count, named, ...(key && key === speakerKey ? { isCurrentRequester: true as const } : {})
  }))
  return { latestUtterance, currentRequester: label(message), turns: publicTurns,
    ...(activity && rows ? { activity: { total: activity.total, focus: activity.focus, rows } } : {}) }
}
/** Compatibility text for existing providers. Never cut the new question to make room for an old one. */
function branchQuestion(root: string, previous: readonly string[], latest: string, limit: number) {
  let question = latest
  const delimiter = "\nFollow-up: "
  for (const prior of [...previous.filter(s => s !== clip(root, UTTERANCE_CHARS)), root]) {
    const room = limit - question.length - delimiter.length
    if (room < 24) break
    question = clip(prior, room) + delimiter + question
  }
  return question
}
interface People { readonly hints: readonly ParticipantHint[]; readonly ambiguous?: readonly string[]; readonly unmatchedSelf?: true }
function branchParticipants(latest: string, prior: readonly string[], messages: readonly ChatMessage[], requester?: ChatMessage): People {
  const selfReference = requester && /^(?:me|myself|i meant me|ben|beni|beni kastettim|kendim)$/u.test(normalizedWords(latest).join(" "))
  if (selfReference) {
    const key = senderKey(requester), self = key && messages.find(m => m.speakerKey === key)
    if (self) return { hints: self.speakerName === null ? [] : [{ name: self.speakerName ?? self.speaker, speaker: self.speaker }] }
  } else {
    const current = matchParticipants(latest, messages)
    if (!requester || current.ambiguous || current.hints.length) return current
  }
  for (const q of new Set(prior)) {
    const match = matchParticipants(q, messages)
    // The branch carries the earlier question and its choices. An old ambiguity is not a veto on
    // a new factual question; and a previously chosen name is not proof of who is now saying “me”.
    if (match.ambiguous) return selfReference ? match : { hints: [] }
    if (match.hints.length) return selfReference ? { hints: [], unmatchedSelf: true } : match
  }
  return selfReference ? { hints: [], unmatchedSelf: true } : { hints: [] }
}
/** Only a question about the previous answer itself can be satisfied by its cited subset. */
const evidenceReferences = [
  /^who (?:said|wrote|reported|announced|confirmed|suggested) (?:it|that|this|so)(?: again)?$/u,
  /^(?:show|quote) (?:me )?(?:the )?(?:source|original|message|quote)$/u,
  /^(?:can you |could you )?(?:explain|rephrase|clarify) (?:that|this|your answer)(?: again)?$/u,
  /^(?:bunu |onu |boyle )?kim (?:dedi|soyledi|yazdi|bildirdi|soylemis|yazmis)$/u,
  /^(?:(?:bunu |onu )?(?:tekrar |daha kisa )?(?:aciklar|anlatir) misin|hangi mesaj(?:di)?|vem (?:sa|skrev) det|quien (?:lo dijo|dijo eso))$/u
]
interface PreparedQuestion { readonly input: AnswerInput; readonly ambiguous?: readonly string[]; readonly unmatchedSelf?: true; readonly prior?: PriorEvidence }

/** Project only the scoped page and the one addressed branch onto provider-safe fields. */
export function prepareQuestion(latest: string, message: ChatMessage, records: readonly TranscriptRecord[], originals: readonly ChatMessage[],
  limit: number, branch?: AskOrigin): PreparedQuestion {
  const previous = branch ? [...branch.turns].reverse().map(t => t.utterance) : []
  const participants = branchParticipants(latest, branch ? [...previous, branch.question] : [], originals, branch ? message : undefined)
  const hints = participants.hints.length ? { participantHints: participants.hints } : {}
  const linked = withReplyLinks(records, originals)
  if (!branch) return { ambiguous: participants.ambiguous, input: { question: latest, messages: linked, ...hints } }

  const last = branch.turns.at(-1), cited = [...branch.turns].reverse().find(t => t.sources.length)
  const positions = reboundPositions(cited, originals), priorRows = new Set(positions), key = senderKey(message)
  const ranks = new Map(branch.activity?.rows.flatMap(r => r.speakerKey ? [[r.speakerKey, r.rank] as const] : []))
  const messages = linked.map((record, i): TranscriptRecord => {
    const sender = originals[i]!.speakerKey, rank = sender ? ranks.get(sender) : undefined
    return { ...record, ...(key && key === sender ? { byCurrentRequester: true } : {}),
      ...(priorRows.has(i + 1) ? { citedInPreviousAnswer: true } : {}), ...(rank ? { activityRank: rank } : {}) }
  })
  const q = normalizedWords(latest).join(" ").replace(/^(?:peki|so|and) /u, "")
  const referenceOnly = !!last?.sources.length && evidenceReferences.some(p => p.test(q))
  return {
    ambiguous: participants.ambiguous, unmatchedSelf: participants.unmatchedSelf,
    input: { question: branchQuestion(branch.question, previous, latest, limit), messages, ...hints,
      ...(last ? { previousReply: clip(last.reply, 900) } : {}), dialogue: dialogueContext(branch, message, latest) },
    prior: { positions: referenceOnly && positions.length !== last?.sources.length ? [] : positions, referenceOnly }
  }
}

type Fields = Omit<AnswerInput, "messages">
/** Prefer removing duplicated compatibility prose, then older turns, to dropping original evidence. */
export function fitDialogue(fields: Fields, fits: (candidate: Fields) => boolean): Fields {
  const d = fields.dialogue
  if (!d || fits(fields)) return fields
  const base = { question: d.latestUtterance, ...(fields.participantHints ? { participantHints: fields.participantHints } : {}) }
  const withTurns = (turns: readonly DialogueTurn[]) => ({ ...base, dialogue: { ...d, turns } })
  for (let skip = 0; skip < d.turns.length; skip++) {
    const shorter = withTurns(d.turns.slice(skip))
    if (fits(shorter)) return shorter
  }
  const last = d.turns.at(-1)
  if (!last) return withTurns([])
  const compact = (cap: number) => withTurns([{ ...last, utterance: clip(last.utterance, cap), reply: clip(last.reply, cap) }])
  for (const cap of [360, 100]) {
    const shorter = compact(cap)
    if (fits(shorter)) return shorter
  }
  // If even this cannot fit, use the normal size notice rather than answering an orphaned “that?”.
  return compact(60)
}
