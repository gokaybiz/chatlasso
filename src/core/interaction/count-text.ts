export type CountKind = "countCharacters" | "countWords" | "countLetter"

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** The needle must be a complete, separately stated grapheme, not part of the sample or another word. */
export function hasLetterOperands(source: string, sample: string, needle: string): boolean {
  const first = source.indexOf(sample), last = source.lastIndexOf(sample)
  if (!sample || !needle || first < 0) return false
  const word = /[\p{L}\p{M}\p{N}]/u.test(needle)
  for (const { index, segment } of graphemes.segment(source)) {
    const end = index + segment.length
    if (segment !== needle || !(end <= last || first + sample.length <= index)) continue
    if (!word || !(/[\p{L}\p{M}\p{N}]$/u.test(source.slice(0, index)) || /^[\p{L}\p{M}\p{N}]/u.test(source.slice(end)))) return true
  }
  return false
}

/** Deterministic Unicode counting over the exact operand admitted by the intent validator. */
export function countText(kind: CountKind, text: string, needle?: string, locale?: string): number {
  if (kind === "countWords") {
    return [...new Intl.Segmenter(locale, { granularity: "word" }).segment(text)].filter(part => part.isWordLike).length
  }
  if (kind === "countCharacters") {
    return [...new Intl.Segmenter(locale, { granularity: "grapheme" }).segment(text)].length
  }
  if (!needle) return 0
  const normalizedNeedle = needle.normalize("NFC").toLocaleLowerCase(locale)
  return [...new Intl.Segmenter(locale, { granularity: "grapheme" }).segment(text)]
    .filter(part => part.segment.normalize("NFC").toLocaleLowerCase(locale) === normalizedNeedle).length
}
