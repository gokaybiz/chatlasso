/** Only a driver-declared pseudonym may cross the model boundary; private keys are never a fallback. */
export function canonicalHash(value: unknown): string | undefined {
  return typeof value === "string" && value.length === 8 && /^[0-9a-f]+$/i.test(value) ? value.toLowerCase() : undefined
}
export function senderHashOf(m: { readonly senderHash?: string; readonly speakerKey?: string | null }) {
  return m.speakerKey === null ? undefined : canonicalHash(m.senderHash)
}
/** Match actual protected tags, including in markup or concatenated text, not every eight-digit number. */
export function redactSenderHashes(text: string, known: (hash: string) => boolean): string {
  return text.replace(/[0-9a-f]{8,}/gi, (run: string, offset: number) => {
    // Preserve a separate longer quantity or full digest. A stray hex letter next to a
    // pseudonym, e.g. "f" + a copied tag, is not enough to defeat the send guard.
    if (run.length > 8 && (/^\d+$/.test(run) || [32, 40, 64].includes(run.length)) &&
        !/[\p{L}\p{N}]/u.test(text[offset - 1] ?? "") && !/[\p{L}\p{N}]/u.test(text[offset + run.length] ?? "")) return run
    let output = "", start = 0
    for (let i = 0; i + 8 <= run.length; i++) {
      if (!known(run.slice(i, i + 8).toLowerCase())) continue
      output += run.slice(start, i) + "…"; start = i + 8; i = start - 1
    }
    return start ? output + run.slice(start) : run
  })
}
