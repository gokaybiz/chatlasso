export type CountKind = "countCharacters" | "countWords" | "countLetter"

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
