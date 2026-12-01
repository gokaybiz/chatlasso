import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type HistoryQuery, type HistoryPage, type BotOptions, type SummaryProvider } from "../src/core.js"

const cmd = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({ chatId: "room", threadId: "topic", id: "command", timestamp: Date.UTC(2025, 2, 31, 12), speaker: "Alice", text: "/summarize 2", fromSelf: false, isDirect: true, mentionsSelf: false, historical: false, ...overrides })
const entry = (id: string, timestamp: number, text: string, extra?: Partial<ChatMessage>) => cmd({ id, timestamp, text, historical: true, ...extra })
const check = async (feed: ChatMessage[], page: HistoryPage, options?: BotOptions, provider?: SummaryProvider) => {
  const replies: { request: ChatMessage; text: string }[] = [], queries: HistoryQuery[] = [], inputs: string[] = []
  const driver: ChatDriver = {
    run: (emit) => Effect.sync(() => feed.forEach(emit)),
    history: (_request, query) => Effect.sync(() => { queries.push(query); return page }),
    reply: (request, text) => Effect.sync(() => { replies.push({ request, text }) })
  }
  const fallback: SummaryProvider = { summarize: (text) => Effect.sync(() => {
    inputs.push(text); return { participants: [{ speaker: "Alice", contributions: ["Proposed a plan"] }], events: [], discussions: [] }
  }) }
  await Effect.runPromise(runBot(driver, provider ?? fallback, options))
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
    assert.deepEqual(queries, [{ since, limit: 5_001 }])
    assert.deepEqual(JSON.parse(inputs[0]).map((r: {text:string}) => r.text), ["inside"])
    assert.deepEqual(JSON.parse(replies[0].text).coverage, { complete: false, note: "partial sync" })
  }
})

test("busy month uses its independent budget and retains partial coverage", async () => {
  const request = cmd({ text: "/summarize 1month" })
  const monthStart = Date.UTC(2025, 1, 28, 12)
  const messages = Array.from({ length: 1_200 }, (_, i) => entry(`m${i}`, monthStart + i + 1, `message ${i}`))
  const inputs: string[] = []
  const provider: SummaryProvider = {
    summarize: (text) => Effect.sync(() => { inputs.push(text); return { participants: [], events: [], discussions: [] } }),
    merge: () => Effect.succeed({ participants: [], events: ["combined"], discussions: [] })
  }
  const { queries, replies } = await check([request], { complete: false, coverage: "partial archive", messages }, undefined, provider)
  assert.deepEqual(queries, [{ since: Date.UTC(2025, 1, 28, 12), limit: 5_001 }])
  assert.ok(inputs.length > 1)
  assert.ok(inputs.every((input) => input.length <= 60_000))
  assert.equal(inputs.reduce((total, input) => total + JSON.parse(input).length, 0), 1_200)
  const result = JSON.parse(replies[0]!.text)
  assert.equal(result.window.included, 1_200)
  assert.deepEqual(result.summary.events, ["combined"])
  assert.deepEqual(result.coverage, { complete: false, note: "partial archive" })
})

test("large transcripts are split chronologically and merged to one structured response", async () => {
  const request = cmd({ text: "/summarize 20" })
  const messages = Array.from({ length: 12 }, (_, i) => entry(`m${i}`, i + 1, `${i}:` + "x".repeat(260)))
  const mapInputs: string[] = []
  const merges: number[] = []
  const provider: SummaryProvider = {
    summarize: (text) => Effect.sync(() => {
      mapInputs.push(text)
      return { participants: [], events: JSON.parse(text).map((record: { text: string }) => record.text.slice(0, record.text.indexOf(":") + 1)), discussions: [] }
    }),
    merge: (summaries) => Effect.sync(() => {
      merges.push(summaries.length)
      return { participants: [], events: summaries.flatMap((summary) => summary.events), discussions: [] }
    })
  }
  const { replies } = await check([request], { complete: false, messages }, { maxTranscriptChars: 400 }, provider)
  const decoded = mapInputs.flatMap((input) => JSON.parse(input) as Array<{ text: string }>)
  assert.deepEqual(decoded.map((record) => record.text.slice(0, record.text.indexOf(":") + 1)), Array.from({ length: 12 }, (_, i) => `${i}:`))
  assert.ok(mapInputs.every((input) => input.length <= 400))
  assert.ok(merges.length > 0)
  const reply = JSON.parse(replies[0]!.text)
  assert.equal(reply.window.included, 12)
  assert.deepEqual(reply.coverage, { complete: false, note: "Only available history was included." })
  assert.deepEqual(reply.summary.events, Array.from({ length: 12 }, (_, i) => `${i}:`))
})

test("small transcripts retain the single-call path and bounded unsupported or failed merges are safe", async () => {
  const request = cmd({ text: "/summarize 2" })
  const page = { complete: true, messages: [entry("a", 1, "x".repeat(260)), entry("b", 2, "y".repeat(260))] }
  let calls = 0
  const simple: SummaryProvider = { summarize: () => Effect.sync(() => { calls++; return { participants: [], events: [], discussions: [] } }) }
  await check([request], { complete: true, messages: [entry("a", 1, "small")] }, undefined, simple)
  assert.equal(calls, 1)
  calls = 0
  const withoutMerge = await check([request], page, { maxTranscriptChars: 400 }, simple)
  assert.match(withoutMerge.replies[0]!.text, /too large to summarize safely/)
  assert.equal(calls, 0)
  const failing: SummaryProvider = { ...simple, merge: () => Effect.fail(new Error("private provider detail")) }
  const failedMerge = await check([request], page, { maxTranscriptChars: 400 }, failing)
  assert.match(failedMerge.replies[0]!.text, /couldn't retrieve or summarize/)
  assert.doesNotMatch(failedMerge.replies[0]!.text, /private provider detail/)
  let oversizedCalls = 0
  const oversizedOutput: SummaryProvider = {
    summarize: () => Effect.sync(() => { oversizedCalls++; return { participants: [], events: ["z".repeat(500)], discussions: [] } }),
    merge: () => Effect.die("Unmergeable summaries must not be sent")
  }
  const unmergeable = await check([request], page, { maxTranscriptChars: 400 }, oversizedOutput)
  assert.equal(oversizedCalls, 2)
  assert.match(unmergeable.replies[0]!.text, /too large to summarize safely/)
  const huge = await check([request], { complete: true, messages: [entry("huge", 1, "x".repeat(500))] }, { maxTranscriptChars: 400 }, simple)
  assert.match(huge.replies[0]!.text, /too large to summarize safely/)
  assert.equal(calls, 2)
  const hard = await check([cmd({ text: "/summarize 1month" })], { complete: true, messages: Array.from({ length: 5_001 }, (_, i) => entry(`h${i}`, Date.UTC(2025, 1, 28, 12) + i + 1, "x")) })
  assert.match(hard.replies[0]!.text, /too large to summarize safely/)
})

test("the 16-call budget includes final synthesis; impossible jobs make zero calls", async () => {
  let calls = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.sync(() => { calls++; return { participants: [], events: [], discussions: [] } }),
    merge: () => Effect.sync(() => { calls++; return { participants: [], events: ["done"], discussions: [] } })
  }
  // One record per batch, but all 15 intermediate summaries fit in one final call.
  const rows = Array.from({ length: 16 }, (_, i) => entry(String(i), i + 1, "x".repeat(600)))
  const run = (messages: ChatMessage[]) => check([cmd({ text: "/summarize 16" })], { complete: true, messages }, { maxTranscriptChars: 1000 }, provider)
  assert.match((await run(rows)).replies[0].text, /smaller message count/)
  assert.equal(calls, 0)
  assert.equal(JSON.parse((await run(rows.slice(1))).replies[0].text).window.included, 15)
  assert.equal(calls, 16)
})

test("a failed middle batch does not send a partial result or invoke subsequent stages", async () => {
  const messages = Array.from({ length: 4 }, (_, i) => entry(String(i), i + 1, "x".repeat(260)))
  let calls = 0
  const provider: SummaryProvider = {
    summarize: () => ++calls === 2 ? Effect.fail(new Error("sensitive diagnostic")) : Effect.succeed({ participants: [], events: [], discussions: [] }),
    merge: () => Effect.die("must not merge after failure")
  }
  const { replies } = await check([cmd({ text: "/summarize 4" })], { complete: true, messages }, { maxTranscriptChars: 400 }, provider)
  assert.equal(calls, 2); assert.equal(replies.length, 1)
  assert.match(replies[0].text, /couldn't retrieve or summarize/); assert.doesNotMatch(replies[0].text, /diagnostic/)
})

test("group requires native mention; ignore replay, echoes and unrelated commands. Empty history skips model", async () => {
  const group = cmd({ isDirect:false, text:"@bot /summarize 1" })
  const mention = { ...group, mentionsSelf:true, commandText:"/summarize 1" }
  const { replies, inputs, queries } = await check([group, {...group,text:"/summarize 1"}, {...mention,historical:true}, {...mention,fromSelf:true}, cmd({text:"/summarizeOther 2"}), mention, mention], { complete:false, messages:[] })
  assert.equal(queries.length, 1); assert.equal(inputs.length, 0); assert.equal(replies.length, 1)
  assert.equal(JSON.parse(replies[0].text).summary, null)
  assert.equal(JSON.parse(replies[0].text).coverage.complete, false)
})

test("/help gives bounded examples and group/DM guidance without reading history or calling the provider", async () => {
  const dm = cmd({ id:"dm-help", text:"  /HELP  " })
  const addressed = cmd({ id:"group-help", isDirect:false, mentionsSelf:true, commandText:"/help", text:"@bot /help" })
  const bare = cmd({ id:"bare-help", isDirect:false, text:"/help" })
  const fakeMention = cmd({ id:"fake-mention", isDirect:false, text:"@bot /help" })
  const { replies, queries, inputs } = await check([
    dm, addressed, { ...addressed }, bare, fakeMention, cmd({ id:"lookalike", text:"/helpful" }), cmd({ id:"argument", text:"/help me" }),
    { ...dm, id:"replay", historical:true }, { ...dm, id:"self", fromSelf:true }
  ], { complete:true, messages:[] }, { maxMessages:3 })
  assert.equal(replies.length, 2)
  assert.equal(replies[0].request, dm)
  assert.equal(replies[1].request, addressed)
  for (const reply of replies) {
    assert.match(reply.text, /\/summarize 3/)
    assert.match(reply.text, /\/summarize 1month/)
    assert.match(reply.text, /calendar month ago/)
    assert.match(reply.text, /mention picker/)
    assert.match(reply.text, /direct message/)
  }
  assert.equal(queries.length, 0); assert.equal(inputs.length, 0)
})

test("invalid and oversized requests never silently become partial summaries", async () => {
  for (const arg of ["", "-1", "0", "NaN", "3.5", "501", "5 extra", "1year"]) {
    const { replies, queries } = await check([cmd({ text:`/summarize ${arg}` })], { complete:true, messages:[] })
    assert.equal(queries.length, 0); assert.match(replies[0].text, /Usage:/)
  }
  const page = { complete:true, messages:[entry("a",1,"A"),entry("b",2,"B")] }
  const request = cmd({ text:"/summarize 1month", timestamp: 100 })
  for (const options of [{maxMonthMessages:1}, {maxTranscriptChars:5}]) {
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
