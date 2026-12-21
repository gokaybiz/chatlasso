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
    assert.match(checked, /Per-unit conversion: 1 EUR ≈ 1.1 USD|Unit total: 12 \* 5 → 60/)
    assert.match(replies[0]!, fx ? /ECB · 2025-01-02/ : /Verified result is 60\./)
  }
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

test("a valid wire with six proposed steps retains the rates and fits one worker batch", async () => {
  const unitRates = ["1 EUR -> USD", "1 USD -> JPY", "1 EUR -> JPY"].map(expression => ({ label:"Rate", expression }))
  const steps = ["2 * 5", "4 * 5", "2 + 4"].map(expression => ({ label:"Subtotal", expression }))
  const model = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({
    kind:"calculate", calls:[{ expression:"2 * 5 EUR + 4 * 5 USD -> JPY", final:true }], more:false,
    question:null, breakdown:{ kind:"explain", unitRates, steps }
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
  assert.match(replies[0]!, /Product: 12 \* 5 → 60/)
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
          assert.deepEqual(new Set(schema.required), new Set(Object.keys(schema.properties)))
        }
        Object.values(schema).forEach(strict)
      }
      strict(request.schema)
    }
    payloads.push({ operation:request.operation, input:JSON.parse(request.input) as Record<string, unknown> })
    if (request.operation === "planCalculation" && request.input.includes("originalRequest")) return JSON.stringify({ quantities:"three", decision:{ kind:"calculate", more:false,
      calls:[{ expression:"3 * 7", currencyTarget:null, period:null, final:true }], breakdown:{kind:"explain", unitRates:[], steps:[{ label:"Total", expression:"3 * 7" }]} } })
    if (request.operation === "planCalculation") return JSON.stringify({ kind:"calculate", more:false,
      calls:[{ expression:"3 * 7", final:true }], breakdown:{kind:"explain", unitRates:[], steps:[{ label:"Total", expression:"3 * 7" }]} })
    if (request.operation === "verifyCalculation") return JSON.stringify({ operandsMatch:true, stepsMatch:true, answerMatches:true })
    return JSON.stringify({ answer:"21" })
  }) })
  const clarification = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({
    kind:"clarify", question:"How many?", calls:[], more:false,
    breakdown:{ kind:"explain", unitRates:[], steps:[{ label:"Quantity", expression:"How many?" }] }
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
  await Effect.runPromise(model.verifyCalculation!({ packet, answer:"Verified result is 21.\\nTotal: 3 * 7 → 21" }))
  for (const field of ["operandsMatch", "stepsMatch", "answerMatches"]) {
    const rejecting = makeModelProvider(unused, { generateCalculationText: () => Effect.succeed(JSON.stringify({
      operandsMatch:true, stepsMatch:true, answerMatches:true, [field]:false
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
