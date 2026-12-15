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
    ["\\**literal**", "\\**literal**"],
    ["**start", "**start"],
    ["***kalın***", "*kalın*"],
    ["**outer *inner* end**", "*outer inner end*"],
    ["**2*3*4**", "**2*3*4**"],
    ["**a*b*c**", "**a*b*c**"],
    ["“**literal**”", "“**literal**”"],
    ["**outer ***inner*** end**", "**outer ***inner*** end**"],
    ["**Use `x` now**", "*Use `x` now*"],
    ["**Use “x” now**", "*Use “x” now*"],
    ["**a****b**", "*ab*"],
    ["***ambiguous***", "*ambiguous*"],
    ["**unbalanced***", "**unbalanced***"],
    ["\\**literal**", "\\**literal**"],
    ["`**code**` and **bold**", "`**code**` and *bold*"],
    ["```js\nconst x = **literal**\n``` **bold**", "```js\nconst x = **literal**\n``` *bold*"],
    ["```unclosed **literal**", "```unclosed **literal**"],
    ["**bold** and **more**", "*bold* and *more*"],
    ['`const s="abc";`', '`const s="abc";`'],
    ['"quoted" \uE0000\uE001 **bold**', '"quoted" \uE0000\uE001 *bold*'],
    ["**ok****outer ***inner*** end**", "**ok****outer ***inner*** end**"],
    ["**ok****2*3*4****end**", "**ok****2*3*4****end**"],
    ["**outer *inner\\* end**", "**outer *inner\\* end**"],
  ]
  for (const [input, expected] of cases) {
    assert.equal(formatWhatsAppText(input), expected, input)
    assert.equal(formatWhatsAppText(formatWhatsAppText(input)), expected, `idempotence: ${input}`)
  }
})

test("summary body formats generated strong prose while source labels remain escaped", () => {
  const rendered = formatWhatsAppSummary({ language: "en", window: { kind: "count", requestedCount: 3, before: 0 }, included: 1,
    coverage: { complete: true, note: "" }, summary: { participants: [{ speaker: "**unsafe**", contributions: ["A **bold** point"] }], events: ["literal 3*4 and **important**"], discussions: [] } })
  assert.match(rendered, /_Messages included: 1\/3_/)
  assert.match(rendered, /literal 3\*4 and \*important\*/)
  assert.match(rendered, /∗∗unsafe∗∗/)
  assert.match(rendered, /A \*bold\* point/)
  assert.equal(rendered.includes("∗∗important∗∗"), false)
})
