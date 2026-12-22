import { Schema } from "effect"
import { en } from "./locales/en.js"
import { tr } from "./locales/tr.js"
import { sv } from "./locales/sv.js"
import { es } from "./locales/es.js"
import { neutralCopy } from "./locales/neutral.js"
import type { LocaleCopy, ReplyCopy } from "./locales/types.js"
import type { MemoryEntry } from "../ports/memory.js"

const UiLanguageSchema = Schema.Literals(["en", "tr", "sv", "es"])
export type UiLanguage = typeof UiLanguageSchema.Type
const isUiLanguage = Schema.is(UiLanguageSchema)
export const uiLanguage = (language: string) => isUiLanguage(language) ? language : undefined
const locales = { en, tr, sv, es } satisfies Record<UiLanguage, LocaleCopy>
export const uiLanguages: readonly UiLanguage[] = Object.freeze(Object.keys(locales) as UiLanguage[])
export const localeCopy = (language: string): LocaleCopy | undefined => isUiLanguage(language) ? locales[language] : undefined

// Unknown languages use symbols for reports and replies, but English for interaction and cooldown notices.
// A language with only grounded-outcome translations is handled by groundedNotice.
const fallback = { ...neutralCopy, interaction: en.interaction, quota: en.quota, weatherFooter: en.weatherFooter }
export const copyFor = (language: string) => localeCopy(language) ?? fallback
export const mentionText = (language: string) => copyFor(language).interaction
export const projectReply = (language: string) => `${mentionText(language).project}\nhttps://github.com/gokaybiz/chatlasso`
export const replyText = (language: string): ReplyCopy => copyFor(language).reply

export const renderMemoryRow = (entry: MemoryEntry, language: string): string => {
  const provenance = copyFor(language).memoryProvenance
  return `• ${entry.text}${entry.savedByLabel ? ` ${provenance.savedBy(entry.savedByLabel)}` : ` ${provenance.unknown}`}${entry.sourceLabel ? provenance.source(entry.sourceLabel) : ""}`
}

/** Exact rendered row forms in every supported locale and the neutral fallback. */
export const renderedMemoryRowMatches = (entry: MemoryEntry, text: string): boolean =>
  [...Object.keys(locales), "und"].some(language => {
    const row = renderMemoryRow(entry, language)
    return text === row || text === row.slice(2)
  })
