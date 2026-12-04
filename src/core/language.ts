import { detect } from "tinyld"
import { isControlText } from "./message.js"
import type { BotPersona } from "./persona.js"

export type ReplyLanguage = string
export interface LanguageContext extends BotPersona { readonly language: ReplyLanguage }
export type UiLanguage = "en" | "tr" | "sv" | "es"

export function uiLanguage(language: string): UiLanguage | undefined {
  switch (language) {
    case "tr": case "sv": case "es": case "en": return language
  }
}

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
  // Common Turkish question words also work when a phone keyboard omitted diacritics.
  if (/(?:^|\s)(?:neden|niye|niçin|nicin|nasıl|nasil|hangi|nerede|nerenin|kaç|kac|kim\s+iktidar(?:da)?)(?=\s|[?!.]|$)|^ne oldu\b/iu.test(question)) return "tr"
  return detectMessage(question) ?? languageCode(fallback) ?? "en"
}

/** Vote once per original message. Prefer the fallback in a tie, then the earliest tied language. */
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
