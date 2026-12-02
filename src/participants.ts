import { senderHashOf } from "./sender-privacy.js"

// Names identify speakers in the supplied conversation. They are never evidence of what that person did.
export interface ParticipantHint { readonly name: string; readonly speaker: string; readonly senderHash?: string }
interface Candidate extends ParticipantHint { readonly identity: string; readonly parts: readonly string[]; readonly labelTokens: readonly string[] }
interface Match { readonly hints: readonly ParticipantHint[]; readonly ambiguous?: readonly string[] }
export const normalizedWords = (s: string) => s.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replace(/ı/g, "i").match(/[\p{L}\p{N}]+/gu) ?? []

/** Resolve each occurrence separately: “Ayşe and Can” is not two people called Ayşe. */
export function matchParticipants(question: string, records: readonly { readonly speaker: string; readonly speakerName?: string | null; readonly senderHash?: string; readonly speakerKey?: string | null }[]): Match {
  const tokens = normalizedWords(question), wanted = new Set(tokens), byFirst = new Map<string, Candidate[]>(), seen = new Set<string>()
  for (const record of records) {
    const { speaker, speakerName } = record, senderHash = senderHashOf(record)
    const identity = record.speakerKey ? "key:" + record.speakerKey : senderHash ? "hash:" + senderHash : "label:" + speaker
    const alias = JSON.stringify([identity, speaker, speakerName])
    if (speakerName === null || seen.has(alias)) continue
    seen.add(alias)
    const name = speakerName ?? speaker, parts = normalizedWords(name), labelTokens = normalizedWords(speaker)
    if (!parts.length || !/\p{L}/u.test(parts[0]!)) continue
    for (const first of new Set([parts[0], labelTokens[0]])) {
      if (!first || !wanted.has(first)) continue
      const group = byFirst.get(first) ?? []
      group.push({ identity, name, speaker, ...(senderHash && { senderHash }), parts, labelTokens }); byFirst.set(first, group)
    }
  }
  const hints = new Map<string, ParticipantHint>()
  for (let i = 0; i < tokens.length; i++) {
    const group = byFirst.get(tokens[i]!)
    if (!group) continue
    let best = 0, matched: Candidate[] = []
    for (const candidate of group) {
      let length = 0
      while (length < candidate.parts.length && candidate.parts[length] === tokens[i + length]) length++
      // A full driver-provided label can disambiguate a person. Never assume a particular platform's ID syntax.
      if (candidate.labelTokens.length > length && candidate.labelTokens.every((word, j) => word === tokens[i + j])) length = candidate.labelTokens.length
      if (!length) continue
      if (length > best) { best = length; matched = [] }
      if (length === best) matched.push(candidate)
    }
    matched = [...new Map(matched.map(m => [m.identity, m])).values()]
    if (matched.length > 1) return { hints: [], ambiguous: matched.map(m => m.name) }
    if (matched.length) { const { identity, name, speaker, senderHash } = matched[0]!; hints.set(identity, { name, speaker, ...(senderHash ? { senderHash } : {}) }); i += best - 1 }
  }
  return { hints: [...hints.values()] }
}
