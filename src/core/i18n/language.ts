import { detect } from "tinyld"
import { isControlText } from "../message.js"
import type { BotPersona } from "../interaction/persona.js"

export type ReplyLanguage = string
export interface LanguageContext extends BotPersona { readonly language: ReplyLanguage }
export { uiLanguage, type UiLanguage } from "./catalog.js"

/** Only an ISO-style language code may enter the trusted prompt, including for direct JS callers. */
export function languageCode(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[a-z]{2,3}(?:-[a-z\d]{2,8}){0,3}$/i.test(value)) return
  return value.split("-")[0]!.toLowerCase()
}

function detectMessage(text: string): string | undefined {
  const sample = text.slice(0, 500).replace(/(?:https?:\/\/|www\.)\S+/giu, "").trim()
  if (isControlText(sample) || !/\p{L}{2}/u.test(sample)) return
  // Names like "Ayşe" in an English sentence can dominate the detector. When there's
  // enough other prose, vote on that rather than attributing someone's name to a language.
  const prose = sample.replace(/(?<!\p{L})\p{Lu}[\p{L}\p{M}'’-]*/gu, " ").trim()
  const body = /\p{L}/u.test(prose) ? prose : sample
  const letters = body.toLowerCase().match(/\p{L}/gu) ?? []
  if (letters.length < 8 || new Set(letters).size < 4) return
  return languageCode(detect(body))
}

export function questionLanguage(question: string, fallback: string): string {
  // This is a conservative fallback, not an intent classifier. Do not let a word
  // inside the request (or a quoted phrase) override the language detector.
  const detected = detectMessage(question)
  return detected ?? languageCode(fallback) ?? "en"
}

/** Vote once per original message. Prefer the fallback in a tie, then the earliest tied language. */
export function selectReplyLanguage(kind: string, candidate: unknown, fallback: string, inherited = fallback): string {
  // An ambiguous chat answer can inherit conversation language; other intents use UI fallback.
  return candidate === null && kind === "chat" ? inherited : languageCode(candidate) ?? fallback
}

export function selectLanguage(texts: readonly string[], fallback = "en"): string {
  const preferred = languageCode(fallback) ?? "en"
  const votes = new Map<string, number>()
  let most = 0
  for (const text of texts) {
    const lang = detectMessage(text)
    if (!lang) continue
    const n = (votes.get(lang) ?? 0) + 1
    votes.set(lang, n)
    most = Math.max(most, n)
  }
  if (votes.get(preferred) !== most) for (const [lang, n] of votes) if (n === most) return lang
  return preferred
}
