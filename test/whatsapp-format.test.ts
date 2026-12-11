import assert from "node:assert/strict"
import test from "node:test"
import { formatWhatsAppText, formatWhatsAppSummary } from "../src/adapters/msgplatforms/whatsapp/format.js"

test("WhatsApp prose strong spans become native bold conservatively and idempotently", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["This is **important**.", "This is *important*."],
    ["**Önemli** ve **A**", "*Önemli* ve *A*"],
    ["*native bold*", "*native bold*"],
    ["* list item", "* list item"],
    ["2**3=8", "2**3=8"],
    ["2**3**4", "2**3**4"],
    ["**start", "**start"],
    ["***ambiguous***", "***ambiguous***"],
    ["**unbalanced***", "**unbalanced***"],
    ["\\**literal**", "\\**literal**"],
    ["`**code**` and **bold**", "`**code**` and *bold*"],
    ["```js\nconst x = **literal**\n``` **bold**", "```js\nconst x = **literal**\n``` *bold*"],
    ["```unclosed **literal**", "```unclosed **literal**"],
    ["**bold** and **more**", "*bold* and *more*"],
  ]
  for (const [input, expected] of cases) {
    assert.equal(formatWhatsAppText(input), expected, input)
    assert.equal(formatWhatsAppText(formatWhatsAppText(input)), expected, `idempotence: ${input}`)
  }
})

test("summary rendering preserves existing native style and escaped source literals", () => {
  const rendered = formatWhatsAppSummary({ language: "en", window: { kind: "count", requestedCount: 3, before: 0 }, included: 1,
    coverage: { complete: true, note: "" }, summary: { participants: [], events: ["literal 3*4 and **source**"], discussions: [] } })
  assert.match(rendered, /_Messages included: 1\/3_/)
  assert.match(rendered, /literal 3∗4 and ∗∗source∗∗/)
})
