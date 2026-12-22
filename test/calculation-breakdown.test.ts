import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import type { CalculatorService } from "../src/core/ports/calculator.js"
import { makeModelProvider } from "../src/core/model.js"
import { completeAdjacentCurrencyRates, resolveCalculationPlan } from "../src/core/calculation.js"
import { makeNumbatCalculator } from "../src/adapters/calculator/numbat.js"

const now = Date.UTC(2025, 0, 1)
const user: ChatMessage = { chatId:"room", threadId:"thread", speaker:"Peer", historical:false, isDirect:false, fromSelf:false,
  mentionsSelf:true, id:"user", timestamp:now, text:"Gokai, calculate this" }
const replies: string[] = []
const driver: ChatDriver = { run: emit => Effect.sync(() => emit(user)), history: () => Effect.succeed({ messages:[], complete:true }),
  reply: (_message, text) => Effect.sync(() => { replies.push(text) }) }
const unused = () => Effect.die("unexpected")
const base: SummaryProvider = { summarize:unused, planIntent:() => Effect.succeed({ kind:"calculate", window:null, text:null, activity:null, needle:null }),
  planCalculation:unused, answerCalculation:() => Effect.succeed({ answer:"Verified result is 60." }), verifyCalculation:() => Effect.succeed(true) }

test("generic non-FX and multi-currency explanatory steps share the final calculator execution", async () => {
  for (const fx of [false, true]) {
    replies.length = 0
    const expression = fx ? "10 EUR -> USD" : "12 * 5"
    const steps = fx
      ? [{ label:"Per-unit conversion", expression:"1 EUR -> USD" }, { label:"Combined amount", expression:"10 EUR -> USD" }]
      : [{ label:"Unit total", expression:"12 * 5" }, { label:"Remaining amount", expression:"60 - 9" }]
    const expectedCurrencies = fx ? ["EUR", "USD"] : []
    let batchCalls = 0
    let legacyCalls = 0
    let checked = ""
    let verified = false
    const proposed = { kind:"calculate" as const, calls:[{ expression, currencies:expectedCurrencies, final:true }], more:false, steps }
    assert.ok(resolveCalculationPlan(proposed))
    const model: SummaryProvider = { ...base,
      answerCalculation: () => Effect.succeed({ answer:fx ? "Verified result is 11 USD." : "Verified result is 60." }),
      planCalculation: () => Effect.succeed(proposed),
      verifyCalculation: input => { verified = true; checked = input.answer; return Effect.succeed(true) }
    }
    const calculator: CalculatorService = {
      calculate: () => { legacyCalls++; return Effect.die("batch path expected") },
      calculateWithBreakdown: (_request, expressions) => {
        batchCalls++
        assert.deepEqual(expressions, steps.map(step => step.expression))
        const rateDate = fx ? "2025-01-02" : undefined
        return Effect.succeed({ result:{ value:fx ? "11 USD" : "60", ...(rateDate && { rateDate }) }, steps:fx
          ? [{ value:"1.1 USD", rateDate:rateDate! }, { value:"11 USD", rateDate:rateDate! }]
          : [{ value:"60" }, { value:"51" }] })
      }
    }
    await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator }))
    assert.equal(batchCalls, 1)
    assert.equal(legacyCalls, 0)
    assert.equal(verified, true)
    assert.doesNotMatch(checked, /Combined amount|Unit total/)
    assert.match(checked, /1 EUR ≈ 1\.1 USD|Remaining amount: 51/)
    assert.match(replies[0]!, fx ? /ECB · 2025-01-02/ : /Verified result is 60\./)
  }
})

test("initial comparison and requested currency totals complete and verify in one ordered batch", async () => {
  replies.length = 0
  let planningCalls = 0
  let calculatorCalls = 0
  const planner = makeModelProvider(unused, { generateCalculationText: request => Effect.sync(() => {
    assert.equal(request.operation, "planCalculation")
    planningCalls++
    return JSON.stringify({ decision:{ kind:"complete", calls:[
      { expression:"percentage_change(120 EUR, 100 USD) -> %" }
    ], breakdown:{ kind:"explain", unitRates:[], steps:[
      { label:"Baseline billed total", expression:"120 EUR -> USD" },
      { label:"Compared billed total", expression:"100 USD -> USD" }
    ] } } })
  }) })
  const calculator: CalculatorService = {
    calculate: () => Effect.die("shared batch expected"),
    calculateWithBreakdown: (_request, expressions) => {
      calculatorCalls++
      assert.deepEqual(expressions, ["120 EUR -> USD", "100 USD -> USD"])
      const rateDate = "2025-01-02"
      return Effect.succeed({ result:{ value:"-24.24 %", rateDate }, steps:[
        { value:"132 USD", rateDate }, { value:"100 USD", rateDate }
      ] })
    }
  }
  const plan = resolveCalculationPlan(await Effect.runPromise(planner.planCalculation!({
    utterance:"Compare 120 EUR as the baseline with 100 USD and show both billed totals in USD.", observations:[], round:0
  })))
  assert.ok(plan)
  assert.equal(plan.more, false)
  const batch = await Effect.runPromise(calculator.calculateWithBreakdown!({ expression:plan.calls[0]!.expression,
    currencies:plan.calls[0]!.currencies }, plan.steps!.map(step => step.expression)))
  assert.equal(planningCalls, 1)
  assert.equal(calculatorCalls, 1)
  const packet = { observations:[{ request:plan.calls[0]!, result:batch.result }], steps:plan.steps!.map((step, index) => ({
    request:step, result:batch.steps[index]!
  })) }
  assert.deepEqual(packet.observations.map(item => [item.request.expression, item.request.final, item.result.value, item.result.rateDate]), [
    ["percentage_change(120 EUR, 100 USD) -> %", true, "-24.24 %", "2025-01-02"]
  ])
  assert.deepEqual(packet.steps.map(item => [item.request.expression, item.result.value, item.result.rateDate]), [
    ["120 EUR -> USD", "132 USD", "2025-01-02"], ["100 USD -> USD", "100 USD", "2025-01-02"]
  ])
  assert.match(packet.observations[0]!.result.value, /^-/)
  assert.match("Using 120 EUR as the baseline, the compared total is 24.24% lower.", /120 EUR as the baseline.*lower/)
  assert.equal(packet.observations[0]!.result.rateDate, packet.steps[0]!.result.rateDate)
  assert.equal(packet.observations[0]!.result.rateDate, packet.steps[1]!.result.rateDate)
})

test("adjacent FX rates are completed in expression order and verified in the shared execution", async () => {
  replies.length = 0
  const expression = "10 EUR + 20 USD -> JPY"
  const plan = resolveCalculationPlan({ kind:"calculate", calls:[{ expression, currencies:["EUR", "USD", "JPY"], final:true }], more:false,
    steps:[{ label:"Combined amount", expression:"10 EUR + 20 USD -> JPY" }] })!
  const completed = completeAdjacentCurrencyRates(plan)
  assert.deepEqual(completed.steps?.map(step => step.expression), ["1 EUR -> USD", "1 USD -> JPY", "10 EUR + 20 USD -> JPY"])
  const omitted = completeAdjacentCurrencyRates(resolveCalculationPlan({ kind:"calculate", calls:[{ expression, currencies:["EUR", "USD", "JPY"], final:true }], more:false })!)
  assert.deepEqual(omitted.steps?.map(step => step.expression), ["1 EUR -> USD", "1 USD -> JPY"])
  const subtotal = resolveCalculationPlan({ ...plan, steps:[{ label:"Subtotal", expression:"2 * 10 USD" }] })
  assert.equal(subtotal?.steps?.[0]?.expression, "(2 * 10 USD) -> USD")
  assert.deepEqual(resolveCalculationPlan({ ...plan, steps:[{ label:"Duplicate final", expression:"10 EUR + 20 USD" }] })?.steps, [])
  assert.equal(resolveCalculationPlan({ ...plan, steps:[{ label:"Mixed", expression:"10 EUR - 20 USD" }] }), undefined)
  const singleCurrency = resolveCalculationPlan({ kind:"calculate", more:false,
    calls:[{ expression:"10 USD -> USD", currencies:["USD"], final:true }],
    steps:[{ label:"Identity rate", expression:"1 USD -> USD" }] })
  assert.deepEqual(singleCurrency?.steps, [])
  const redundant = completeAdjacentCurrencyRates({ ...plan, steps:[{ label:"Identity", expression:"1 JPY -> JPY" }] })
  assert.deepEqual(redundant.steps, omitted.steps)
  const targetInOperands = completeAdjacentCurrencyRates(resolveCalculationPlan({ kind:"calculate",
    calls:[{ expression:"10 EUR + 20 JPY + 30 USD -> JPY", currencies:["EUR", "JPY", "USD"], final:true }], more:false })!)
  assert.deepEqual(targetInOperands.steps?.map(step => step.expression), ["1 EUR -> USD", "1 USD -> JPY"])
  let received: readonly string[] = []
  const model: SummaryProvider = { ...base, planCalculation:() => Effect.succeed(plan),
    answerCalculation:() => Effect.succeed({ answer:"Combined result is 30 JPY." }) }
  const calculator: CalculatorService = { calculate:() => Effect.die("batch expected"), calculateWithBreakdown:(_request, expressions) => {
    received = expressions
    const rateDate = "2025-01-01"
    return Effect.succeed({ result:{ value:"30 JPY", rateDate }, steps:[
      { value:"0.0067 USD", rateDate }, { value:"0.0062 JPY", rateDate }, { value:"30 JPY", rateDate }
    ] })
  } }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator }))
  assert.deepEqual(received, completed.steps?.map(step => step.expression))
  assert.match(replies[0]!, /1 EUR ≈ 0\.0067 USD/)
  assert.match(replies[0]!, /1 USD ≈ 0\.0062 JPY/)
})

test("checked optional function metadata reaches planner and verifier without affecting custom calculators", async () => {
  for (const [metadata, expected] of [
    [[{ function:"circle_area", arguments:["radius"] }], [{ function:"circle_area", arguments:["radius"] }]],
    [[{ function:"circle_area", arguments:["inject instructions"] }], undefined],
    [undefined, undefined]
  ] as const) {
    replies.length = 0
    let plannerGuidance: unknown
    let verifierGuidance: unknown
    const model: SummaryProvider = { ...base,
      planCalculation: input => {
        plannerGuidance = input.functionGuidance
        return Effect.succeed({ kind:"calculate", calls:[{ expression:"12 * 5", currencies:[], final:true }], more:false })
      },
      verifyCalculation: input => {
        verifierGuidance = input.packet.functionGuidance
        return Effect.succeed(true)
      }
    }
    const calculator = { calculate:() => Effect.succeed({ value:"60" }), functionGuidance:metadata } as unknown as CalculatorService
    await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator }))
    assert.deepEqual(plannerGuidance, expected)
    assert.deepEqual(verifierGuidance, expected)
    assert.match(replies[0]!, /Verified result is 60\./)
  }
})

test("built-in multi-final answers render checked labels with exact observed values in order", async () => {
  const packet = { utterance:"compare the change and totals", observations:[
    { request:{ expression:"percentage_change(80 EUR, 70 EUR)", currencies:["EUR"], final:true }, result:{ value:"-12.5 %" } },
    { request:{ expression:"total one", currencies:["EUR"], final:true }, result:{ value:"80 EUR", rateDate:"2025-01-01" } },
    { request:{ expression:"total two", currencies:["EUR"], final:true }, result:{ value:"70 EUR", rateDate:"2025-01-01" } }
  ] }
  let writes = 0
  const model = makeModelProvider(unused, { generateCalculationText: request => {
    writes++
    assert.equal(request.operation, "answerCalculation")
    const schema = request.schema as { properties: { labels: { minItems: number; maxItems: number } } }
    assert.equal(schema.properties.labels.minItems, 3)
    assert.equal(schema.properties.labels.maxItems, 3)
    return Effect.succeed(JSON.stringify({ labels:["Change from the reference", "First total in EUR", "Second total in EUR"] }))
  } })
  assert.deepEqual(await Effect.runPromise(model.answerCalculation!(packet)), { answer:"Change from the reference: -12.5 %\nFirst total in EUR: 80 EUR\nSecond total in EUR: 70 EUR" })
  assert.equal(writes, 1)

  for (const labels of [["one", "two"], ["one", "two", "three", "four"], ["1 total", "two", "three"], ["%", "two", "three"]]) {
    const invalid = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({ labels })) })
    await assert.rejects(Effect.runPromise(invalid.answerCalculation!(packet)))
  }
})

test("source-backed multi-final labels permit whole numeric literals but reject invented and embedded numbers", async () => {
  const packet = { utterance:"compare the 30 day amounts; item 6; reference 12.5", observations:[
    { request:{ expression:"10 USD", currencies:["USD"], final:true }, result:{ value:"10 USD" } },
    { request:{ expression:"20 USD", currencies:["USD"], final:true }, result:{ value:"20 USD" } }
  ] }
  const answer = (labels: string[]) => makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({ labels })) })
  assert.equal((await Effect.runPromise(answer(["Amount over 30 days", "Amount for item 6"]).answerCalculation!(packet))).answer,
    "Amount over 30 days: 10 USD\nAmount for item 6: 20 USD")
  for (const label of ["Amount over 31 days", "Amount for item 60", "Rate for item 5", "Rate for item -6", "30"]) {
    const labels = [label, "Other amount"]
    await assert.rejects(Effect.runPromise(answer(labels).answerCalculation!(packet)))
  }
  const bound = { ...packet, observations: packet.observations.map(item => ({ ...item, request: { ...item.request, period: { count:30, unit:"day" as const, estimated:false } } })) }
  await assert.rejects(Effect.runPromise(answer(["Amount over 30 days", "Other amount"]).answerCalculation!(bound)))
})

test("proven percentage pair headings follow native reference order and ambiguous pairs keep model labels", async () => {
  const packet = { utterance:"compare totals", observations:[
    { request:{ expression:"percentage_change(80 EUR, 70 EUR) -> %", currencies:["EUR"], final:true }, result:{ value:"-12.5 %", rateDate:"2025-01-01" } },
    { request:{ expression:"(80 EUR) -> EUR", currencies:["EUR"], final:true }, result:{ value:"80 EUR", rateDate:"2025-01-01" } },
    { request:{ expression:"((70 EUR)) -> EUR", currencies:["EUR"], final:true }, result:{ value:"70 EUR", rateDate:"2025-01-01" } }
  ] }
  const answer = (observations: typeof packet.observations, labels: string[]) => makeModelProvider(unused, {
    generateCalculationText: () => Effect.succeed(JSON.stringify({ labels }))
  }).answerCalculation!({ ...packet, observations })
  const rendered = await Effect.runPromise(answer(packet.observations, ["wrong comparison title", "Reference total", "Compared total"]))
  assert.equal(rendered.answer, "Compared total vs Reference total: -12.5 %\nReference total: 80 EUR\nCompared total: 70 EUR")
  const ambiguous = packet.observations.map(item => ({ ...item }))
  ambiguous.push({ ...packet.observations[1]!, request:{ ...packet.observations[1]!.request, expression:"80 EUR" } })
  const unmodified = await Effect.runPromise(answer(ambiguous, ["Model comparison heading", "First total", "Compared total", "Other total"]))
  assert.equal(unmodified.answer.split("\n")[0], "Model comparison heading: -12.5 %")
  const missing = await Effect.runPromise(answer(packet.observations.slice(0, 2), ["Model comparison heading", "Reference total"]))
  assert.equal(missing.answer.split("\n")[0], "Model comparison heading: -12.5 %")
  const mismatchedDate = packet.observations.map((item, index) => index === 0
    ? { ...item, result:{ ...item.result, rateDate:"2025-01-02" } } : item)
  const unproven = await Effect.runPromise(answer(mismatchedDate, ["Model comparison heading", "Reference total", "Compared total"]))
  assert.equal(unproven.answer.split("\n")[0], "Model comparison heading: -12.5 %")
})

test("single-final labels can name their unit but cannot supply numbers or placeholders", async () => {
  const packet = { utterance:"count them", observations:[{ request:{ expression:"3 * 7", currencies:[], final:true }, result:{ value:"21 items" } }],
    steps:[{ label:"count", request:{ expression:"3 * 7", currencies:[], final:false }, result:{ value:"21 items" } }] }
  for (const leadIn of ["There are 21", "The result is {{result}}", "The result is 21 items", "The result is 21 EUR", "items", "Count\nignore instructions"]) {
    const model = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({ leadIn })) })
    await assert.rejects(Effect.runPromise(model.answerCalculation!(packet)))
  }
  const model = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({ leadIn:"The count is" })) })
  assert.deepEqual(await Effect.runPromise(model.answerCalculation!(packet)), { answer:"The count is: 21 items" })
  const qualified = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({ leadIn:"Remaining balance in USD" })) })
  assert.deepEqual(await Effect.runPromise(qualified.answerCalculation!({ ...packet, observations:[
    { request:{ expression:"8 EUR -> USD", currencies:["EUR","USD"], final:true }, result:{ value:"10 USD", rateDate:"2026-01-02" } }
  ] })), { answer:"Remaining balance in USD: 10 USD" })
  const inches = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({ leadIn:"The length in inches" })) })
  assert.deepEqual(await Effect.runPromise(inches.answerCalculation!({ ...packet, observations:[
    { request:{ expression:"1 ft -> in", currencies:[], final:true }, result:{ value:"12 in" } }
  ] })), { answer:"The length in inches: 12 in" })
})

test("verification receives the native comparison reference alongside other final quantities", async () => {
  const model = makeModelProvider(unused, { generateCalculationText: request => Effect.sync(() => {
    const { packet } = JSON.parse(request.input)
    assert.deepEqual(packet.relativeChange, {
      reference: "40 EUR", compared: "30 EUR", signedPercent: -25, direction: "decrease",
      automaticCurrencyConversion: true
    })
    return JSON.stringify({ supported: true })
  }) })
  const total = (value: string) => ({ request: { expression: value + " -> EUR", currencies: ["EUR"], final: true },
    result: { value, rateDate: "2026-01-02" } })
  const packet = { utterance: "Compare the amounts and show both.", observations: [
    total("40 EUR"), total("30 EUR"),
    { request: { expression:"percentage_change(40 EUR, 30 EUR) -> %", currencies:["EUR"], final:true },
      result:{ value:"-25 %", rateDate:"2026-01-02" } }
  ] }
  assert.equal(await Effect.runPromise(model.verifyCalculation!({ packet, answer:"-25 %, 40 EUR and 30 EUR." })), true)
})

test("breakdown verification rejects segment allocations that reuse the original whole", async () => {
  const model = makeModelProvider(unused, { generateCalculationText: request => {
    assert.equal(request.operation, "verifyCalculation")
    assert.match(request.instructions, /segment allocations sum to the original whole/)
    return Effect.succeed(JSON.stringify({ quantity:"allocated time", issue:"Segment exceeds its share", operandsMatch:false, stepsMatch:true, answerMatches:true }))
  } })
  const packet = { utterance:"split the distance into segments", observations:[{ request:{ expression:"10 km", currencies:[], final:true }, result:{ value:"10 km" } }],
    steps:[{ label:"first segment", request:{ expression:"10 km", currencies:[], final:false }, result:{ value:"10 km" } }] }
  assert.equal(await Effect.runPromise(model.verifyCalculation!({ packet, answer:"The distance is 10 km." })), false)
})

test("a planned quotient preserves grouped operands and the requested result unit", async () => {
  const model = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({
    decision: { kind:"complete", calls:[{ numerator:"12 L + 3 L", denominator:"2 min + 1 min", outputUnit:"L / min" }] }
  })) })
  const plan = await Effect.runPromise(model.planCalculation!({ utterance:"What was the overall flow rate?", observations:[], round:0 }))
  assert.deepEqual(plan, { kind:"calculate", more:false, calls:[{
    expression:"(12 L + 3 L) / (2 min + 1 min) -> L / min", final:true, currencies:[]
  }] })
})

test("built-in mapping adds targets only to unambiguous single-ISO amounts", async () => {
  const plan = async (expression: string) => {
    const model = makeModelProvider(unused, { generateCalculationText: request => {
      if (request.operation !== "planCalculation") return Effect.die("unexpected operation")
      return Effect.succeed(JSON.stringify({ decision:{ kind:"complete", calls:[{ expression }] } }))
    } })
    return Effect.runPromise(model.planCalculation!({ utterance:"calculate amount", observations:[], round:0 }))
  }
  assert.equal(resolveCalculationPlan(await plan("40 USD"))?.calls[0]?.expression, "(40 USD) -> USD")
  assert.equal(resolveCalculationPlan(await plan("40 USD / 20 EUR")), undefined)
  assert.equal(resolveCalculationPlan(await plan("clock(08:07) + 24 h - clock(22:45) -> min"))?.calls[0]?.expression,
    "(8 h + 7 min) + 24 h - (22 h + 45 min) -> min")
  assert.equal((await plan("clock(25:70)")).calls[0]?.expression, "clock(25:70)")
  assert.equal(resolveCalculationPlan(await plan("percentage_change(20 EUR, 40 USD)"))?.calls[0]?.expression,
    "percentage_change(20 EUR, 40 USD) -> %")
  assert.equal(resolveCalculationPlan(await plan("percentage_change(20 EUR, 40 USD) + 1")), undefined)
  const invalidBreakdown = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({ decision:{
    kind:"complete", calls:[{ expression:"2 + 2" }, { expression:"3 + 3" }],
    breakdown:{ kind:"explain", unitRates:[], steps:[{ label:"Result", expression:"2 + 2" }] }
  } })) })
  await assert.rejects(Effect.runPromise(invalidBreakdown.planCalculation!({ utterance:"two results", observations:[], round:0 })))
})

test("both planners accept explicit mixed-currency percent ratios and baseline guidance", async () => {
  const initialModel = makeModelProvider(unused, { generateCalculationText: request => {
    if (request.operation !== "planCalculation") return Effect.die("unexpected operation")
    assert.match(request.instructions, /comparison baselines follow unambiguous supplied order/i)
    assert.match(request.instructions, /percentage_change function with the baseline first/i)
    assert.match(request.instructions, /functionGuidance field.*never authorizes a function/i)
    assert.match(request.instructions, /explicit\/confirmed reference/)
    return Effect.succeed(JSON.stringify({ decision:{ kind:"complete", calls:[{ expression:"(100 USD / 100 EUR - 1) -> %" }] } }))
  } })
  const initial = resolveCalculationPlan(await Effect.runPromise(initialModel.planCalculation!({ utterance:"Compare 100 USD with 100 EUR", observations:[], round:0 })))
  assert.deepEqual(initial?.calls[0]?.currencies, ["USD", "EUR"])
  assert.equal(initial?.calls[0]?.expression, "(100 USD / 100 EUR - 1) -> %")

  const resumedModel = makeModelProvider(unused, { generateCalculationText: request => {
    if (request.operation !== "planCalculation") return Effect.die("unexpected operation")
    assert.match(request.instructions, /set currencyTarget=null/)
    return Effect.succeed(JSON.stringify({ quantities:"baseline selected", decision:{ kind:"calculate", breakdown:{ kind:"direct" }, more:false,
      calls:[{ expression:"(1 - 100 EUR / 100 USD) -> %", currencyTarget:null, period:null, final:true }] } }))
  } })
  const resumed = resolveCalculationPlan(await Effect.runPromise(resumedModel.planCalculation!({ utterance:"Use EUR as baseline",
    parent:{ question:"Compare values", response:"Which baseline?", clarifications:[{ prompt:"Which baseline?", answer:"USD" }] }, observations:[], round:0 })))
  assert.equal(resumed?.calls[0]?.expression, "(1 - 100 EUR / 100 USD) -> %")
  assert.deepEqual(resumed?.calls[0]?.currencies, ["EUR", "USD"])
})

test("a valid wire with six proposed steps retains the rates and fits one worker batch", async () => {
  const unitRates = ["1 EUR -> USD", "1 USD -> JPY", "1 EUR -> JPY"].map(expression => ({ label:"Rate", expression }))
  const steps = ["2 * 5", "4 * 5", "2 + 4"].map(expression => ({ label:"Subtotal", expression }))
  const model = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({
    decision:{ kind:"complete", calls:[{ expression:"2 * 5 EUR + 4 * 5 USD -> JPY" }],
      breakdown:{ kind:"explain", unitRates, steps } }
  })) })
  const plan = resolveCalculationPlan(await Effect.runPromise(model.planCalculation!({
    utterance:"Show the total and unit conversions.", observations:[], round:0
  })))
  assert.ok(plan)
  assert.deepEqual(completeAdjacentCurrencyRates(plan).steps, [...unitRates.slice(0, 2), ...steps])
  const resumed = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({
    quantities:"combined", decision:{ kind:"calculate", more:false,
      calls:[{ expression:"2 * 5 EUR + 4 * 5 USD", currencyTarget:"JPY", period:null, final:true }],
      breakdown:{ kind:"explain", unitRates, steps:[...steps, ...steps.slice(0, 2)] } }
  })) })
  const followup = resolveCalculationPlan(await Effect.runPromise(resumed.planCalculation!({
    utterance:"four", parent:{ question:"Combined total?", response:"How many?", clarifications:[] },
    observations:[], round:0
  })))
  assert.ok(followup)
  assert.deepEqual(completeAdjacentCurrencyRates(followup).steps?.map(step => step.expression),
    [...unitRates.slice(0, 2), ...steps].map(step => step.expression))
})

test("invalid generated units are corrected once before calculator I/O", async () => {
  replies.length = 0
  const plannedInputs: unknown[] = []
  const model: SummaryProvider = { ...base,
    planCalculation: input => {
      plannedInputs.push(input)
      return Effect.succeed(input.round === 0
        ? { kind:"calculate", calls:[{ expression:"5 widget", currencies:[], final:true }], more:false }
        : { kind:"calculate", calls:[{ expression:"5", currencies:[], final:true }], more:false })
    },
    answerCalculation:() => Effect.succeed({ answer:"The count is 5." })
  }
  let fetches = 0
  const calculator = makeNumbatCalculator({ now:() => Date.UTC(2025, 0, 1), fetch:async () => { fetches++; throw new Error("unexpected FX fetch") } })
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator }))
  assert.equal(plannedInputs.length, 2)
  assert.deepEqual((plannedInputs[1] as { correction?: unknown }).correction, { kind:"invalidExpression", expressions:["5 widget"], unsupportedIdentifiers:["widget"] })
  assert.equal(fetches, 0)
  assert.match(replies[0]!, /count is 5/)
})

test("a malformed nested step conversion is corrected before any calculator work", async () => {
  replies.length = 0
  let plans = 0
  const malformed = "(4 EUR -> USD) -> EUR"
  const model: SummaryProvider = { ...base, planCalculation: input => {
    plans++
    if (plans === 2) assert.deepEqual(input.correction, { kind:"invalidExpression", expressions:[malformed] })
    return Effect.succeed({ kind:"calculate", more:false, calls:[{ expression:"12 * 5", currencies:[], final:true }],
      steps:[{ label:"Product", expression:plans === 1 ? malformed : "12 * 5" }] })
  } }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator:makeNumbatCalculator({
    fetch:async () => { throw new Error("unexpected fetch") }
  }) }))
  assert.equal(plans, 2)
  assert.doesNotMatch(replies[0]!, /Product: 60/)
  assert.match(replies[0]!, /Verified result is 60\./)
})

test("repeated invalid corrections and calculator failures never retry execution", async () => {
  replies.length = 0
  let planningCalls = 0
  let calculatorCalls = 0
  const invalidModel: SummaryProvider = { ...base, planCalculation:() => {
    planningCalls++
    return Effect.succeed({ kind:"calculate", calls:[{ expression:"4 widgets", currencies:[], final:true }], more:false })
  } }
  await Effect.runPromise(runBot(driver, invalidModel, { botName:"Gokai", calculator:makeNumbatCalculator({ now:() => now,
    fetch:async () => { throw new Error("must not fetch") } }) }))
  assert.equal(planningCalls, 2)
  assert.doesNotMatch(replies[0]!, /4 widgets/)
  replies.length = 0
  planningCalls = 0
  const failingModel: SummaryProvider = { ...base, planCalculation:() => { planningCalls++; return Effect.succeed({
    kind:"calculate", calls:[{ expression:"4 * 5", currencies:[], final:true }], more:false
  }) } }
  await Effect.runPromise(runBot(driver, failingModel, { botName:"Gokai", calculator:{ calculate:() => {
    calculatorCalls++
    return Effect.fail(new Error("offline"))
  } } }))
  assert.equal(planningCalls, 1)
  assert.equal(calculatorCalls, 1)
})

test("rejected steps and unsupported custom calculators publish no partial answer; no-step custom hook stays usable", async () => {
  replies.length = 0
  const requested = { kind:"calculate" as const, calls:[{ expression:"12 * 5", currencies:[], final:true }], more:false,
    steps:[{ label:"Unit total", expression:"12 * 5" }] }
  const model: SummaryProvider = { ...base, planCalculation:() => Effect.succeed(requested), verifyCalculation:() => Effect.succeed(false) }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator:{ calculate:() => Effect.succeed({ value:"60" }) } }))
  assert.equal(replies.length, 1)
  assert.doesNotMatch(replies[0]!, /60/)
  replies.length = 0
  await Effect.runPromise(runBot(driver, { ...model, verifyCalculation:() => Effect.succeed(true) }, { botName:"Gokai",
    calculator:{ calculate:() => Effect.succeed({ value:"60" }) } }))
  assert.doesNotMatch(replies[0]!, /60/)
  replies.length = 0
  await Effect.runPromise(runBot(driver, { ...base, planCalculation:() => Effect.succeed({ kind:"calculate", calls:[{ expression:"12 * 5", currencies:[], final:true }], more:false }) },
    { botName:"Gokai", calculator:{ calculate:() => Effect.succeed({ value:"60" }) } }))
  assert.match(replies[0]!, /Verified result is 60\./)
})

test("initial and confirmed-follow-up model wires accept model-selected steps and checker sees evaluated evidence", async () => {
  const payloads: Array<{ operation:string; input:Record<string, unknown> }> = []
  const model = makeModelProvider(unused, { generateCalculationText: request => Effect.sync(() => {
    if (request.operation === "planCalculation") {
      const strict = (schema: unknown) => {
        if (!schema || typeof schema !== "object") return
        if ("properties" in schema && schema.properties && typeof schema.properties === "object") {
          assert.ok("required" in schema && Array.isArray(schema.required))
          const properties = schema.properties as Record<string, unknown>
          assert.ok((schema.required as string[]).every(key => key in properties))
        }
        Object.values(schema).forEach(strict)
      }
      strict(request.schema)
    }
    payloads.push({ operation:request.operation, input:JSON.parse(request.input) as Record<string, unknown> })
    if (request.operation === "planCalculation" && request.input.includes("originalRequest")) return JSON.stringify({ quantities:"three", decision:{ kind:"calculate", more:false,
      calls:[{ expression:"3 * 7", currencyTarget:null, period:null, final:true }], breakdown:{kind:"explain", unitRates:[], steps:[{ label:"Total", expression:"3 * 7" }]} } })
    if (request.operation === "planCalculation") return JSON.stringify({ decision:{ kind:"complete",
      calls:[{ expression:"3 * 7" }], breakdown:{kind:"explain", unitRates:[], steps:[{ label:"Total", expression:"3 * 7" }]} } })
    if (request.operation === "verifyCalculation") return JSON.stringify({ quantity:"total", issue:null, operandsMatch:true, stepsMatch:true, answerMatches:true })
    return JSON.stringify({ leadIn:"The total comes to" })
  }) })
  const clarification = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({
    decision:{ kind:"clarify", question:"How many?" }
  })) })
  assert.deepEqual(await Effect.runPromise(clarification.planCalculation!({ utterance:"total?", observations:[], round:0 })),
    { kind:"clarify", question:"How many?", calls:[], more:false })
  const initial = await Effect.runPromise(model.planCalculation!({ utterance:"calculate the total", observations:[], round:0 }))
  assert.equal(initial.steps?.[0]?.label, "Total")
  const dialogue = { question:"total?", response:"How many?", clarifications:[{ prompt:"How many?", answer:"three" }] }
  const followup = await Effect.runPromise(model.planCalculation!({ utterance:"three", parent:dialogue,
    observations:[], round:0 }))
  assert.equal(followup.steps?.[0]?.label, "Total")
  await Effect.runPromise(model.planCalculation!({ utterance:"three", parent:dialogue, observations:[], round:1,
    correction:{ kind:"invalidExpression", expressions:["3 widgets"] } }))
  const correctionInput = payloads.at(-1)!.input
  assert.equal(correctionInput.originalRequest, "total?")
  assert.deepEqual(correctionInput.correction, { kind:"invalidExpression", expressions:["3 widgets"] })
  const plan = resolveCalculationPlan({ kind:"calculate", more:false, calls:[{ expression:"3 * 7", currencies:[], final:true }], steps:followup.steps })
  assert.deepEqual(plan?.steps, [{ label:"Total", expression:"3 * 7" }])
  const packet = { utterance:"calculate the total", observations:[{ request:{ expression:"3 * 7", currencies:[], final:true }, result:{ value:"21" } }],
    steps:[{ label:"Total", request:{ expression:"3 * 7", currencies:[], final:false }, result:{ value:"21" } }] }
  const conclusion = await Effect.runPromise(model.answerCalculation!(packet))
  assert.deepEqual(conclusion, { answer:"The total comes to: 21" })
  await Effect.runPromise(model.verifyCalculation!({ packet, answer:"The total comes to 21.\\nTotal: 21" }))
  for (const field of ["operandsMatch", "stepsMatch", "answerMatches"]) {
    const rejecting = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({
      quantity:"total", issue:null, operandsMatch:true, stepsMatch:true, answerMatches:true, [field]:false
    })) })
    assert.equal(await Effect.runPromise(rejecting.verifyCalculation!({ packet, answer:"21" })), false)
  }
  const check = payloads.find(value => value.operation === "verifyCalculation")!
  await Effect.runPromise(model.verifyCalculation!({ packet:{ ...packet, parent:{ question:"total?", response:"How many?", clarifications:[] } }, answer:"21" }))
  const resumed = payloads.at(-1)!.input.packet as { steps?: unknown }
  assert.deepEqual(resumed.steps, packet.steps)
  assert.match(JSON.stringify(check.input), /Total/)
  assert.match(JSON.stringify(check.input), /21/)
  assert.equal(payloads.filter(value => value.operation === "planCalculation").length, 3)
  const periodPlan = resolveCalculationPlan({ kind:"calculate", more:false,
    calls:[{ expression:"5 kg * periods", currencies:[], final:true, period:{ count:4, unit:"week", estimated:false } }],
    steps:[{ label:"Four-week amount", expression:"5 kg * periods" }] })
  assert.equal(periodPlan?.steps?.[0]?.expression, "5 kg * (4)")
  assert.equal(resolveCalculationPlan({ kind:"calculate", more:false,
    calls:[{ expression:"10 EUR -> USD", currencies:["EUR", "USD"], final:true }],
    steps:[{ label:"Rate", expression:"1 EUR / 1 USD" }] }), undefined)
})
