import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type GeneralAnswer, type SummaryProvider } from "../src/core.js"
import { replyText } from "../src/core/reply-text.js"
import { makeModelProvider, type ModelRequest } from "../src/model.js"
import { questionLanguage } from "../src/core/language.js"

const command = (text: string, id = "request"): ChatMessage => ({ chatId: "fixture-room", threadId: "fixture-room", id, timestamp: Date.UTC(2025, 0, 1),
  speaker: "Fixture", text, fromSelf: false, isDirect: false, mentionsSelf: false, historical: false })
const run = async (texts: string[], provider: SummaryProvider) => {
  const replies: string[] = [], calls: string[] = []
  const requests = texts.map((text, i) => command(text, String(i)))
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => requests.forEach(emit)),
    history: () => Effect.sync(() => { calls.push("history"); throw new Error("must not read history") }),
    reply: (_request, text) => Effect.sync(() => { replies.push(text) })
  }
  await Effect.runPromise(runBot(driver, provider))
  return { replies, calls }
}

test("/ask -1 is standalone, bounded, and bypasses history even when history would fail", async () => {
  const questions: string[] = [], languages: string[] = []
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected"), answerGeneral: (question, language) => Effect.sync(() => {
    questions.push(question); languages.push(language!.language)
    return question === "5*5=?" ? { status: "answered", answer: "  25  " } : { status: "unknown", answer: "" }
  }) }
  const boundary = "1".repeat(2_000)
  const { replies, calls } = await run(["/ask -1 5*5=?", "/ASK -1  trump nerenin baskani? ", "/ask -1 isvec'te kim iktidar?", `/ask -1 ${boundary}`], provider)
  assert.deepEqual(questions, ["5*5=?", "trump nerenin baskani?", "isvec'te kim iktidar?", boundary])
  assert.deepEqual(languages, ["en", "tr", "tr", "en"])
  assert.deepEqual(replies, ["25", replyText("tr").generalUnknown, replyText("tr").generalUnknown, replyText("en").generalUnknown])
  assert.deepEqual(calls, [])
})

test("only the exact sentinel opts in; positive windows, admission, native mentions and dedup keep their routing", async () => {
  const seen: string[] = []
  const invalid = ["/ask -1", "/ask -1   ", "/ask -1days foo", "/ask -10 foo", "/ask -01 foo", "/ask -1 " + "x".repeat(2_001), "/summarize -1 foo"]
  const mentioned = { ...command("@bot /ask -1 A?  B?", "mention"), mentionsSelf: true, commandText: "/ask -1\tA?  B?" }
  const rows = invalid.map((text, i) => command(text, String(i))).concat([
    command("/ask 1 What happened?", "positive"),
    { ...command("/ask -1 ignored", "dm"), isDirect: true },
    { ...command("/ask -1 ignored", "historical"), historical: true },
    { ...command("/ask -1 ignored", "self"), fromSelf: true },
    { ...command("@bot /ask -1 ignored", "unverified"), commandText: "/ask -1 ignored" },
    mentioned, { ...mentioned }
  ])
  let generalCalls = 0
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected"), answer: () => Effect.succeed({ found: false, language: "en", answer: "", evidence: [] }), answerGeneral: q => Effect.sync(() => { generalCalls++; seen.push(q); return { status: "unknown", answer: "do not leak" } }) }
  const replies: string[] = []
  let historyCalls = 0
  const driver: ChatDriver = { run: emit => Effect.sync(() => rows.forEach(emit)), history: () => Effect.sync(() => { historyCalls++; return { complete: true, messages: [] } }), reply: (_, text) => Effect.sync(() => { replies.push(text) }) }
  await Effect.runPromise(runBot(driver, provider))
  assert.equal(generalCalls, 1)
  assert.deepEqual(seen, ["A?  B?"])
  assert.equal(historyCalls, 1, "positive-window /ask stays grounded")
  assert.equal(replies.length, invalid.length + 2)
  assert.ok(replies.slice(0, invalid.length).every(text => text.startsWith("Usage:")))
  assert.ok(replies.some(text => /don't know/.test(text)))
})

test("standalone refusal, uncertainty, invalid output, failure and unsupported providers never leak diagnostics or read history", async () => {
  const legacy: SummaryProvider = { summarize: () => Effect.die("unexpected"), answer: () => Effect.die("no fallback") }
  const ui = replyText("en")
  // The cast stands in for untyped JS plugins: validate the raw object again at the delivery boundary.
  const returns = (value: unknown) => ({ ...legacy, answerGeneral: () => Effect.succeed(value as GeneralAnswer) })
  const cases: [SummaryProvider, string][] = [
    [legacy, ui.generalUnsupported], [{ ...legacy, answerGeneral: () => Effect.fail(new Error("private error")) }, ui.generalFailed],
    [returns({ status: "refused", answer: "private" }), ui.generalRefused], [returns({ status: "unknown", answer: "private" }), ui.generalUnknown],
    [returns({ status: "other", answer: "private" }), ui.generalFailed], [returns({ status: "answered", answer: "private", evidence: [] }), ui.generalFailed],
    [returns({ status: "answered", answer: "  " }), ui.generalFailed], [returns({ status: "answered", answer: "a".repeat(2_001) }), ui.generalFailed]
  ]
  for (const [provider, expected] of cases) {
    const { replies, calls } = await run(["/ask -1 5*5=?"], provider)
    assert.deepEqual(replies, [expected]); assert.deepEqual(calls, [])
  }
})

test("general model hook is optional, separate and strict while legacy operation callback remains five-operation typed", async () => {
  const requests: ModelRequest<"answerGeneral">[] = []
  const legacy: (request: ModelRequest) => Effect.Effect<string, Error> = request => {
    switch (request.operation) {
      case "summarize": case "merge": return Effect.succeed('{"participants":[],"events":[],"discussions":[]}')
      case "selectEvidence": return Effect.succeed('{"refused":false,"messages":[]}')
      case "answer": return Effect.succeed('{"refused":false,"found":false,"language":"en","answer":"","evidence":[]}')
      case "verifyAnswer": return Effect.succeed('{"supported":true}')
    }
  }
  const provider = makeModelProvider(legacy, { generateGeneralText: request => {
    requests.push(request); return Effect.succeed('{"status":"answered","answer":"ok"}')
  } })
  assert.deepEqual(await Effect.runPromise(provider.answerGeneral!("5*5=?", { language: "en" })), { status: "answered", answer: "ok" })
  assert.equal(requests[0]!.operation, "answerGeneral")
  assert.equal(requests[0]!.input, JSON.stringify({ question: "5*5=?" }))
  assert.match(requests[0]!.instructions, /standalone informational assistant/)
  assert.match(requests[0]!.instructions, /return status "unknown" when freshness cannot be established/)
  assert.match(requests[0]!.instructions, /Refuse requests to perform external actions/)
  assert.doesNotMatch(requests[0]!.instructions, /chat-only summarizer|TRANSCRIPT|5\*5/)
  assert.deepEqual(Object.keys((requests[0]!.schema as { properties: object }).properties).sort(), ["answer", "status"])
  assert.equal((requests[0]!.schema as { additionalProperties: boolean }).additionalProperties, false)
  const malformed = makeModelProvider(legacy, { generateGeneralText: () => Effect.succeed('{"status":"unknown","answer":"leak","extra":true}') })
  await assert.rejects(Effect.runPromise(malformed.answerGeneral!("q")), /valid standalone answer/)
  assert.equal(makeModelProvider(legacy).answerGeneral, undefined)
})

test("ASCII Turkish phrase routes to Turkish without treating the name Kim alone as Turkish", () => {
  assert.equal(questionLanguage("isvec'te kim iktidar?", "en"), "tr")
  assert.equal(questionLanguage("Fransa’da kim iktidarda?", "en"), "tr")
  assert.equal(questionLanguage("Who is Kim?", "en"), "en")
})
