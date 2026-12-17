export function parseBotName(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const name = value.trim().replace(/^@/u, "")
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/u.test(name) ? name : undefined
}

// Quoted examples aren't summons. An apostrophe within a word (e.g. "what's") isn't an opening quote.
const boundary = /^(?:$|\s|[,;:!?…]|\.+(?=\s|$)|[-–—](?=\s|$))/u

/** Remove one standalone direct address while leaving quoted text, URLs, mail addresses and other handles inert.
 * Undefined means not addressed; an empty string is a request for usage. Leave the question itself intact. */
export function addressedText(name: string | undefined, body: string): string | undefined {
  if (!name) return
  const lower = name.toLowerCase()
  if (!body.toLowerCase().includes(lower)) return
  const text = body.trim()
  if (text.slice(0, name.length).toLowerCase() === lower) {
    const after = text.slice(name.length)
    if (boundary.test(after)) return after.replace(/^(?:[,;:.!?…]+|[-–—](?=\s|$))/u, "").trim()
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  // One ordered scan skips quoted/code spans and yields either a bare name or its @ form.
  const tokens = new RegExp(`(?:^[\\t ]*>[^\\n]*|"[^"\\n]*"|“[^“”\\n]*”|‘[^‘’\\n]*’|\\x60[^\\x60]*\\x60|(?<![\\p{L}\\p{N}_])'[^'\\n]*'|«[^«»]*»)|(?<name>(?<![\\p{L}\\p{N}_@＠./?=])@?${escaped}(?![\\p{L}\\p{N}_@＠/]))`, "gimu")
  for (const match of text.matchAll(tokens)) {
    const token = match.groups?.name
    if (!token) continue
    const mention = token.startsWith("@")
    if ((mention ? token.slice(1) : token).toLowerCase() !== lower) continue
    const index = match.index ?? 0, before = text.slice(0, index)
    // Check the original suffix: stripping punctuation first would accept names inside URLs/queries.
    const originalAfter = text.slice(index + token.length)
    if (!boundary.test(originalAfter)) continue
    const mentionPunctuation = mention && /^([,;:])(?=\s*\S)/u.exec(originalAfter)?.[1]
    const after = originalAfter.replace(/^(?:[,;:]+|[-–—](?=\s|$))/u, "")
    if (!before) return after.replace(/^(?:[,;:.!?…]+|[-–—](?=\s|$))/u, "").trim()
    const left = before.trimEnd()
    const question = left.replace(/,$/u, "").trimEnd(), rest = after.trimStart()
    if (mentionPunctuation && rest) return question + mentionPunctuation + " " + rest
    return rest ? question + (/\n\s*$/u.test(before) ? "\n" : /^[,;:.!?…]/u.test(rest) ? "" : " ") + rest : question
  }
}
