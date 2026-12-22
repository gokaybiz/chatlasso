import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Fiber } from "effect"
import { makeNumbatCalculator } from "../src/adapters/calculator/numbat.js"
import { functionGuidance, validate } from "../src/adapters/calculator/policy.mjs"

const now = Date.parse("2026-01-02T12:00:00Z")
const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube><Cube time="2026-01-02"><Cube currency="SEK" rate="11"/><Cube currency="USD" rate="1.1"/><Cube currency="GBP" rate="0.8"/><Cube currency="CAD" rate="1.5"/><Cube currency="JPY" rate="160"/></Cube></Cube></gesmes:Envelope>`
const fixtureFetch = async (_url: string | URL | Request, init?: RequestInit) => {
  assert.equal(new URL(String(_url)).href, "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml")
  assert.equal(init?.redirect, "error")
  return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } })
}
const run = (calculator: ReturnType<typeof makeNumbatCalculator>, expression: string, currencies: readonly string[] = []) => Effect.runPromise(calculator.calculate({ expression, currencies }))

test("bundled Numbat calculates math and unit conversions in an isolated worker", async () => {
  const calculator = makeNumbatCalculator({ fetch: fixtureFetch as typeof fetch, now: () => now })
  assert.deepEqual(calculator.functionGuidance, functionGuidance)
  assert.deepEqual(functionGuidance, [
    { function:"circle_area", arguments:["radius"] },
    { function:"circle_circumference", arguments:["radius"] },
    { function:"sphere_area", arguments:["radius"] },
    { function:"sphere_volume", arguments:["radius"] },
    { function:"percentage_change", arguments:["reference", "compared"] }
  ])
  assert.throws(() => validate("hypotenuse(3,4)", []))
  assert.equal((await run(calculator, "2 + 2")).value, "4")
  const detailed = await Effect.runPromise(calculator.calculateWithBreakdown!({ expression: "10 EUR -> SEK", currencies: ["EUR", "SEK"] }, ["1 EUR -> SEK", "2 km -> m"]))
  assert.deepEqual(detailed, {
    result: { value: "110 SEK", rateDate: "2026-01-02" },
    steps: [{ value: "11 SEK", rateDate: "2026-01-02" }, { value: "2000 m" }]
  })
  await assert.rejects(Effect.runPromise(calculator.calculateWithBreakdown!({ expression: "10 EUR -> SEK", currencies: ["EUR", "SEK"] }, ["1 USD -> SEK"])))
  await assert.rejects(Effect.runPromise(calculator.calculateWithBreakdown!({ expression: "2 + 2", currencies: [] }, Array(6).fill("1 + 1"))))
  // The average month is longer than 30 days. A fixed divisor would yield 10.
  assert.equal((await run(calculator, "floor(600 / (2 * (month / day)))")).value, "9")
  assert.equal((await run(calculator, "50 m / (5 km/h) -> s")).value, "36 s")
  assert.equal((await run(calculator, "2 min -> s")).value, "120 s")
  assert.equal((await run(calculator, "sqr(3) + hypot2(3,4)")).value, "14")
  assert.equal((await run(calculator, "2 kWh + 3 MWh -> Wh")).value, "3002000 Wh")
  assert.equal((await run(calculator, "2 kilowatthour + 3 megawatthour -> watthour")).value, "3002000 Wh")
  assert.equal((await run(calculator, "10 m^2 -> cm^2")).value, "100000 cm²")
  assert.equal((await run(calculator, "1 BTU -> J")).value, "1055.06 J")
  assert.equal((await run(calculator, "10 °C -> °F")).value, "50 °F")
  assert.equal((await run(calculator, "1 m * s")).value, "1 m·s")
  assert.equal((await run(calculator, "1 m^2 * s")).value, "1 m²·s")
  assert.equal((await run(calculator, "1 m/(s*kg)")).value, "1 m/(kg·s)")
  assert.equal((await run(calculator, "2 GiB -> MiB")).value, "2048 MiB")
  assert.equal((await run(calculator, "1 m^3 -> km * m^2")).value, "0.001 km·m²")
  assert.equal((await run(calculator, "2 mWh -> Wh")).value, "0.002 Wh")
  assert.equal((await run(calculator, "14.7 PSI -> Pa")).value, "101353 Pa")
  assert.equal((await run(calculator, "1 km -> m")).value, "1000 m")
  assert.equal((await run(calculator, "1‰")).value, "0.001")
  assert.equal((await run(calculator, "80 L * (1 - 25%)")).value, "60 L")
  for (const invalid of ["13 % 4", "5 %%", "% 5", "5 -> % %"]) assert.throws(() => validate(invalid, []))
  assert.equal((await run(calculator, "sqrt(9) + sin(pi/2)")).value, "4")
  assert.equal((await run(calculator, "sqrt((3 m)^2 + (4 m)^2) -> m")).value, "5 m")
  assert.equal((await run(calculator, "(15 GBP + 18 EUR) -> CAD", ["GBP", "EUR", "CAD"])).value, "55.125 CAD")
  assert.equal((await run(calculator, "(15 GBP + 18 EUR) -> JPY", ["GBP", "EUR", "JPY"])).value, "5880 JPY")
  assert.equal((await run(calculator, "(10 EUR + 20 CAD) -> CAD", ["EUR", "CAD"])).value, "35 CAD")
  assert.deepEqual(await run(calculator, "90 CAD / 30 CAD", ["CAD"]), { value: "3", rateDate: "2026-01-02" })
  assert.deepEqual(await run(calculator, "floor(90 CAD / (30 CAD * 2))", ["CAD"]), { value: "1", rateDate: "2026-01-02" })
  const usdVsEur = await run(calculator, "(100 USD / 100 EUR - 1) -> %", ["USD", "EUR"])
  const eurVsUsd = await run(calculator, "(100 EUR / 100 USD - 1) -> %", ["EUR", "USD"])
  assert.deepEqual(await run(calculator, "percentage_change(100 EUR, 100 USD) -> %", ["EUR", "USD"]), usdVsEur)
  assert.deepEqual(await run(calculator, "percentage_change(100 USD, 100 EUR) -> %", ["USD", "EUR"]),
    { value:"10 %", rateDate:"2026-01-02" })
  assert.match(usdVsEur.value, /^-?\d+(?:\.\d+)? %$/)
  assert.match(eurVsUsd.value, /^-?\d+(?:\.\d+)? %$/)
  assert.equal(usdVsEur.rateDate, "2026-01-02")
  assert.equal(eurVsUsd.rateDate, "2026-01-02")
  assert.deepEqual(await run(calculator, "(90 CAD / 100 CAD - 1) -> %", ["CAD"]), { value:"-10 %", rateDate:"2026-01-02" })
  await assert.rejects(run(calculator, "90 CAD / 30 USD", ["CAD", "USD"]))
  await assert.rejects(run(calculator, "90 CAD / 30 USD -> CAD", ["CAD", "USD"]))
  await assert.rejects(run(calculator, "90 CAD / 30 USD -> % %", ["CAD", "USD"]))
  await assert.rejects(run(calculator, "90 CAD", ["CAD"]))
  await assert.rejects(run(calculator, "90 CAD / 30 CAD * CAD", ["CAD"]))
  for (const expression of ["1 euro -> euro", "1 € -> €", "1 eur -> eur", "1 kiloeuro -> kiloeuro", "1 k€ -> k€"]) {
    assert.throws(() => validate(expression, []))
    await assert.rejects(run(calculator, expression))
  }
  assert.throws(() => validate("min(3,4)", []))
  await assert.rejects(run(calculator, "min(3,4)"))
  await assert.rejects(run(calculator, "1 / 0"))
  await assert.rejects(run(calculator, "1; quit"))
  await assert.rejects(run(calculator, "1 + (2 * 3"))
  await assert.rejects(run(calculator, "2 ^ 1000000000"))
  await assert.rejects(run(calculator, "9 ** 9"))
  await assert.rejects(run(calculator, "NaN"))
  const fiber = Effect.runFork(calculator.calculate({ expression: "2 + 2", currencies: [] }))
  await new Promise(resolve => setTimeout(resolve, 20))
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.equal((await run(calculator, "3 + 4")).value, "7")
})

test("actual ECB single-quoted Sender document is accepted; future dates are rejected", async () => {
  const actual = `<?xml version="1.0" encoding="UTF-8"?>\n<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><gesmes:subject>Reference rates</gesmes:subject><gesmes:Sender><gesmes:name>European Central Bank</gesmes:name></gesmes:Sender><Cube><Cube time='2026-12-17'><Cube currency='SEK' rate='11.3355'/></Cube></Cube></gesmes:Envelope>`
  const calculator = makeNumbatCalculator({ fetch: (async () => new Response(actual)) as typeof fetch, now: () => Date.parse("2026-12-17T12:00:00Z") })
  assert.deepEqual(await run(calculator, "10 EUR -> SEK", ["EUR", "SEK"]), { value: "113.355 SEK", rateDate: "2026-12-17" })
  const future = makeNumbatCalculator({ fetch: (async () => new Response(actual)) as typeof fetch, now: () => Date.parse("2026-12-16T12:00:00Z") })
  await assert.rejects(run(future, "10 EUR -> SEK", ["EUR", "SEK"]))
})

test("fixture ECB rates are fetched once, cached, and return a date", async () => {
  let requests = 0
  const calculator = makeNumbatCalculator({ fetch: (async (...args) => { requests++; return fixtureFetch(...args) }) as typeof fetch, now: () => now })
  assert.deepEqual(await run(calculator, "10 EUR -> SEK", ["EUR", "SEK"]), { value: "110 SEK", rateDate: "2026-01-02" })
  assert.deepEqual(await run(calculator, "2 EUR -> SEK", ["EUR", "SEK"]), { value: "22 SEK", rateDate: "2026-01-02" })
  assert.equal((await run(calculator, "(22 * 0.5) SEK -> EUR", ["SEK", "EUR"])).value, "1 EUR")
  assert.equal(requests, 1)
  await assert.rejects(run(calculator, "10 EUR -> SEK", ["EUR"]))
  await assert.rejects(run(calculator, "10 EUR -> XYZ", ["EUR", "SEK"]))
  await assert.rejects(run(calculator, "(15 GBP + 18 EUR) -> CAD", ["GBP", "EUR"]))
  await assert.rejects(run(calculator, "(15 GBP + 18 EUR) -> CAD", ["GBP", "CAD", "USD"]))
})

test("invalid requests, unavailable rates, and oversized inputs fail closed", async () => {
  const calculator = makeNumbatCalculator({ fetch: fixtureFetch as typeof fetch, now: () => now })
  await assert.rejects(run(calculator, "2 + 2", ["usd"]))
  await assert.rejects(run(calculator, "2 + 2", ["USD", "USD"]))
  await assert.rejects(run(calculator, "2 + 2", ["XXX"]))
  let requests = 0
  const noFetch = makeNumbatCalculator({ fetch: (async () => { requests++; return new Response(xml) }) as typeof fetch, now: () => now })
  await assert.rejects(run(noFetch, "1+1", ["EUR", "SEK"]))
  await assert.rejects(run(noFetch, "2 + 2", ["EUR", "SEK"]))
  await assert.rejects(run(noFetch, "random() EUR -> SEK", ["EUR", "SEK"]))
  await assert.rejects(run(noFetch, "90 CAD / 30 CAD", []))
  await assert.rejects(run(noFetch, "90 CAD / 30 CAD", ["CAD", "USD"]))
  await assert.rejects(run(noFetch, "90 CAD", ["CAD"]))
  assert.equal(requests, 0)
  assert.equal((await run(noFetch, "1_000_001")).value, "1000001")
  await assert.rejects(run(calculator, "2".repeat(257)))
  const unavailable = makeNumbatCalculator({ fetch: (async () => new Response("bad", { status: 503 })) as typeof fetch, now: () => now })
  await assert.rejects(run(unavailable, "10 EUR -> SEK", ["EUR", "SEK"]))
  const malformed = makeNumbatCalculator({ fetch: (async () => new Response(xml.replace("</Cube></Cube></gesmes:Envelope>", "</Cube></gesmes:Envelope>"))) as typeof fetch, now: () => now })
  await assert.rejects(run(malformed, "10 EUR -> SEK", ["EUR", "SEK"]))
  for (const badXml of [
    xml.replace('rate="11"', 'rate="0"'),
    xml.replace('<Cube currency="USD" rate="1.1"/>', '<Cube currency="SEK" rate="1.1"/>'),
    xml.replace("2026-01-02", "2025-01-01")
  ]) {
    const invalid = makeNumbatCalculator({ fetch: (async () => new Response(badXml)) as typeof fetch, now: () => now })
    await assert.rejects(run(invalid, "10 EUR -> SEK", ["EUR", "SEK"]))
  }
})
