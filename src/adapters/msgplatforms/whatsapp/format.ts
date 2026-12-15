import { renderSummary, type SummaryReport } from "../../../core/summary/render.js"

// WhatsApp has no general Markdown escaping. Use visible lookalikes for formatting
// markers in chat-derived fields; keep word-internal underscores such as ticket_id.
const escapes: Readonly<Record<string, string>> = { "*": "∗", "_": "＿", "~": "∼", "`": "ˋ" }
const literal = (value: string) => value.replace(/[*~`]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, c => escapes[c]!)

export const formatWhatsAppSummary = (report: SummaryReport): string => renderSummary(report, {
  text: literal, prose: formatWhatsAppText, heading: s => `*${literal(s)}*`, detail: s => `_${literal(s)}_`
})

const escaped = (text: string, index: number) => {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++
  return slashes % 2 === 1
}

const boldText = (text: string) => {
  type Marker = { start: number; end: number; size: 2 | 3; closing: boolean }
  const markers: Marker[] = []
  for (let i = 0; i < text.length;) {
    if (text[i] !== "*") { i++; continue }
    let end = i + 1
    while (text[end] === "*") end++
    const count = end - i
    // Four stars are the touching close/open pair in **a****b**. Other runs are ambiguous.
    const sizes: number[] = count === 4 ? [2, 2] : count === 2 || count === 3 ? [count] : []
    let at = i
    for (const size of sizes) {
      const before = text[at - 1] ?? "", after = text[at + size] ?? ""
      if (!escaped(text, at) && !/\s/u.test(after) && !/[\p{L}\p{N}]/u.test(before))
        markers.push({ start: at, end: at + size, size: size as 2 | 3, closing: false })
      else if (!escaped(text, at) && !/\s/u.test(before) && !/[\p{L}\p{N}]/u.test(after))
        markers.push({ start: at, end: at + size, size: size as 2 | 3, closing: true })
      at += size
    }
    i = end
  }
  const stack: Marker[] = [], spans: { open: Marker; close: Marker }[] = []
  for (const marker of markers) {
    if (marker.closing) {
      let index = -1
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.size === marker.size) { index = i; break }
      if (index >= 0) spans.push({ open: stack.splice(index, 1)[0]!, close: marker })
    } else stack.push(marker)
  }
  spans.sort((a, b) => a.open.start - b.open.start)
  const cleanInner = (value: string) => value.replace(/(?<=\s)\*([^*\s\n](?:[^*\n]*[^*\s\n])?)\*(?=\s)/gu,
    (match, inner: string, offset: number) => escaped(value, offset + match.length - 1) ? match : inner)
  let output = "", cursor = 0
  for (let n = 0; n < spans.length; n++) {
    const first = spans[n]!, group = [first]
    let end = first.close.end, overlapping = false
    // Treat touching/overlapping spans as one unit. Never partially normalize an
    // ambiguous run into new adjacent native markers or drop literal operators.
    while (spans[n + 1] && spans[n + 1]!.open.start <= end) {
      const next = spans[++n]!
      overlapping ||= next.open.start < end
      group.push(next)
      end = Math.max(end, next.close.end)
    }
    if (overlapping || first.open.start < cursor) continue
    const bodies = group.map(span => cleanInner(text.slice(span.open.end, span.close.start)))
    if (bodies.some(body => body.includes("*"))) continue
    output += text.slice(cursor, first.open.start) + `*${bodies.join("")}*`
    cursor = end
  }
  return output + text.slice(cursor)
}

/** Convert only balanced prose Markdown strong spans for WhatsApp's native single-marker bold. */
export const formatWhatsAppText = (text: string): string => {
  let prefix = "\uE000"
  for (let salt = 0; text.includes(prefix); salt++) prefix = `\uE000${salt}:`
  const protectedText: string[] = []
  const protect = (value: string) => `${prefix}${protectedText.push(value) - 1}\uE001`
  const quoteEnd: Readonly<Record<string, string>> = { '"': '"', "“": "”", "‘": "’" }
  let masked = "", cursor = 0
  // Protect original spans once, not recursively: a quote inside code (or code
  // inside a quote) must never leave a masking token in the restored text.
  while (cursor < text.length) {
    const character = text[cursor]!
    const closingQuote = quoteEnd[character]
    if (closingQuote && !escaped(text, cursor)) {
      let close = text.indexOf(closingQuote, cursor + 1)
      while (close >= 0 && escaped(text, close)) close = text.indexOf(closingQuote, close + 1)
      if (close >= 0) {
        masked += protect(text.slice(cursor, close + 1)); cursor = close + 1
        continue
      }
    }
    if (character !== "`" || escaped(text, cursor)) { masked += character; cursor++; continue }
    let end = cursor + 1
    while (text[end] === "`") end++
    const marker = text.slice(cursor, end), fence = marker.length >= 3
    let close = -1, search = end
    while (search < text.length) {
      const tick = text.indexOf("`", search)
      if (tick < 0) break
      let tickEnd = tick + 1
      while (text[tickEnd] === "`") tickEnd++
      if (fence ? tickEnd - tick >= marker.length : tickEnd - tick === marker.length) { close = tickEnd; break }
      search = tickEnd
    }
    if (close < 0) { masked += protect(text.slice(cursor)); break }
    masked += protect(text.slice(cursor, close)); cursor = close
  }
  const token = new RegExp(`${prefix}(\\d+)\uE001`, "gu")
  return boldText(masked).replace(token, (_token, index: string) => protectedText[Number(index)] ?? _token)
}
