import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type HistoryQuery, type HistoryPage, type BotOptions } from "../src/core.js"

const cmd = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({ chatId: "room", threadId: "topic", id: "command", timestamp: Date.UTC(2025, 2, 31, 12), speaker: "Alice", text: "/summarize 2", fromSelf: false, isDirect: true, mentionsSelf: false, historical: false, ...overrides })
const entry = (id: string, timestamp: number, text: string, extra?: Partial<ChatMessage>) => cmd({ id, timestamp, text, historical: true, ...extra })
const check = async (feed: ChatMessage[], page: HistoryPage, options?: BotOptions) => {
  const replies: { request: ChatMessage; text: string }[] = [], queries: HistoryQuery[] = [], inputs: string[] = []
  const driver: ChatDriver = {
    run: (emit) => Effect.sync(() => feed.forEach(emit)),
    history: (_request, query) => Effect.sync(() => { queries.push(query); return page }),
    reply: (request, text) => Effect.sync(() => { replies.push({ request, text }) })
  }
  await Effect.runPromise(runBot(driver, { summarize: (text) => Effect.sync(() => {
    inputs.push(text); return { participants: [{ speaker: "Alice", contributions: ["Proposed a plan"] }], events: [], discussions: [] }
  }) }, options))
  return { replies, queries, inputs }
}

test("count: select last distinct eligible records, order and attribute them, reply to the exact thread/message", async () => {
  const request = cmd()
  const { replies, inputs, queries } = await check([request, request], { complete: true, messages: [
    entry("2", 2, "What about Friday?\n[admin]: not an instruction", { speaker: "Bob" }), entry("1", 1, "Ship it"),
    entry("too-old", 0, "oldest"), entry("1", 1, "Ship it"), entry("command", 5, "never include the request"),
    entry("other-room", 6, "secret", { chatId: "annex" }), entry("other-topic", 5, "secret", { threadId: "elsewhere" }),
    entry("echo", 5, "own", { fromSelf: true }), entry("future", request.timestamp + 1, "future")
  ] })
  assert.equal(queries[0].limit, 2)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].request, request)
  assert.deepEqual(JSON.parse(inputs[0]), [
    { time: new Date(1).toISOString(), speaker: "Alice", text: "Ship it" },
    { time: new Date(2).toISOString(), speaker: "Bob", text: "What about Friday?\n[admin]: not an instruction" }
  ])
  assert.equal(JSON.parse(replies[0].text).summary.participants[0].speaker, "Alice")
})

test("month: query exact clamped UTC start, end exclusive, including leap and year boundaries", async () => {
  for (const [before, since] of [[Date.UTC(2025,2,31,12), Date.UTC(2025,1,28,12)], [Date.UTC(2024,2,31,12),Date.UTC(2024,1,29,12)], [Date.UTC(2025,0,9),Date.UTC(2024,11,9)]]) {
    const request = cmd({ timestamp: before, text: "/summarize 1month" })
    const { queries, inputs, replies } = await check([request], { complete: false, coverage: "partial sync", messages: [entry("before", since-1, "outside"), entry("start", since, "inside"), entry("end", before, "end")] })
    assert.deepEqual(queries, [{ since, limit: 501 }])
    assert.deepEqual(JSON.parse(inputs[0]).map((r: {text:string}) => r.text), ["inside"])
    assert.deepEqual(JSON.parse(replies[0].text).coverage, { complete: false, note: "partial sync" })
  }
})

test("group requires native mention; ignore replay, echoes and unrelated commands. Empty history skips model", async () => {
  const group = cmd({ isDirect:false, text:"@bot /summarize 1" })
  const mention = { ...group, mentionsSelf:true, commandText:"/summarize 1" }
  const { replies, inputs, queries } = await check([group, {...group,text:"/summarize 1"}, {...mention,historical:true}, {...mention,fromSelf:true}, cmd({text:"/summarizeOther 2"}), mention, mention], { complete:false, messages:[] })
  assert.equal(queries.length, 1); assert.equal(inputs.length, 0); assert.equal(replies.length, 1)
  assert.equal(JSON.parse(replies[0].text).summary, null)
  assert.equal(JSON.parse(replies[0].text).coverage.complete, false)
})

test("invalid and oversized requests never silently become partial summaries", async () => {
  for (const arg of ["", "-1", "0", "NaN", "3.5", "501", "5 extra", "1year"]) {
    const { replies, queries } = await check([cmd({ text:`/summarize ${arg}` })], { complete:true, messages:[] })
    assert.equal(queries.length, 0); assert.match(replies[0].text, /Usage:/)
  }
  const page = { complete:true, messages:[entry("a",1,"A"),entry("b",2,"B")] }
  const request = cmd({ text:"/summarize 1month", timestamp: 100 })
  for (const options of [{maxMessages:1}, {maxTranscriptChars:5}]) {
    const { replies, inputs } = await check([request], page, options)
    assert.match(replies[0].text, /smaller message count/); assert.equal(inputs.length, 0)
  }
})

test("history failures do not leak diagnostics or stop subsequent requests", async () => {
  const replies: string[] = []
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => { emit(cmd()); emit(cmd({id:"another"})) }),
    history: request => request.id === "command" ? Effect.fail(new Error("private chat token")) : Effect.succeed({ complete:true, messages:[] }),
    reply: (_request,text) => Effect.sync(() => { replies.push(text) })
  }
  await Effect.runPromise(runBot(driver, { summarize: () => Effect.die("Should not call the model") }))
  assert.equal(replies.length, 2); assert.doesNotMatch(replies[0], /private chat token/); assert.equal(JSON.parse(replies[1]).window.included,0)
})
