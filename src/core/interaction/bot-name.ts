export function parseBotName(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const name = value.trim().replace(/^@/u, "")
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/u.test(name) ? name : undefined
}

// Quoted examples aren't summons. An apostrophe within a word (e.g. "what's") isn't an opening quote.
const tokens = /^[\t ]*>[^\n]*|"[^"\n]*"|“[^“”\n]*”|‘[^‘’\n]*’|`[^`]*`|(?<![\p{L}\p{N}_])'[^'\n]*'|«[^«»]*»|(@[A-Za-z][A-Za-z0-9_]*)/gmu
const boundary = /^(?:$|\s|[,;:!?…]|\.+(?=\s|$)|[-–—](?=\s|$))/u

/** Remove one direct address, not names in passing, mail addresses, URLs or parts of other handles.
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
  for (const match of text.matchAll(tokens)) {
    const token = match[1]
    if (!token || token.slice(1).toLowerCase() !== lower) continue
    const before = text.slice(0, match.index), after = text.slice(match.index + token.length)
    if (!boundary.test(after) || (before && !/\s$/u.test(before))) continue
    if (!before) return after.replace(/^(?:[,;:.!?…]+|[-–—](?=\s|$))/u, "").trim()
    const left = before.trimEnd()
    const question = left.replace(/,$/u, "").trimEnd(), rest = after.trimStart()
    return rest ? question + (/^[,;:.!?…]/u.test(rest) ? "" : " ") + rest : question
  }
}
