import { renderSummary, type SummaryReport } from "../../../core/summary/render.js"

// WhatsApp has no general Markdown escaping. Use visible lookalikes for formatting
// markers in chat-derived fields; keep word-internal underscores such as ticket_id.
const escapes: Readonly<Record<string, string>> = { "*": "∗", "_": "＿", "~": "∼", "`": "ˋ" }
const literal = (value: string) => value.replace(/[*~`]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, c => escapes[c]!)

export const formatWhatsAppSummary = (report: SummaryReport): string => renderSummary(report, {
  text: literal, heading: s => `*${s}*`, detail: s => `_${s}_`
})

const escaped = (text: string, index: number) => {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++
  return slashes % 2 === 1
}

const boldText = (text: string) => {
  let output = ""
  for (let i = 0; i < text.length;) {
    if (text[i] !== "*" || text[i + 1] !== "*" || escaped(text, i) || text[i - 1] === "*" ||
        !text[i + 2] || text[i + 2] === "*" || /\s/u.test(text[i + 2]!) || /[\p{L}\p{N}]/u.test(text[i - 1] ?? "")) {
      output += text[i++]
      continue
    }
    let close = -1
    for (let j = i + 2; j < text.length - 1; j++) {
      if (text[j] === "*" && text[j + 1] === "*" && !escaped(text, j) && text[j - 1] !== "*" &&
          !/\s/u.test(text[j - 1] ?? "") && text[j + 2] !== "*" && !/[\p{L}\p{N}]/u.test(text[j + 2] ?? "")) {
        close = j
        break
      }
    }
    if (close < 0) output += text[i++]
    else {
      output += `*${text.slice(i + 2, close)}*`
      i = close + 2
    }
  }
  return output
}

/** Convert only balanced prose Markdown strong spans for WhatsApp's native single-marker bold. */
export const formatWhatsAppText = (text: string): string => {
  let output = "", proseStart = 0, i = 0
  while (i < text.length) {
    if (text[i] !== "`") { i++; continue }
    output += boldText(text.slice(proseStart, i))
    let end = i + 1
    while (text[end] === "`") end++
    const marker = text.slice(i, end), fence = marker.length >= 3
    let close = -1, cursor = end
    while (cursor < text.length) {
      const tick = text.indexOf("`", cursor)
      if (tick < 0) break
      let tickEnd = tick + 1
      while (text[tickEnd] === "`") tickEnd++
      if ((fence && tickEnd - tick >= marker.length) || (!fence && tickEnd - tick === marker.length)) {
        close = tick
        break
      }
      cursor = tickEnd
    }
    if (close < 0) {
      output += text.slice(i)
      return output
    }
    let closeEnd = close + 1
    while (text[closeEnd] === "`") closeEnd++
    output += text.slice(i, closeEnd)
    i = closeEnd
    proseStart = i
  }
  return output + boldText(text.slice(proseStart))
}
