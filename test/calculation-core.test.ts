import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import type { CalculatorService } from "../src/core/ports/calculator.js"
import { makeNumbatCalculator } from "../src/adapters/calculator/numbat.js"
import { calculationAnswerMatches, calculationAnswerCoversFinals, calculationPlanUsesDependencies, expressionCurrencies, resolveCalculationPlan, validCalculationDependencies, validRateProvenance } from "../src/core/calculation.js"
import { makeModelProvider, type ModelRequest } from "../src/core/model.js"
import { resolveIntent } from "../src/core/interaction/intent.js"

import { finiteScalar } from "../src/core/ports/calculator-contract.js"

const now = Date.UTC(2025, 0, 1)
const user: ChatMessage = { chatId:"room", threadId:"thread", speaker:"Peer", historical:false, isDirect:false, fromSelf:false,
  mentionsSelf:true, id:"user", timestamp:now, text:"Gokai, calculate 15 percent of 80" }
const never = () => Effect.die("unexpected")
const provider: SummaryProvider = {
  summarize: never,
  planIntent: () => Effect.succeed({ kind:"calculate", window:null, text:null, activity:null, needle:null }),
  planCalculation: () => Effect.succeed({ kind:"calculate", calls:[{ expression:"80 * 15 / 100", currencies:[], final:true }], more:false }),
  answerCalculation: () => Effect.succeed({ answer:"15% of 80 is 12." }),
  verifyCalculation: () => Effect.succeed(true)
}
const calculator: CalculatorService = { calculate: () => Effect.succeed({ value: "12" }) }
const driver: ChatDriver = {
  run: emit => Effect.sync(() => emit(user)),
  history: () => Effect.succeed({ messages:[], complete:true }),
  reply: (_message, text) => Effect.sync(() => { replies.push(text) })
}
let replies: string[] = []

test("direct clarification is reconsidered once before tool work", async () => {
  for (const resolved of [true, false]) {
    replies = []
    const rounds: number[] = []
    const model: SummaryProvider = { ...provider, planCalculation: input => {
      rounds.push(input.round)
      if (resolved && input.round === 1) return provider.planCalculation!(input)
      return Effect.succeed({ kind: "clarify", calls: [], more: false })
    } }
    await Effect.runPromise(runBot(driver, model, { botName: "Gokai", defaultLanguage: "en",
      calculator: resolved ? calculator : { calculate: never } }))
    assert.deepEqual(rounds, [0, 1])
    assert.deepEqual(replies, [resolved ? "15% of 80 is 12." : "What would you like me to do?"])
  }
})

test("missing calculation input gets a specific owned clarification rather than a guessed result", async () => {
  replies = []
  let plans = 0
  const model: SummaryProvider = { ...provider, planCalculation: () => {
    plans++
    return Effect.succeed({ kind:"clarify", calls:[], more:false, question:"How many kilograms should I use?" })
  } }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", defaultLanguage:"en",
    calculator: { calculate: never } }))
  assert.equal(plans, 1)
  assert.deepEqual(replies, ["How many kilograms should I use?"])
})

test("the built-in planner can ask for one missing quantity and accept a reply with that quantity", async () => {
  replies = []
  const question = "How many tickets do you need?"
  const original = { ...user, text: "Gokai, what will the tickets cost at 7 EUR each?" }
  const followup = { ...original, id: "more", text: "Three.", mentionsSelf: false, replyToId: "prompt" }
  let sent!: () => void
  const delivered = new Promise<void>(resolve => { sent = resolve })
  const inputs: unknown[] = []
  const generated = makeModelProvider(never, { generateCalculationText: r => Effect.sync(() => {
    inputs.push(JSON.parse(r.input))
    return JSON.stringify(inputs.length === 1
      ? { decision:{ kind:"clarify", question } }
      : { quantities:"Three tickets", decision:{ kind:"calculate", breakdown:{ kind:"direct" }, calls:[{ expression:"3 * 7 EUR", currencyTarget:"EUR", period:null, final:true }], more:false } })
  }) })
  const conversation: ChatDriver = { ...driver, providesReplyIds:true,
    run: emit => Effect.gen(function*() {
      emit(original)
      yield* Effect.promise(() => delivered)
      emit(followup)
    }),
    reply: (_, text, onId) => Effect.sync(() => {
      replies.push(text)
      if (replies.length === 1) { onId?.("prompt"); setImmediate(sent) }
    })
  }
  await Effect.runPromise(runBot(conversation, { ...provider, planCalculation: generated.planCalculation,
    answerCalculation: () => Effect.succeed({ answer:"21 EUR" }) }, { botName:"Gokai", calculator:{
    calculate: () => Effect.succeed({ value:"21 EUR", rateDate:"2025-01-02" })
  } }))
  assert.equal(inputs.length, 2)
  assert.deepEqual(inputs[1], { originalRequest:original.text, earlierExchanges:[], clarificationAsked:question, userAnswer:"Three." })
  assert.deepEqual(replies, [question, "21 EUR\nECB · 2025-01-02"])
})

test("confirmed calculation collects distinct inputs even after chat classification", async () => {
  const messages = ["Gokai, calculate the mass of my order.", "Two boxes for each of four teams.", "3 kg"]
  const prompts = ["How many boxes?", "What does one box weigh?"]
  const sent: string[] = []
  let resume!: () => void
  const channel: ChatDriver = { ...driver, providesReplyIds:true,
    run: emit => Effect.gen(function*() {
      for (const [i, text] of messages.entries()) {
        const ready = new Promise<void>(resolve => { resume = resolve })
        emit({ ...user, id:String(i), text, mentionsSelf:i === 0, ...(i && { replyToId:"out" + i }) })
        yield* Effect.promise(() => ready)
      }
    }),
    reply: (_, text, onId) => Effect.sync(() => {
      sent.push(text)
      onId?.("out" + sent.length)
      setImmediate(resume)
    })
  }
  let plans = 0
  const parent = { question:messages[0], response:prompts[1], clarifications:[{ prompt:prompts[0], answer:messages[1] }] }
  await Effect.runPromise(runBot(channel, { ...provider,
    planIntent: () => Effect.succeed({ kind:plans ? "chat" : "calculate", window:null, text:null, activity:null, needle:null }),
    answerGeneral: never,
    planCalculation: input => {
      if (plans < 2) return Effect.succeed({ kind:"clarify", question:prompts[plans++]!, more:false, calls:[] })
      assert.deepEqual(input.parent, parent)
      plans++
      return Effect.succeed({ kind:"calculate", more:false, calls:[{ expression:"2 * 4 * 3 kg", currencies:[], final:true }] })
    },
    answerCalculation: input => { assert.deepEqual(input.parent, parent); return Effect.succeed({ answer:"24 kg" }) },
    verifyCalculation: input => { assert.deepEqual(input.packet.parent, parent); return Effect.succeed(true) }
  }, { botName:"Gokai", calculator:{ calculate: () => Effect.succeed({ value:"24 kg" }) } }))
  assert.equal(plans, 3)
  assert.deepEqual(sent, [...prompts, "24 kg"])
})

test("intermediate clarification retries with verified observations and publishes only the checked final", async () => {
  replies = []
  const rounds: number[] = []
  const inputs: import("../src/core/calculation.js").CalculationInput[] = []
  const requests: string[] = []
  let answers = 0
  let verifications = 0
  const model: SummaryProvider = { ...provider,
    planCalculation: input => {
      rounds.push(input.round)
      inputs.push(input)
      if (input.round === 0) return Effect.succeed({ kind:"calculate", calls:[{ expression:"20 USD -> CAD", currencies:["USD", "CAD"], final:false }], more:true })
      if (input.round === 1) return Effect.succeed({ kind:"clarify", calls:[], more:false })
      return Effect.succeed({ kind:"calculate", calls:[{ expression:"31.75 * 2", currencies:[], final:true }], more:false })
    },
    answerCalculation: () => { answers++; return Effect.succeed({ answer:"63.5 CAD" }) },
    verifyCalculation: () => { verifications++; return Effect.succeed(true) }
  }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator:{ calculate: request => {
    requests.push(request.expression)
    return Effect.succeed({ value:request.expression.includes("->") ? "31.75 CAD" : "63.5", ...(request.expression.includes("->") && { rateDate:"2025-01-01" }) })
  } } }))
  assert.deepEqual(rounds, [0, 1, 2])
  assert.equal(inputs[2]!.correction, "missingInputs")
  assert.equal(inputs[2]!.observations[0]!.result.value, "31.75 CAD")
  assert.deepEqual(requests, ["20 USD -> CAD", "31.75 * 2"])
  assert.equal(answers, 1)
  assert.equal(verifications, 1)
  assert.deepEqual(replies, ["63.5 CAD\nECB · 2025-01-01"])
})

test("initial and intermediate clarifications stay localized when the three-round budget is exhausted", async () => {
  replies = []
  const rounds: number[] = []
  let calls = 0
  const model: SummaryProvider = { ...provider, planCalculation: input => {
    rounds.push(input.round)
    if (input.round === 0) return Effect.succeed({ kind:"clarify", calls:[], more:false })
    if (input.round === 1) return Effect.succeed({ kind:"calculate", calls:[{ expression:"20 USD -> CAD", currencies:["USD", "CAD"], final:false }], more:true })
    return Effect.succeed({ kind:"clarify", calls:[], more:false })
  } }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator:{ calculate: () => {
    calls++
    return Effect.succeed({ value:"31.75 CAD", rateDate:"2025-01-01" })
  } } }))
  assert.deepEqual(rounds, [0, 1, 2])
  assert.equal(calls, 1)
  assert.deepEqual(replies, ["What would you like me to do?"])
})

test("calculation instructions stay generic across requests and verified conversions", async () => {
  const requests: ModelRequest<"planCalculation" | "answerCalculation" | "verifyCalculation">[] = []
  const provider = makeModelProvider(() => Effect.die("unused"), { generateCalculationText: request => Effect.sync(() => {
    requests.push(request)
    if (request.operation === "planCalculation") return request.input.includes("observations") && request.input.includes("requiredOperands")
      ? JSON.stringify({ kind:"calculate", calls:[], more:false })
      : JSON.stringify({ decision:{ kind:"complete", calls:[{ expression:"floor(available / unitPrice / 30)" }] } })
    return request.operation === "answerCalculation" ? '{"answer":"Use the stated 30-day planning assumption."}' : '{"supported":true}'
  }) })
  const proposal = await Effect.runPromise(provider.planCalculation!({ utterance:"Allocate a budget across recurring purchases.", observations:[], round:0 }))
  assert.equal(proposal.kind, "calculate")
  const packet = { utterance:"Allocate a budget across recurring purchases.", observations:[{ request:{ expression:"floor(available / unitPrice / 30)", currencies:[], final:true }, result:{ value:"2 units" } }] }
  await Effect.runPromise(provider.answerCalculation!(packet))
  await Effect.runPromise(provider.verifyCalculation!({ packet, answer:"Use the stated 30-day planning assumption." }))
  const plan = requests[0]!.instructions
  assert.doesNotMatch(requests.map(r => r.instructions).join(" "), /budget|installment|monthly|savings|floor\(|ceil\(|30-day/i)
  assert.match(plan, /unit ratios/)
  assert.match(requests[1]!.instructions, /Disclose assumptions/)
  assert.match(requests[2]!.instructions, /incompatible dimensions/)
  await Effect.runPromise(provider.planCalculation!({ utterance:"Compare two amounts.", round:1, observations:[
    { request:{ expression:"20 USD -> CAD", currencies:["USD","CAD"], final:false }, result:{ value:"31.75 CAD", rateDate:"2025-01-01" } }
  ] }))
  assert.doesNotMatch(requests[3]!.instructions, /31\.75|budget|installment|monthly|savings|floor\(|ceil\(/i)
  assert.match(JSON.stringify(requests[3]!.schema), /rounding/)
  assert.match(requests[3]!.input, /31\.75 CAD/)
})

test("resumed period bindings execute their exact count and reject missing or mismatched references", async () => {
  const parent = { question:"How much for recurring items?", response:"How many per period?", clarifications:[{ prompt:"How many per period?", answer:"Two" }] }
  for (const [count, estimated] of [[4, true], [11, false]] as const) {
    const model = makeModelProvider(never, { generateCalculationText: request => Effect.succeed(request.operation === "planCalculation"
      ? JSON.stringify({ quantities:"Two items per period", decision:{ kind:"calculate", breakdown:{ kind:"direct" }, more:false,
        calls:[{ expression:"2", currencyTarget:null, final:true, period:{ count, unit:"week", estimated } }] } })
      : JSON.stringify({ leadIn:"Total quantity" })) })
    const proposal = await Effect.runPromise(model.planCalculation!({ utterance:"Two", parent, observations:[], round:0 }))
    const planned = resolveCalculationPlan(proposal)!
    assert.equal(planned.calls[0]?.expression, `(2) * (${count})`)
    assert.deepEqual(planned.calls[0]?.period, { count, unit:"week", estimated })
    const packet = { utterance:"Two", parent, observations:[{ request:{ expression:planned.calls[0]!.expression,
      currencies:[], final:true, period:planned.calls[0]!.period }, result:{ value:String(count * 2) + " units" } }] }
    const answer = await Effect.runPromise(model.answerCalculation!(packet))
    assert.equal(answer.answer, `Total quantity: ${count * 2} units`)
  }
  const rate = makeModelProvider(never, { generateCalculationText: () => Effect.succeed(JSON.stringify({
    quantities:"Energy per shift", decision:{ kind:"calculate", breakdown:{ kind:"direct" }, more:false,
      calls:[{ expression:"3 W * 2 h -> kWh", currencyTarget:null, final:true, period:{ count:7, unit:"day", estimated:false } }] }
  })) })
  const ratePlan = await Effect.runPromise(rate.planCalculation!({ utterance:"Two hours", parent, observations:[], round:0 }))
  assert.equal(resolveCalculationPlan(ratePlan)?.calls[0]?.expression, "(3 W * 2 h) * (7) -> kWh")
  const validBinding = { kind:"calculate", more:false, calls:[{ expression:"2 * periods", currencies:[], final:true,
    period:{ count:5, unit:"day", estimated:true } }] }
  assert.equal(resolveCalculationPlan(validBinding)?.calls[0]?.expression, "2 * (5)")
  assert.equal(resolveCalculationPlan({ ...validBinding, calls:[{ ...validBinding.calls[0]!, expression:"2 * 3" }] }), undefined)
  assert.equal(resolveCalculationPlan({ ...validBinding, calls:[{ ...validBinding.calls[0]!, expression:"5 kg * periods" }] })?.calls[0]?.expression, "5 kg * (5)")
  for (const expression of ["2 * periods * periods", "2 * 5 * periods", "2 * periods * (5.0)", "2 / periods * 3"]) {
    assert.equal(resolveCalculationPlan({ ...validBinding, calls:[{ ...validBinding.calls[0]!, expression }] }), undefined)
  }
  assert.equal(resolveCalculationPlan({ kind:"calculate", more:false, calls:[{ expression:"2 * periods", currencies:[], final:true }] }), undefined)
  const calculator = makeNumbatCalculator({ fetch:async () => { throw new Error("unexpected lookup") } })
  assert.equal((await Effect.runPromise(calculator.calculate({ expression:"2 * (5)", currencies:[] }))).value, "10")
  const evidence = [{ request:{ expression:"2 * (5)", currencies:[], final:true, period:{ count:5, unit:"day" as const, estimated:true } },
    result:{ value:"10 units" } }]
  assert.equal(calculationAnswerCoversFinals("10 units", evidence), true)
  assert.equal(calculationAnswerCoversFinals("10 units over 4 days", evidence), false)
})

test("host executes and publishes the bound period, while verification sees only answer prose", async () => {
  replies = []
  let requested = ""
  const model: SummaryProvider = { ...provider,
    planCalculation: () => Effect.succeed({ kind:"calculate", more:false, calls:[{ expression:"2 * periods", currencies:[], final:true,
      period:{ count:5, unit:"day", estimated:true } }] }),
    answerCalculation: input => {
      assert.deepEqual(input.observations[0]?.request.period, { count:5, unit:"day", estimated:true })
      return Effect.succeed({ answer:"10 units" })
    },
    verifyCalculation: input => {
      assert.equal(input.answer, "10 units\n⏱ ≈ 5 days")
      assert.deepEqual(input.packet.observations[0]?.request.period, { count:5, unit:"day", estimated:true })
      return Effect.succeed(true)
    }
  }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator:{ calculate: request => {
    requested = request.expression
    return Effect.succeed({ value:"10 units" })
  } } }))
  assert.equal(requested, "2 * (5)")
  assert.deepEqual(replies, ["10 units\n⏱ ≈ 5 days"] )
})

test("dependent products apply typed rounding after scaling and keep unit ratios symbolic", async () => {
  const calls = [
    { rounding:"floor", numerator:[600], denominator:[2], rateBasis:{ givenPer:"month", requestedPer:"day" }, final:true },
    { rounding:"ceil", numerator:[600], denominator:[7], rateBasis:null, final:true }
  ]
  const model = makeModelProvider(never, { generateCalculationText: () =>
    Effect.succeed(JSON.stringify({ kind:"calculate", calls, more:false })) })
  const plan = await Effect.runPromise(model.planCalculation!({
    utterance:"Compare rates.", round:1, observations:[
      { request:{ expression:"6 * 100", currencies:[], final:false }, result:{ value:"600" } }
    ]
  }))
  const calculator = makeNumbatCalculator({ fetch:async () => { throw new Error("unexpected lookup") } })
  const results = []
  for (const { expression, currencies } of plan.calls) {
    results.push((await Effect.runPromise(calculator.calculate({ expression, currencies }))).value)
  }
  assert.deepEqual(results, ["9", "86"])
})

test("calculate intent is strict and does not infer a quantitative operation from arbitrary text", () => {
  assert.deepEqual(resolveIntent({ kind:"calculate", window:null, text:null, activity:null, needle:null }, "compute this", 20, now), { kind:"calculate" })
  assert.equal(resolveIntent({ kind:"calculate", window:"yesterday", text:null, activity:null, needle:null }, "compute this", 20, now), undefined)
  assert.deepEqual(resolveCalculationPlan({ kind:"calculate", calls:[{ expression:"80 * 15 / 100", currencies:[], final:true }], more:false }),
    { kind:"calculate", calls:[{ expression:"80 * 15 / 100", currencies:[], final:true }], more:false })
  assert.deepEqual(resolveCalculationPlan({ kind:"calculate", calls:[{ expression:"(15 GBP + 18 EUR) -> CAD", currencies:["GBP","EUR","CAD"], final:true }], more:false }),
    { kind:"calculate", calls:[{ expression:"(15 GBP + 18 EUR) -> CAD", currencies:["GBP","EUR","CAD"], final:true }], more:false })
  assert.deepEqual(resolveCalculationPlan({ kind:"calculate", calls:[{ expression:"42000 SEK -> EUR", currencies:["EUR","SEK"], final:true }], more:false })?.kind, "calculate")
  assert.deepEqual(resolveCalculationPlan({ kind:"calculate", calls:[{ expression:"90 CAD / 30 CAD", currencies:["CAD"], final:true }], more:false })?.kind, "calculate")
  assert.equal(resolveCalculationPlan({ kind:"calculate", calls:[{ expression:"90 CAD / 30 USD", currencies:["CAD","USD"], final:true }], more:false }), undefined)
  assert.equal(resolveCalculationPlan({ kind:"calculate", calls:[{ expression:"90 CAD", currencies:["CAD"], final:true }], more:false }), undefined)
  assert.equal(resolveCalculationPlan({ kind:"calculate", calls:[{ expression:"80 * 15 / 100", currencies:["USD","EUR"], final:true }], more:false }), undefined)
  assert.deepEqual(resolveCalculationPlan({ kind:"finish", calls:[], more:false }), { kind:"finish", calls:[], more:false })
  assert.equal(resolveCalculationPlan({ kind:"calculate", calls:[{ expression:"2+2", currencies:[], final:true }, { expression:"2+2", currencies:[], final:true }], more:false }), undefined)
  assert.equal(resolveCalculationPlan({ kind:"calculate", calls:Array.from({ length:7 }, (_, index) => ({ expression:`${index}+1`, currencies:[], final:true })), more:false }), undefined)
  assert.equal(resolveCalculationPlan({ kind:"calculate", calls:[], more:false }), undefined)
})

test("source explanations get only configured public capabilities and do not fetch rates", async () => {
  const builtIn = makeNumbatCalculator({ fetch:async () => { throw new Error("unexpected lookup") } })
  for (const mode of ["enabled", "disabled", "custom", "no-hooks"]) {
    replies = []
    let packet: { publicCapabilities?: string[] } = {}
    let calls = 0
    const model = makeModelProvider(never, {
      generateIntentText: () => Effect.succeed(JSON.stringify({ kind:"chat", window:null, text:null, activity:null, needle:null })),
      generateGeneralText: r => Effect.sync(() => {
        packet = JSON.parse(r.input)
        return JSON.stringify({ status:"answered", answer:"A source explanation." })
      }),
      ...(mode === "no-hooks" ? {} : { generateCalculationText: r => r.operation === "planCalculation"
        ? Effect.succeed(JSON.stringify({ decision:{ kind:"nonQuantitative" } })) : never() })
    })
    const service = { ...(mode === "custom" ? {} : builtIn), calculate: () => { calls++; return never() } }
    await Effect.runPromise(runBot({ ...driver, run: emit => Effect.sync(() => emit({
      ...user, text:"Gokai, where do your foreign exchange figures come from?"
    })) }, model, { botName:"Gokai", ...(mode === "disabled" ? {} : { calculator: service }) }))
    assert.deepEqual(replies, ["A source explanation."])
    assert.equal(calls, 0)
    if (mode === "enabled") {
      assert.match(String(packet.publicCapabilities), /Numbat/)
      assert.match(String(packet.publicCapabilities), /European Central Bank.*not live/)
    } else assert.equal(packet.publicCapabilities, undefined)
  }
})

test("real compound conversions retain canonical units through the bot packet", async () => {
  replies = []
  const expressions = ["1 m^2 * s -> cm^2 * s", "1 m/(s*kg) -> m/(s*kg)", "2 kilowatthour + 3 megawatthour -> watthour"]
  const answer = "10000 cm²·s, 1 m/(s·kg) and 3002000 Wh."
  await Effect.runPromise(runBot(driver, {
    ...provider,
    planCalculation: () => Effect.succeed({ kind:"calculate", more:false,
      calls: expressions.map(expression => ({ expression, final:true, currencies:[] })) }),
    answerCalculation: input => {
      assert.deepEqual(input.observations.map(o => o.result.convertedTo), ["cm^2 * s", "m/(s*kg)", "watthour"])
      assert.equal(calculationAnswerCoversFinals(answer.replace("cm²·s", "cm²"), input.observations), false)
      assert.equal(calculationAnswerCoversFinals(answer.replace("Wh", "W"), input.observations), false)
      return Effect.succeed({ answer })
    }
  }, { botName:"Gokai", calculator:makeNumbatCalculator({ fetch:async () => { throw new Error("unexpected FX") } }) }))
  assert.deepEqual(replies, [answer])
})

test("fresh chat can recover a missed conversion exactly once through the verified calculator", async () => {
  const request = { ...user, text: "Gokai what is a Danish krone worth in Canadian dollars today?" }
  const xml = `<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube><Cube time="2026-01-02"><Cube currency="DKK" rate="7.5"/><Cube currency="CAD" rate="1.5"/></Cube></Cube></gesmes:Envelope>`
  for (const status of ["unknown", "calculate"] as const) {
    replies = []
    const steps: string[] = []
    const fx = makeNumbatCalculator({ now: () => Date.parse("2026-01-02T12:00:00Z"),
      fetch: async () => { steps.push("rates"); return new Response(xml) } })
    const model = makeModelProvider(never, {
      generateIntentText: () => Effect.succeed(JSON.stringify({ kind: "chat", window: null, text: null, activity: null, needle: null })),
      generateGeneralText: () => Effect.succeed(JSON.stringify({ status, answer: "" })),
      generateCalculationText: r => Effect.sync(() => {
        steps.push(r.operation)
        if (r.operation === "planCalculation") {
          assert.deepEqual(JSON.parse(r.input), { utterance: "what is a Danish krone worth in Canadian dollars today?", functionGuidance: [
            { function:"circle_area", arguments:["radius"] },
            { function:"circle_circumference", arguments:["radius"] },
            { function:"sphere_area", arguments:["radius"] },
            { function:"sphere_volume", arguments:["radius"] },
            { function:"percentage_change", arguments:["reference", "compared"] }
          ], observations: [], round: 0 })
          return JSON.stringify({ decision:{ kind:"complete", calls:[{ expression:"1 DKK -> CAD" }] } })
        }
        if (r.operation === "answerCalculation") return JSON.stringify({ answer: JSON.parse(r.input).observations[0].result.value })
        return JSON.stringify({ supported: true })
      })
    })
    await Effect.runPromise(runBot({ ...driver, run: emit => Effect.sync(() => emit(request)) }, model, { botName: "Gokai", calculator: fx }))
    assert.deepEqual(steps, ["planCalculation", "rates", "answerCalculation", "verifyCalculation"])
    assert.deepEqual(replies, ["0.2 CAD\nECB · 2026-01-02"])
  }
})

test("typed calculation recovery and composite FX work use verified intermediate results", async () => {
  replies = []
  const request = { ...user, speakerKey:"fixture-peer", text:"Gokai, how many periods until a 100 CAD goal with a recurring 100 USD contribution?" }
  const operations: string[] = []
  const model = makeModelProvider(never, {
    generateIntentText: () => Effect.succeed(JSON.stringify({ kind:"chat", window:null, text:null, activity:null, needle:null })),
    generateGeneralText: () => Effect.succeed(JSON.stringify({ status:"calculate", answer:"" })),
    generateCalculationText: r => Effect.sync(() => {
      operations.push(r.operation)
      if (r.operation !== "planCalculation") return JSON.stringify(r.operation === "answerCalculation"
        ? { answer:"1 period." } : { supported:true })
      const input = JSON.parse(r.input)
      if (input.round === 0) return JSON.stringify({ decision:{ kind:"derive", calls:[{ expression:"100 USD -> CAD" }] } })
      assert.equal(input.observations[0].result.value, "140 CAD")
      return JSON.stringify({ kind:"calculate", calls:[{ expression:"ceil(100 / 140)", final:true }], more:false })
    })
  })
  const fx: CalculatorService = { calculate: input => Effect.succeed(input.expression.includes("USD")
    ? { value:"140 CAD", rateDate:"2026-01-02" } : { value:"1" }) }
  await Effect.runPromise(runBot({ ...driver, editReply: never, run: emit => Effect.sync(() => {
    emit({ ...request, revision: { sequence: 1, editedAt: request.timestamp + 1 } })
  }) }, model, { botName:"Gokai", calculator:fx }))
  assert.deepEqual(operations, ["planCalculation","planCalculation","answerCalculation","verifyCalculation"])
  assert.deepEqual(replies, ["1 period.\nECB · 2026-01-02"])
})

test("direct calculation pulses only the admitted current request and stops after completion", { timeout: 5000 }, async () => {
  replies = []
  const targets: ChatMessage[] = []
  const slow: SummaryProvider = { ...provider,
    planCalculation: () => Effect.promise(async () => {
      await new Promise(resolve => setTimeout(resolve, 1250))
      return { kind:"calculate", calls:[{ expression:"80 * 15 / 100", currencies:[], final:true }], more:false }
    })
  }
  await Effect.runPromise(runBot({ ...driver, typing: request => Effect.sync(() => { targets.push(request) }) }, slow, { botName:"Gokai", calculator }))
  assert.ok(targets.length >= 1)
  assert.ok(targets.every(request => request.chatId === user.chatId && request.id === user.id))
  const count = targets.length
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(targets.length, count)

  targets.length = 0
  const silent: SummaryProvider = { ...provider,
    planIntent: () => Effect.succeed({ kind:"privateIdentity", window:null, text:null, activity:null, needle:null })
  }
  await Effect.runPromise(runBot({ ...driver, typing: request => Effect.sync(() => { targets.push(request) }) }, silent, { botName:"Gokai", calculator }))
  assert.deepEqual(targets, [])
})

test("admitted task pulses typing best-effort and indicator failure cannot block delivery", { timeout: 5000 }, async () => {
  replies = []
  let pulses = 0
  const model: SummaryProvider = { ...provider,
    planIntent: () => Effect.succeed({ kind:"chat", window:null, text:null, activity:null, needle:null }),
    answerGeneral: () => Effect.promise(async () => {
      await new Promise(resolve => setTimeout(resolve, 1250))
      return { status:"answered", answer:"Still working." }
    })
  }
  await Effect.runPromise(runBot({ ...driver, typing: () => { pulses++; return Effect.fail(new Error("offline")) }, run: emit => Effect.sync(() => emit({
    ...user, id:"slow", text:"@Gokai answer slowly"
  })) }, model, { botName:"Gokai", calculator }))
  assert.ok(pulses >= 1)
  assert.deepEqual(replies, ["Still working."])
})

test("ordinary numeric and digitless chat does not call the calculator planner", async () => {
  replies = []
  const drafts = ["Take bus 42; the route is safer despite being longer.", "Hello there.", "The trip costs twenty dollars."]
  let generalCalls = 0, calculationPlans = 0
  const model: SummaryProvider = { ...provider,
    planIntent: () => Effect.succeed({ kind:"chat", window:null, text:null, activity:null, needle:null }),
    answerGeneral: question => { generalCalls++; return Effect.succeed({ status:"answered", answer: drafts[question.includes("twenty") ? 2 : question.includes("hello") ? 1 : 0]! }) },
    planCalculation: () => { calculationPlans++; return Effect.succeed({ kind:"nonQuantitative", calls:[], more:false }) }
  }
  await Effect.runPromise(runBot({ ...driver, run: emit => Effect.sync(() => {
    emit({ ...user, id:"number", text:"@Gokai what about route 42" })
    emit({ ...user, id:"greeting", text:"@Gokai say hello" })
    emit({ ...user, id:"spelled", text:"@Gokai say something about twenty dollars" })
  }) }, model, { botName:"Gokai", calculator }))
  assert.equal(generalCalls, 3)
  assert.equal(calculationPlans, 0)
  assert.deepEqual(replies, drafts)
})

test("host project and refusal replies remain unchanged without calculator planning", async () => {
  for (const status of ["project", "refused"] as const) {
    replies = []
    let plans = 0
    const model: SummaryProvider = { ...provider,
      planIntent: () => Effect.succeed({ kind:"chat", window:null, text:null, activity:null, needle:null }),
      answerGeneral: () => Effect.succeed({ status, answer:"" }),
      planCalculation: () => { plans++; return Effect.succeed({ kind:"nonQuantitative", calls:[], more:false }) }
    }
    await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator }))
    assert.equal(plans, 0)
  }
})

test("ordinary answers survive calculator-planner failure without invoking it", async () => {
  replies = []
  let plans = 0
  const model: SummaryProvider = { ...provider,
    planIntent: () => Effect.succeed({ kind:"chat", window:null, text:null, activity:null, needle:null }),
    answerGeneral: () => Effect.succeed({ status:"answered", answer:"The rate is 1.4." }),
    planCalculation: () => { plans++; return Effect.fail(new Error("planner offline")) }
  }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator }))
  assert.equal(plans, 0)
  assert.deepEqual(replies, ["The rate is 1.4."])
})

test("unknown non-math stays unknown; refusals and malformed outputs never escalate", async () => {
  for (const status of ["unknown", "refused", "calculate"] as const) {
    replies = []
    let plans = 0
    const model: SummaryProvider = { ...provider,
      planIntent: () => Effect.succeed({ kind: "chat", text: null, window: null }),
      answerGeneral: () => Effect.succeed({ status, answer: status === "calculate" ? "unexpected" : "" }),
      planCalculation: () => { plans++; return Effect.succeed({ kind: "unavailable", calls: [], more: false }) }
    }
    await Effect.runPromise(runBot({ ...driver, run: emit => Effect.sync(() => emit({ ...user, text: "Gokai who is leading the election today?" })) },
      model, { botName: "Gokai", calculator: { calculate: never } }))
    assert.equal(plans, status === "unknown" ? 1 : 0)
    assert.equal(replies.length, 1)
    assert.match(replies[0]!, status === "refused" ? /outside actions/ : /don't know for sure/)
  }
})

test("removing addressing cancels a recovered calculation before delivery", { timeout: 5000 }, async t => {
  const source = { ...user, speakerKey: "fixture-peer", mentionsSelf: false }
  let started!: () => void, interrupted = false
  const pending = new Promise<void>(resolve => { started = resolve })
  replies = []
  await Effect.runPromise(runBot({ ...driver, editReply: never,
    run: emit => Effect.promise(async () => {
      emit(source)
      await pending
      emit({ ...source, text: "never mind", revision: { sequence: 1, editedAt: now + 1 } })
    })
  }, { ...provider,
    planIntent: () => Effect.succeed({ kind: "chat", text: null, window: null }),
    answerGeneral: () => Effect.succeed({ status: "unknown", answer: "" })
  }, { botName: "Gokai", calculator: {
    calculate: () => Effect.andThen(Effect.sync(started), Effect.never).pipe(
      Effect.onInterrupt(() => Effect.sync(() => { interrupted = true })))
  } }), { signal: t.signal })
  assert.equal(interrupted, true)
  assert.deepEqual(replies, [])
})

test("active bot executes a planned calculation and publishes only a checked answer", async () => {
  replies = []
  await Effect.runPromise(runBot(driver, provider, { botName:"Gokai", calculator }))
  assert.deepEqual(replies, ["15% of 80 is 12."])
})

test("currency conversion uses only adapter-provided ECB rates and attributes their date", async () => {
  replies = []
  const request = { ...user, text:"Gokai convert 42000 SEK to EUR" }
  const conversion: SummaryProvider = { ...provider,
    planCalculation: () => Effect.succeed({ kind:"calculate", calls:[{ expression:"42000 SEK -> EUR", currencies:["SEK","EUR"], final:true }], more:false }),
    answerCalculation: input => Effect.succeed({ answer:`The conversion is ${input.observations[0]!.result.value}.` })
  }
  const fx: CalculatorService = { calculate: input => {
    assert.equal(input.expression, "42000 SEK -> EUR")
    return Effect.succeed({ value:"3,818.18 EUR", rateDate:"2025-01-02" })
  } }
  await Effect.runPromise(runBot({ ...driver, run: emit => Effect.sync(() => emit(request)) }, conversion, { botName:"Gokai", calculator:fx }))
  assert.match(replies[0]!, /ECB · 2025-01-02/)
  assert.match(replies[0]!, /3,818\.18 EUR/)
  for (const result of [{ value: "12 EUR" }, { value: "12 EUR", rateDate: "2025-02-30" }]) {
    replies = []
    await Effect.runPromise(runBot(driver, { ...conversion, answerCalculation: never }, {
      botName: "Gokai", calculator: { calculate: () => Effect.succeed(result) }
    }))
    assert.equal(replies.length, 1)
    assert.doesNotMatch(replies[0]!, /ECB|12 EUR/)
  }
})

test("bounded multi-source FX calls return every requested target with shared provenance", async () => {
  replies = []
  const expressions = ["(15 GBP + 18 EUR) -> CAD", "(15 GBP + 18 EUR) -> JPY"]
  const planProvider: SummaryProvider = { ...provider,
    planCalculation: makeModelProvider(never, {
      generateCalculationText: () => Effect.succeed(JSON.stringify({ decision:{ kind:"complete",
        calls: expressions.map(expression => ({ expression })) } }))
    }).planCalculation!,
    answerCalculation: input => {
      assert.deepEqual(input.observations.map(item => item.result.value), ["55.125 CAD", "5880 JPY"])
      assert.equal(calculationAnswerCoversFinals("5880 CAD and 55.125 JPY", input.observations), false)
      return Effect.succeed({ answer:"The totals are 55.125 CAD and 5880 JPY." })
    },
    verifyCalculation: input => Effect.succeed(input.packet.observations.length === 2)
  }
  const xml = `<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube><Cube time="2026-01-02"><Cube currency="GBP" rate="0.8"/><Cube currency="CAD" rate="1.5"/><Cube currency="JPY" rate="160"/></Cube></Cube></gesmes:Envelope>`
  let requests = 0
  const realCalculator = makeNumbatCalculator({ fetch: (async () => { requests++; return new Response(xml) }) as typeof fetch,
    now: () => Date.parse("2026-01-02T12:00:00Z") })
  const request = { ...user, text:"Gokai, calculate (15 GBP + 18 EUR), once in CAD and once in JPY." }
  await Effect.runPromise(runBot({ ...driver, run: emit => Effect.sync(() => emit(request)) }, planProvider,
    { botName:"Gokai", calculator:realCalculator }))
  assert.equal(requests, 1)
  assert.equal(replies.length, 1)
  assert.match(replies[0]!, /55\.125 CAD/)
  assert.match(replies[0]!, /5880 JPY/)
  assert.match(replies[0]!, /ECB · 2026-01-02/)
})

test("result-informed continuation handles dependent, percentage, and scientific non-FX calculations", async () => {
  replies = []
  const rounds: Array<{ round: number; observations: readonly unknown[] }> = []
  const progressive: SummaryProvider = { ...provider,
    planCalculation: input => {
      rounds.push({ round:input.round, observations:input.observations })
      if (input.round === 0) return Effect.succeed({ kind:"calculate", calls:[{
        expression:"sqrt((3 m)^2 + (4 m)^2)", currencies:[], final:false
      }], more:true })
      assert.equal(input.round, 1)
      assert.equal(input.observations[0]?.result.value, "5 m")
      return Effect.succeed({ kind:"calculate", calls:[
        { expression:"5 m * 2 -> m", currencies:[], final:true },
        { expression:"200 * 15 / 100", currencies:[], final:true },
        { expression:"sqrt(9) + 1", currencies:[], final:true }
      ], more:false })
    },
    answerCalculation: input => {
      assert.deepEqual(input.observations.map(item => item.result.value), ["5 m", "10 m", "30", "4"])
      return Effect.succeed({ answer:"The doubled hypotenuse is 10 m; 15% of 200 is 30; sqrt(9)+1 is 4." })
    },
    verifyCalculation: () => Effect.succeed(true)
  }
  const request = { ...user, text:"Gokai, find the hypotenuse of 3 m and 4 m, double it, then calculate 15% of 200 and sqrt(9)+1." }
  const arithmetic: CalculatorService = { calculate: input => Effect.sync(() => {
    if (input.expression.startsWith("sqrt((3")) return { value:"5 m" }
    if (input.expression.startsWith("5 m")) return { value:"10 m" }
    if (input.expression.startsWith("200")) return { value:"30" }
    return { value:"4" }
  }) }
  await Effect.runPromise(runBot({ ...driver, run: emit => Effect.sync(() => emit(request)) }, progressive,
    { botName:"Gokai", calculator:arithmetic }))
  assert.deepEqual(rounds.map(item => item.round), [0, 1])
  assert.deepEqual(rounds[1]!.observations.length, 1)
  assert.match(replies[0]!, /10 m.*30.*4/)
})

test("six-call and three-round budgets never yield a partial answer", async () => {
  replies = []
  let planningRounds = 0, executions = 0, writes = 0
  const overBudget: SummaryProvider = { ...provider,
    planCalculation: () => {
      planningRounds++
      return Effect.succeed({ kind:"calculate", calls:Array.from({ length:6 }, (_, index) => ({
        expression:`${index + 1} + ${index + 1}`, currencies:[], final:index === 0
      })), more:true })
    },
    answerCalculation: () => { writes++; return Effect.succeed({ answer:"2" }) }
  }
  const instant: CalculatorService = { calculate: request => Effect.sync(() => { executions++; return { value:String(Number(request.expression[0]) * 2) } }) }
  await Effect.runPromise(runBot(driver, overBudget, { botName:"Gokai", calculator:instant }))
  assert.equal(planningRounds, 1)
  assert.equal(executions, 6)
  assert.equal(writes, 0)
  assert.equal(replies.length, 1)
  assert.doesNotMatch(replies[0]!, /2/)

  replies = []
  planningRounds = 0; executions = 0; writes = 0
  const endless: SummaryProvider = { ...provider,
    planCalculation: input => {
      planningRounds++
      return Effect.succeed({ kind:"calculate", calls:[{ expression:`${input.round + 1} + 1`, currencies:[], final:false }], more:true })
    },
    answerCalculation: () => { writes++; return Effect.succeed({ answer:"unused" }) }
  }
  await Effect.runPromise(runBot(driver, endless, { botName:"Gokai", calculator:instant }))
  assert.equal(planningRounds, 3)
  assert.equal(executions, 3)
  assert.equal(writes, 0)
  assert.equal(replies.length, 1)
})

test("no partial answer on a later-call failure or an FX snapshot date mismatch", async () => {
  const twoCalls: SummaryProvider = { ...provider,
    planCalculation: () => Effect.succeed({ kind:"calculate", calls:[
      { expression:"2 + 2", currencies:[], final:true }, { expression:"3 + 3", currencies:[], final:true }
    ], more:false }),
    answerCalculation: never
  }
  replies = []
  const failSecond: CalculatorService = { calculate: request => request.expression.startsWith("2")
    ? Effect.succeed({ value:"4" }) : Effect.fail(new Error("offline")) }
  await Effect.runPromise(runBot(driver, twoCalls, { botName:"Gokai", calculator:failSecond }))
  assert.equal(replies.length, 1)
  assert.doesNotMatch(replies[0]!, /4|6/)

  const twoFx: SummaryProvider = { ...twoCalls, planCalculation: () => Effect.succeed({ kind:"calculate", calls:[
    { expression:"10 EUR -> CAD", currencies:["EUR","CAD"], final:true },
    { expression:"10 EUR -> JPY", currencies:["EUR","JPY"], final:true }
  ], more:false }) }
  replies = []
  let call = 0
  const dates: CalculatorService = { calculate: () => Effect.sync(() => ({ value:call++ ? "1600 JPY" : "15 CAD",
    rateDate:call === 1 ? "2026-01-02" : "2026-01-03" })) }
  await Effect.runPromise(runBot(driver, twoFx, { botName:"Gokai", calculator:dates }))
  assert.equal(replies.length, 1)
  assert.doesNotMatch(replies[0]!, /15 CAD|1600 JPY/)
})

test("a confirmed native calculation follow-up can revise an operand", async () => {
  const expressions: string[] = [], outputs: string[] = []
  const followupProvider: SummaryProvider = { ...provider,
    planCalculation: input => {
      if (input.utterance.includes("100")) assert.deepEqual(input.parent, { question: user.text, response: "The result is 12." })
      return Effect.succeed({ kind:"calculate", calls:[{ expression:input.parent ? "100 * 15 / 100" : "80 * 15 / 100", currencies:[], final:true }], more:false })
    },
    answerCalculation: input => Effect.succeed({ answer:`The result is ${input.observations[0]!.result.value}.` }),
    verifyCalculation: () => Effect.succeed(true)
  }
  const arithmetic: CalculatorService = { calculate: request => Effect.sync(() => {
    expressions.push(request.expression)
    return { value: request.expression.startsWith("100") ? "15" : "12" }
  }) }
  const followup: ChatMessage = { ...user, id:"followup", replyToId:"calc-reply", mentionsSelf:false, text:"use 100 instead" }
  const conversation: ChatDriver = { ...driver, providesReplyIds:true,
    run: emit => Effect.gen(function*() { emit(user); yield* Effect.sleep("50 millis"); emit(followup) }),
    reply: (_message, text, onId) => Effect.sync(() => { outputs.push(text); if (outputs.length === 1) onId?.("calc-reply") })
  }
  await Effect.runPromise(runBot(conversation, followupProvider, { botName:"Gokai", calculator:arithmetic }))
  assert.deepEqual(expressions, ["80 * 15 / 100", "100 * 15 / 100"])
  assert.deepEqual(outputs, ["The result is 12.", "The result is 15."])
})

test("ordinary reasoning stays conversational and never invokes the calculator", async () => {
  replies = []
  const conversational: SummaryProvider = { ...provider,
    planIntent: () => Effect.succeed({ kind:"chat", window:null, text:null, activity:null, needle:null }),
    answerGeneral: () => Effect.succeed({ status:"answered", answer:"A longer distance can still be preferable when the route is safer." }),
    planCalculation: () => Effect.succeed({ kind:"nonQuantitative", calls:[], more:false })
  }
  const forbidden: CalculatorService = { calculate: () => Effect.die("calculator must not be used") }
  await Effect.runPromise(runBot(driver, conversational, { botName:"Gokai", calculator:forbidden }))
  assert.deepEqual(replies, ["A longer distance can still be preferable when the route is safer."])
})

test("unavailable calculation and rejected writer never fall back to unverified math", async () => {
  replies = []
  const failed: CalculatorService = { calculate: () => Effect.fail(new Error("offline")) }
  await Effect.runPromise(runBot(driver, provider, { botName:"Gokai", calculator:failed }))
  assert.equal(replies.length, 1)
  assert.doesNotMatch(replies[0]!, /12/)
  replies = []
  const rejected = { ...provider, verifyCalculation: () => Effect.succeed(false) }
  await Effect.runPromise(runBot(driver, rejected, { botName:"Gokai", calculator }))
  assert.equal(replies.length, 1)
  assert.doesNotMatch(replies[0]!, /12/)
})

test("intermediate FX outputs require exact numeric use in a later round", () => {
  const observations = [
    { request:{ expression:"20 USD -> CAD", currencies:["USD", "CAD"], final:false }, result:{ value:"30 CAD", rateDate:"2025-01-01" } },
    { request:{ expression:"90 / 30", currencies:[], final:true }, result:{ value:"3", convertedTo:"" } }
  ]
  assert.equal(validCalculationDependencies(observations, [0, 1]), true)
  assert.equal(calculationPlanUsesDependencies(observations, [0, 1], ["3 * 2"], 2), true)
  assert.equal(validCalculationDependencies([observations[0]!, { ...observations[1]!, request:{ ...observations[1]!.request, expression:"90 / 20" } }], [0, 1]), false)
  assert.equal(validCalculationDependencies([observations[0]!, { ...observations[1]!, request:{ ...observations[1]!.request, expression:"90 / 300" } }], [0, 1]), false)
  assert.equal(validCalculationDependencies([observations[0]!, observations[1]!], [0, 0]), false)
  assert.equal(calculationPlanUsesDependencies([observations[0]!], [0], ["ceil(90 / 30)"], 1), true)
  assert.equal(calculationPlanUsesDependencies([observations[0]!], [0], ["ceil(90 / 300)"], 1), false)
  assert.equal(validCalculationDependencies([{ ...observations[0]!, request:{ ...observations[0]!.request, final:true } }], [0]), true)
  assert.equal(validCalculationDependencies([
    observations[0]!,
    { request:{ expression:"10 EUR -> CAD", currencies:["EUR", "CAD"], final:false }, result:{ value:"15 CAD", rateDate:"2025-01-01" } },
    { request:{ expression:"90 / 30 + 15", currencies:[], final:true }, result:{ value:"4.5" } }
  ], [0, 0, 1]), true)
  assert.equal(validCalculationDependencies([
    observations[0]!,
    { request:{ expression:"10 EUR -> CAD", currencies:["EUR", "CAD"], final:false }, result:{ value:"15 CAD", rateDate:"2025-01-01" } },
    { request:{ expression:"90 / 30", currencies:[], final:true }, result:{ value:"3" } }
  ], [0, 0, 1]), false)
  assert.equal(validCalculationDependencies([
    observations[0]!,
    { request:{ expression:"10 EUR -> CAD", currencies:["EUR", "CAD"], final:false }, result:{ value:"15 CAD", rateDate:"2025-01-01" } },
    { request:{ expression:"90 / 30 + 15", currencies:[], final:true }, result:{ value:"18" } },
    { request:{ expression:"ceil(90 / 15)", currencies:[], final:true }, result:{ value:"6" } }
  ], [0, 0, 1, 1]), true)
})

test("orphaned intermediate FX cannot reach a final answer", async () => {
  replies = []
  let calls = 0
  let answers = 0
  const model: SummaryProvider = { ...provider,
    planCalculation: input => Effect.succeed(input.round === 0
      ? { kind:"calculate", calls:[{ expression:"20 USD -> CAD", currencies:["USD", "CAD"], final:false }], more:true }
      : { kind:"calculate", calls:[{ expression:"90 / 20", currencies:[], final:true }], more:false }),
    answerCalculation: () => { answers++; return Effect.succeed({ answer:"4.5" }) }
  }
  await Effect.runPromise(runBot(driver, model, { botName:"Gokai", calculator:{ calculate: () => { calls++; return Effect.succeed({ value:calls === 1 ? "30 CAD" : "4.5", rateDate:"2025-01-01" }) } } }))
  assert.equal(calls, 1)
  assert.equal(answers, 0)
  assert.equal(replies.length, 1)
  assert.doesNotMatch(replies[0]!, /4\.5/)
})

test("unverified or numerically inconsistent prose cannot pass local result checking", () => {
  assert.equal(calculationAnswerMatches("The answer is 12.", { value:"12" }), true)
  assert.equal(calculationAnswerMatches("Yaklaşık 2.519,52 EUR", { value: "2519.52 EUR" }), true)
  assert.equal(calculationAnswerMatches("The answer is 13.", { value:"12" }), false)
  assert.equal(calculationAnswerMatches("**%12,5**", { value:"12.5 %" }, "%"), true)
  assert.equal(calculationAnswerMatches("**12.5 USD**", { value:"12.5 USD" }, "USD"), true)
  assert.equal(calculationAnswerMatches("12 km’ye", { value:"12 km" }, "km"), true)
  assert.equal(calculationAnswerMatches("12 km/h", { value:"12 km" }, "km"), false)
  assert.equal(calculationAnswerMatches("Rounded to two decimals: 0.33", { value:"0.3333333333" }), true)
  assert.equal(calculationAnswerMatches("No result available.", { value:"12" }), false)
  const targetObservation = [{ request:{ expression:"10 km -> m", currencies:[], final:true }, result:{ value:"10000 m" } }]
  assert.equal(calculationAnswerCoversFinals("The result is 10000 m.", targetObservation), true)
  assert.equal(calculationAnswerCoversFinals("The result is 10000.", targetObservation), false)
  const powered = [{ request:{ expression:"10 m^2 -> cm^2", currencies:[], final:true }, result:{ value:"100000 cm²", convertedTo:"cm^2" } }]
  assert.equal(calculationAnswerCoversFinals("100000 cm²", powered), true)
  assert.equal(calculationAnswerCoversFinals("100000 cm²", [{ ...powered[0]!, result:{ value:"100000 cm²" } }]), false)
  assert.equal(calculationAnswerCoversFinals("100000 cm²", [{ ...powered[0]!, request:{ ...powered[0]!.request, expression:"10 m^2 -> cm^2", currencies:["EUR"] } }]), false)
  const compound = [{ request:{ expression:"1 m/(s*kg) -> m/(s*kg)", currencies:[], final:true }, result:{ value:"1 m/(s*kg)" } }]
  assert.equal(calculationAnswerCoversFinals("1 m/(s*kg)", compound), true)
  assert.equal(calculationAnswerCoversFinals("1 m/s/kg", compound), false)
  assert.equal(calculationAnswerCoversFinals("100000 cm²", [{ ...powered[0]!, result:{ value:"100000", convertedTo:"cm^2" } }]), false)
  assert.equal(validRateProvenance({ expression:"1 EUR -> USD", currencies:["EUR", "USD"] },
    { value:"1.1 eur", rateDate:"2025-01-01" }), false)
  assert.equal(validRateProvenance({ expression:"1 EUR -> USD", currencies:["EUR", "USD"] },
    { value:"1.1 USD", rateDate:"2025-01-01" }), true)
  assert.equal(validRateProvenance({ expression:"1 EUR -> USD", currencies:["EUR", "USD"] },
    { value:"1.1 USD" }), false)
  assert.equal(finiteScalar("1e999"), false)
  assert.equal(finiteScalar("1e-3"), true)
  const ratio = { expression:"90 CAD / 30 CAD", currencies:["CAD"] }
  assert.equal(validRateProvenance(ratio, { value:"3", rateDate:"2025-01-01" }), true)
  assert.equal(validRateProvenance(ratio, { value:"3 CAD", rateDate:"2025-01-01" }), false)
  assert.equal(validRateProvenance(ratio, { value:"3", rateDate:"2025-01-01", convertedTo:"CAD" }), false)
  assert.equal(validRateProvenance(ratio, { value:"3", rateDate:"2025-02-30" }), false)
  assert.equal(validRateProvenance(ratio, { value:"3" }), false)
  assert.deepEqual(expressionCurrencies("5 MIN -> min"), [])
  assert.deepEqual(expressionCurrencies("5 EUR -> USD"), ["EUR", "USD"])
})
