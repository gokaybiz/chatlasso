import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { makeNumbatCalculator } from "../../dist/adapters/calculator/numbat.js"

const now = Date.parse("2026-01-02T12:00:00Z")
const xml = `<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube><Cube time="2026-01-02"><Cube currency="SEK" rate="11"/></Cube></Cube></gesmes:Envelope>`
const fetch = async () => new Response(xml, { status: 200 })
const calculate = (service, expression, currencies = []) => Effect.runPromise(service.calculate({ expression, currencies }))

test("built calculator includes the bundled WASM, worker and fixture FX path", async () => {
  const service = makeNumbatCalculator({ fetch, now: () => now })
  assert.deepEqual(await calculate(service, "50 m / (5 km/h) -> s"), { value: "36 s" })
  assert.deepEqual(await calculate(service, "1 BTU -> J"), { value: "1055.06 J" })
  assert.deepEqual(await calculate(service, "10 °C -> °F"), { value: "50 °F" })
  assert.deepEqual(await calculate(service, "10 EUR -> SEK", ["EUR", "SEK"]), { value: "110 SEK", rateDate: "2026-01-02" })
  await assert.rejects(calculate(service, "import os"))
  await assert.rejects(calculate(service, "1".repeat(257)))
})
