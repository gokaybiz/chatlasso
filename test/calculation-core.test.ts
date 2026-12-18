import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import type { CalculatorService } from "../src/core/ports/calculator.js"
import { calculationAnswerMatches, resolveCalculationPlan } from "../src/core/calculation.js"
import { resolveIntent } from "../src/core/interaction/intent.js"

const now = Date.UTC(2025, 0, 1)
const user: ChatMessage = { chatId:"room", threadId:"thread", speaker:"Peer", historical:false, isDirect:false, fromSelf:false,
  mentionsSelf:true, id:"user", timestamp:now, text:"Gokai, calculate 15 percent of 80" }
const never = () => Effect.die("unexpected")
const provider: SummaryProvider = {
  summarize: never,
  planIntent: () => Effect.succeed({ kind:"calculate", window:null, text:null, needle:null }),
  planCalculation: () => Effect.succeed({ kind:"calculate", expression:"80 * 15 / 100", currencies:[] }),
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

test("calculate intent is strict and does not infer a quantitative operation from arbitrary text", () => {
  assert.deepEqual(resolveIntent({ kind:"calculate", window:null, text:null, needle:null }, "compute this", 20, now), { kind:"calculate" })
  assert.equal(resolveIntent({ kind:"calculate", window:"yesterday", text:null, needle:null }, "compute this", 20, now), undefined)
  assert.deepEqual(resolveCalculationPlan({ kind:"calculate", expression:"80 * 15 / 100", currencies:[] }), { kind:"calculate", expression:"80 * 15 / 100", currencies:[] })
  assert.deepEqual(resolveCalculationPlan({ kind:"calculate", expression:"42000 SEK -> EUR", currencies:["SEK","EUR"] }),
    { kind:"calculate", expression:"42000 SEK -> EUR", currencies:["SEK","EUR"] })
  assert.equal(resolveCalculationPlan({ kind:"calculate", expression:"42000 SEK -> EUR", currencies:["EUR","SEK"] }), undefined)
  assert.equal(resolveCalculationPlan({ kind:"calculate", expression:"80 * 15 / 100", currencies:["USD","EUR"] }), undefined)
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
    planCalculation: () => Effect.succeed({ kind:"calculate", expression:"42000 SEK -> EUR", currencies:["SEK","EUR"] }),
    answerCalculation: input => Effect.succeed({ answer:`The conversion is ${input.result.value}.` })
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

test("a confirmed native calculation follow-up can revise an operand", async () => {
  const expressions: string[] = [], outputs: string[] = []
  const followupProvider: SummaryProvider = { ...provider,
    planCalculation: input => {
      if (input.utterance.includes("100")) assert.deepEqual(input.parent, { question: user.text, response: "The result is 12." })
      return Effect.succeed({ kind:"calculate", expression:input.parent ? "100 * 15 / 100" : "80 * 15 / 100", currencies:[] })
    },
    answerCalculation: input => Effect.succeed({ answer:`The result is ${input.result.value}.` }),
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
    planIntent: () => Effect.succeed({ kind:"chat", window:null, text:null, needle:null }),
    answerGeneral: () => Effect.succeed({ status:"answered", answer:"A longer distance can still be preferable when the route is safer." })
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

test("unverified or numerically inconsistent prose cannot pass local result checking", () => {
  assert.equal(calculationAnswerMatches("The answer is 12.", { value:"12" }), true)
  assert.equal(calculationAnswerMatches("Yaklaşık 2.519,52 EUR", { value: "2519.52 EUR" }), true)
  assert.equal(calculationAnswerMatches("The answer is 13.", { value:"12" }), false)
  assert.equal(calculationAnswerMatches("Rounded to two decimals: 0.33", { value:"0.3333333333" }), true)
  assert.equal(calculationAnswerMatches("No result available.", { value:"12" }), false)
})
