import { localeCopy } from "./catalog.js"
import { outcomes } from "./locales/grounded-extra.js"
import type { GroundedCopy } from "./locales/types.js"

// A search outcome is known locally. Never publish an unverified model-written explanation of why
// something was absent. Quote the user's information question, not the rejected answer or an old turn.
function subject(question: string) {
  const line = question.replace(/[\p{C}\s]+/gu, " ").trim(), end = line.search(/[?？؟]/u)
  const chars = Array.from(end > 0 ? line.slice(0, end + 1) : line)
  return chars.length <= 160 ? chars.join("") : chars.slice(0, 159).join("") + "…"
}

export function groundedNotice(kind: keyof GroundedCopy, question: string, count: number, language: string): string {
  const copy = localeCopy(language)?.grounded
  if (copy) return kind === "discussionAbsent" ? copy.discussionAbsent(count) : copy[kind](subject(question), count)
  const phrases = Object.hasOwn(outcomes, language) ? outcomes[language] : undefined
  if (kind === "discussionAbsent") return `${phrases?.[2] ?? "🔎 → ∅"} · ${count} 💬`
  const missing = kind === "missing"
  return `“${subject(question)}”\n${phrases?.[missing ? 0 : 1] ?? (missing ? "🔎 → ∅" : "⚠ 🔎")} · ${count} 💬`
}
