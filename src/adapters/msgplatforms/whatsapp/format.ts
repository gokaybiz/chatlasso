import { renderSummary, type SummaryReport } from "../../../core/summary/render.js"

// WhatsApp has no general Markdown escaping. Use visible lookalikes for formatting
// markers in chat-derived fields; keep word-internal underscores such as ticket_id.
const escapes: Readonly<Record<string, string>> = { "*": "∗", "_": "＿", "~": "∼", "`": "ˋ" }
const literal = (value: string) => value.replace(/[*~`]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, c => escapes[c]!)

export const formatWhatsAppSummary = (report: SummaryReport): string => renderSummary(report, {
  text: literal, heading: s => `*${s}*`, detail: s => `_${s}_`
})
