import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { MAX_MESSAGES, type ChatDriver, type ChatMessage, type HistoryQuery, type HistoryPage, type BotOptions, type SummaryProvider } from "../src/core/bot.js"
import type { SummaryReport } from "../src/core/summary/render.js"
import { selectLanguage } from "../src/core/i18n/language.js"
import { renderSummary } from "../src/core/summary/render.js"
import { formatWhatsAppSummary } from "../src/adapters/msgplatforms/whatsapp/format.js"
import { intentFixture } from "./intent-fixtures.js"

const intents = intentFixture()

const cmd = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({ chatId: "room", threadId: "topic", id: "command", timestamp: Date.UTC(2025, 2, 31, 12), speaker: "Alice", text: intents.summary("2"), fromSelf: false, isDirect: false, mentionsSelf: false, historical: false, ...overrides })
const entry = (id: string, timestamp: number, text: string, extra?: Partial<ChatMessage>) => cmd({ id, timestamp, text, historical: true, ...extra })
const check = async (feed: ChatMessage[], page: HistoryPage, options?: BotOptions, provider?: SummaryProvider, machineFormat = true) => {
  const replies: { request: ChatMessage; text: string }[] = [], queries: HistoryQuery[] = [], inputs: string[] = []
  const driver: ChatDriver = {
    run: (emit) => Effect.sync(() => feed.forEach(emit)),
    history: (_request, query) => Effect.sync(() => { queries.push(query); return page }),
    reply: (request, text) => Effect.sync(() => { replies.push({ request, text }) }),
    ...(machineFormat ? { formatSummary: (report: SummaryReport) => JSON.stringify({
      window: { requested: report.window.kind === "count" ? `last ${report.window.requestedCount} eligible messages before ${new Date(report.window.before).toISOString()}` : `${new Date(report.window.since).toISOString()} through ${new Date(report.window.before).toISOString()} (end exclusive)`, included: report.included },
      coverage: report.coverage, truncated: report.truncated, summary: report.summary
    }) } : {})
  }
  const fallback: SummaryProvider = { summarize: (text) => Effect.sync(() => {
    inputs.push(text); return { participants: [{ speaker: "Alice", contributions: ["Proposed a plan"] }], events: [], discussions: [] }
  }) }
  await Effect.runPromise(intents.run(driver, provider ?? fallback, { botName: "Gokai", ...options }))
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

test("a low-level history plugin cannot supply an original without affirmative peer provenance or read a foreign body", async () => {
  const unknown = entry("unknown", 3, "missing direction"); Reflect.deleteProperty(unknown, "fromSelf")
  let foreignReads = 0
  const foreign = { ...entry("other", 3, "", { threadId: "other-topic" }), get text() { foreignReads++; return "foreign topic" } }
  const result = await check([cmd()], { complete: true, messages: [entry("keep", 1, "original"), unknown,
    entry("conflict", 4, "inconsistent direction", { selfOrigin: "operator" }), foreign] })
  assert.equal(foreignReads, 0)
  assert.deepEqual(JSON.parse(result.inputs[0]!).map((row: { text: string }) => row.text), ["original"])
  assert.equal(JSON.parse(result.replies[0]!.text).coverage.complete, false)
})

test("month: query exact clamped UTC start, end exclusive, including leap and year boundaries", async () => {
  for (const [before, since] of [[Date.UTC(2025,2,31,12), Date.UTC(2025,1,28,12)], [Date.UTC(2024,2,31,12),Date.UTC(2024,1,29,12)], [Date.UTC(2025,0,9),Date.UTC(2024,11,9)]]) {
    const request = cmd({ timestamp: before, text: intents.summary('1month') })
    const { queries, inputs, replies } = await check([request], { complete: false, coverage: "partial sync", messages: [entry("before", since-1, "outside"), entry("start", since, "inside"), entry("end", before, "end")] })
    assert.deepEqual(queries, [{ since, limit: MAX_MESSAGES + 1 }])
    assert.deepEqual(JSON.parse(inputs[0]).map((r: {text:string}) => r.text), ["inside"])
    assert.deepEqual(JSON.parse(replies[0].text).coverage, { complete: false, note: "partial sync" })
  }
})

test("shared count and UTC time windows clamp calendar units and preserve exact questions", async () => {
  const boundary = Date.UTC(2025, 1, 28, 12, 34, 56, 123)
  const summary = await check([cmd({ text: intents.summary('3 months'), timestamp: Date.UTC(2025, 4, 31, 12, 34, 56, 123) })], { complete: true, messages: [entry("before", boundary - 1, "outside"), entry("start", boundary, "at boundary")] })
  assert.deepEqual(summary.queries, [{ since: boundary, limit: MAX_MESSAGES + 1 }])
  assert.deepEqual(JSON.parse(summary.inputs[0]!).map((record: { text: string }) => record.text), ["at boundary"])
  const yearStart = Date.UTC(2023, 1, 28, 12)
  const askStart = cmd({ timestamp: Date.UTC(2024, 1, 29, 12), text: intents.ask("1 year", "Ne oldu?", undefined, "tr") })
  const received: string[] = []
  const answering: SummaryProvider = { summarize: () => Effect.die("unexpected"), answer: input => Effect.sync(() => {
    received.push(input.question); return { found: false, language: "en", answer: "", evidence: [] }
  }) }
  const leap = await check([askStart], { complete: true, messages: [entry("a", yearStart, "Friday")] }, undefined, answering)
  assert.deepEqual(leap.queries.at(-1), { since: yearStart, limit: MAX_MESSAGES + 1 })
  const doubled = await check([cmd({ text: intents.ask('3 months', 'why?') })], { complete: true, messages: [] }, undefined, {
    summarize: () => Effect.die("unexpected"), answer: () => Effect.succeed({ found: false, language: "en", answer: "", evidence: [] })
  })
  assert.match(doubled.replies[0]!.text, /Try a longer time range: 6 months$/); assert.doesNotMatch(doubled.replies[0]!.text, /\/ask/)
  const ordinaryWords = await check([cmd({ text: intents.ask('3', 'monthly plans?\nPlease confirm.') })],
    { complete: true, messages: [entry("b", 1, "Yes")] }, undefined, answering)
  assert.equal(ordinaryWords.queries.at(-1)?.limit, 3)
  assert.deepEqual(received, ["@Gokai Ne oldu?", "@Gokai monthly plans?\nPlease confirm."])
  const oversized = await check([askStart], { complete: true, messages: [entry("a", yearStart, "a"), entry("b", yearStart + 1, "b")] }, { maxMonthMessages: 1 }, answering)
  assert.match(oversized.replies[0]!.text, /son 1 mesaj kapsamda/)
  assert.doesNotMatch(oversized.replies[0]!.text, /\/ask/)
  assert.equal(received.length, 3)
  for (const count of [800, 900, 901, 2_999, 3_000, 3_001, 19_999, 20_000]) {
    const n = String(count)
    for (const text of [intents.summary(n), intents.ask(n, `What did we decide in the last ${n} messages?`)]) {
      const result = await check([cmd({ text })], { complete: true, messages: [] }, undefined, answering)
      const expected = { limit: count, since: undefined }
      assert.deepEqual(result.queries.at(-1), expected)
      if (text.startsWith("What did we decide")) assert.equal(result.queries.filter(query => query.limit === 50).length, 1)
    }
  }
  for (const window of ["", "-1", "0", "NaN", "3.5", "+2", "1e1", "0x10", "20001", "9000000000000000 years", "1constructor", "3 months extra"]) {
    for (const text of [intents.summary(window, "Please summarize last week."), intents.ask(window, "Where did we meet last week?")]) {
      const result = await check([cmd({ text })], { complete: true, messages: [] }, undefined, answering)
      assert.equal(result.queries.length, 0, `invalid window ${JSON.stringify(window)}`); assert.match(result.replies[0]!.text, /What would you like me to do/)
    }
  }
  const badAnchor = await check([cmd({ timestamp: Number.NaN, text: intents.summary("1 day") })], { complete: true, messages: [] })
  assert.equal(badAnchor.queries.length, 0); assert.match(badAnchor.replies[0]!.text, /What would you like me to do/)
})

test("time amounts are independent of the count cap in both compact and spaced syntax", async () => {
  const end = Date.UTC(2025, 6, 15, 21), unitMs = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 }
  for (const [unit, ms] of Object.entries(unitMs)) {
    const commands = ["901" + unit, "901 " + unit.toUpperCase() + "S"].map((window, i) => cmd({ id: String(i), timestamp: end, text: intents.summary(window) }))
    const { queries } = await check(commands, { complete: true, messages: [] }, { maxMessages: 2, maxMonthMessages: 3 })
    assert.deepEqual(queries, Array(2).fill({ since: end - 901 * ms, limit: 4 }))
  }
})

test("busy month uses its independent budget and retains partial coverage", async () => {
  const request = cmd({ text: intents.summary('1month') })
  const monthStart = Date.UTC(2025, 1, 28, 12)
  const messages = Array.from({ length: 1_200 }, (_, i) => entry(`m${i}`, monthStart + i + 1, `message ${i}`))
  const inputs: string[] = []
  const provider: SummaryProvider = {
    summarize: (text) => Effect.sync(() => { inputs.push(text); return { participants: [], events: [JSON.parse(text)[0].text], discussions: [] } }),
    merge: () => Effect.succeed({ participants: [], events: ["combined"], discussions: [] })
  }
  const { queries, replies } = await check([request], { complete: false, coverage: "partial archive", messages }, undefined, provider)
  assert.deepEqual(queries, [{ since: Date.UTC(2025, 1, 28, 12), limit: MAX_MESSAGES + 1 }])
  assert.ok(inputs.length > 1)
  assert.ok(inputs.every((input) => input.length <= 60_000))
  assert.equal(inputs.reduce((total, input) => total + JSON.parse(input).length, 0), 1_200)
  const result = JSON.parse(replies[0]!.text)
  assert.equal(result.window.included, 1_200)
  assert.deepEqual(result.summary.events, ["combined"])
  assert.deepEqual(result.coverage, { complete: false, note: "partial archive" })
})

test("large transcripts are split chronologically and merged to one structured response", async () => {
  const request = cmd({ text: intents.summary('20') })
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
  const request = cmd({ text: intents.summary('2') })
  const page = { complete: true, messages: [entry("a", 1, "x".repeat(260)), entry("b", 2, "y".repeat(260))] }
  let calls = 0
  const simple: SummaryProvider = { summarize: () => Effect.sync(() => { calls++; return { participants: [], events: ["One point"], discussions: [] } }) }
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
  const hard = await check([cmd({ text: intents.summary('1month') })], { complete: true, messages: Array.from({ length: 3_002 }, (_, i) => entry(`h${i}`, Date.UTC(2025, 1, 28, 12) + i + 1, "x")) }, { maxMonthMessages: 3_000 }, {
    summarize: text => Effect.succeed({ participants: [], events: JSON.parse(text).map((row: { text: string }) => row.text), discussions: [] }),
    merge: summaries => Effect.succeed({ participants: [], events: summaries.flatMap(summary => summary.events), discussions: [] })
  })
  assert.equal(JSON.parse(hard.replies[0]!.text).truncated.limit, 3_000)
  assert.equal(JSON.parse(hard.replies[0]!.text).window.included, 3_000)
})

test("the 16-call budget includes final synthesis; impossible jobs make zero calls", async () => {
  let calls = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.sync(() => { calls++; return { participants: [], events: ["point"], discussions: [] } }),
    merge: () => Effect.sync(() => { calls++; return { participants: [], events: ["done"], discussions: [] } })
  }
  // One record per batch, but all 15 intermediate summaries fit in one final call.
  const rows = Array.from({ length: 16 }, (_, i) => entry(String(i), i + 1, "x".repeat(600)))
  const run = (messages: ChatMessage[]) => check([cmd({ text: intents.summary('16') })], { complete: true, messages }, { maxTranscriptChars: 1000 }, provider)
  assert.match((await run(rows)).replies[0].text, /smaller message count/)
  assert.equal(calls, 0)
  assert.equal(JSON.parse((await run(rows.slice(1))).replies[0].text).window.included, 15)
  assert.equal(calls, 16)
})

test("a failed middle batch does not send a partial result or invoke subsequent stages", async () => {
  const messages = Array.from({ length: 4 }, (_, i) => entry(String(i), i + 1, "x".repeat(260)))
  let calls = 0
  const provider: SummaryProvider = {
    summarize: () => ++calls === 2 ? Effect.fail(new Error("sensitive diagnostic")) : Effect.succeed({ participants: [], events: ["first batch"], discussions: [] }),
    merge: () => Effect.die("must not merge after failure")
  }
  const { replies } = await check([cmd({ text: intents.summary('4') })], { complete: true, messages }, { maxTranscriptChars: 400 }, provider)
  assert.equal(calls, 2); assert.equal(replies.length, 1)
  assert.match(replies[0].text, /couldn't retrieve or summarize/); assert.doesNotMatch(replies[0].text, /diagnostic/)
})

test("addressed natural-language summaries ignore replay, DMs and unaddressed messages", async () => {
  const summary = cmd({ id: "summary", text: intents.summary("1") })
  const ignored = [
    cmd({ id: "unaddressed", text: "Summarize the last 1." }),
    { ...summary, id: "old", historical: true }, { ...summary, id: "self", fromSelf: true },
    { ...summary, id: "dm", isDirect: true }, cmd({ id: "legacy", text: "/summarize 1" })
  ]
  const { replies, inputs, queries } = await check([...ignored, summary], { complete: false, messages: [] })
  assert.equal(queries.length, 1); assert.equal(inputs.length, 0)
  assert.deepEqual(replies.map(r => r.request.id), ["summary"])
  assert.equal(JSON.parse(replies[0]!.text).summary, null)
  assert.equal(JSON.parse(replies[0]!.text).coverage.complete, false)
})

test("mention help is local; bare legacy help is ignored", async () => {
  const replies: { request: ChatMessage; text: string }[] = []
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => { emit(cmd({ id: "help", text: "@Gokai" })); emit(cmd({ id: "bare", text: "/help" })) }),
    history: () => Effect.die("help must not read history"),
    reply: (request, text) => Effect.sync(() => { replies.push({ request, text }) })
  }
  await Effect.runPromise(intents.run(driver, { summarize: () => Effect.die("help must not call a model") }, { botName: "Gokai" }))
  assert.equal(replies.length, 1); assert.equal(replies[0]!.request.id, "help")
  assert.match(replies[0]!.text, /Address @Gokai/)
})

test("malformed typed windows clarify locally and valid bounded requests retain limits", async () => {
  const malformed = cmd({ text: intents.ask("1constructor", "What happened?") })
  const invalid = await check([malformed], { complete: true, messages: [entry("a", 1, "A")] })
  assert.equal(invalid.queries.length, 0)
  assert.equal(invalid.replies[0]!.text, "What would you like me to do?")
  const page = { complete:true, messages:[entry("a",1,"A"),entry("b",2,"B")] }
  const request = cmd({ text:intents.summary("1 month"), timestamp: 100 })
  const limited = await check([request], page, { maxMonthMessages: 1 })
  assert.equal(JSON.parse(limited.replies[0]!.text).truncated.limit, 1)
  assert.equal(limited.inputs.length, 1)
  const tooSmall = await check([request], { complete: true, messages: [entry("long", 1, "x".repeat(100))] }, { maxTranscriptChars: 80 })
  assert.match(tooSmall.replies[0]!.text, /too large to summarize safely/)
  assert.equal(tooSmall.queries.length, 1)
  assert.equal(tooSmall.inputs.length, 0)
})

test("A scoped question grounds answers in the shared chronological filtered history and rejects unsupported evidence", async () => {
  const request = cmd({ text: intents.ask('3', 'Why did Ayşe leave?') })
  const rows = [
    entry("b", 2, "Ayşe said she left because she is moving to İzmir.", { speaker: "Bob" }), entry("a", 1, "Ayşe left the group."),
    entry("dm", 3, "unrelated", { isDirect: true }), entry("room", 4, "unrelated", { chatId: "another" }),
    entry("thread", 5, "unrelated", { threadId: "another" }), entry("command", 6, "the current question"),
    entry("later", request.timestamp + 1, "unrelated")
  ]
  let received: unknown
  const provider: SummaryProvider = {
    summarize: () => Effect.succeed({ participants: [], events: [], discussions: [] }),
    answer: input => Effect.sync(() => { received = input; return { found: true, language: "en", answer: "Bob said Ayşe left because she is moving to İzmir.", evidence: [{ message: 2, quote: "she left because she is moving to İzmir" }] } }),
    verifyAnswer: check => Effect.sync(() => {
      assert.deepEqual(check.evidence.map(e => [e.speaker, e.text]), [["Bob", "Ayşe said she left because she is moving to İzmir."]])
      return true
    })
  }
  const { replies, queries } = await check([request], { complete: true, messages: rows }, undefined, provider)
  assert.equal(queries.at(-1)?.limit, 3)
  assert.deepEqual(received, { question: "@Gokai Why did Ayşe leave?", windowEnd: "2025-03-31T12:00:00.000Z", ambientContext: {
    coverage: "partial/unknown", notes: [], messages: [
      { role: "human", speaker: "Alice", text: "Ayşe left the group." },
      { role: "human", speaker: "Bob", text: "Ayşe said she left because she is moving to İzmir." },
      { role: "human", speaker: "Alice", text: "@Gokai Why did Ayşe leave?" }
    ]
  }, messages: [
    { time: new Date(1).toISOString(), speaker: "Alice", text: "Ayşe left the group." },
    { time: new Date(2).toISOString(), speaker: "Bob", text: "Ayşe said she left because she is moving to İzmir." }
  ] })
  assert.match(replies[0]!.text, /moving to İzmir/)
  const unsupported = { ...provider, answer: () => Effect.succeed({ found: true, language: "en", answer: "Because of work", evidence: [{ message: 1, quote: "because of work" }] }) }
  const rejected = await check([request], { complete: true, messages: rows }, undefined, unsupported)
  assert.match(rejected.replies[0]!.text, /couldn't verify.*Why did Ayşe leave\?.*2 messages/)
  assert.doesNotMatch(rejected.replies[0]!.text, /Because of work/)
  const invalidIndex = { ...provider, answer: () => Effect.succeed({ found:true, language:"en", answer:"She left.", evidence:[{ message:99, quote:"moving" }] }) }
  assert.match((await check([request], { complete:true, messages:rows }, undefined, invalidIndex)).replies[0]!.text, /couldn't verify/)
  const failed = { ...provider, answer: () => Effect.fail(new Error("private provider diagnostic")) }
  const failureText = (await check([request], { complete:true, messages:rows }, undefined, failed)).replies[0]!.text
  assert.match(failureText, /couldn't check these messages for an answer/)
  assert.doesNotMatch(failureText, /private provider diagnostic/)
})

test("A translated answer needs an original quote; protocol text is not evidence", async () => {
  const request = cmd({ text: intents.ask('1', 'Hangi gün?\nKısaca yanıtla.') })
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected summary"), answer: input => Effect.sync(() => {
    assert.equal(input.question, "@Gokai Hangi gün?\nKısaca yanıtla.")
    return { found: true, language: "tr", answer: "Cuma.", evidence: [{ message: 1, quote: "Friday" }] }
  }), verifyAnswer: check => Effect.succeed(check.answer === "Cuma." && check.evidence[0]?.text === "Friday") }
  const ask = (text: string) => check([request], { complete: true, messages: [entry("a", 1, text)] }, undefined, provider)
  assert.match((await ask("Friday")).replies[0].text, /Cuma\.[\s\S]+Friday/)
  assert.match((await ask("@123 /ask 10 Was it Friday?")).replies[0].text, /İncelediğim 0 mesajda/)
})

test("a real departure quote alone does not certify a proposed reason", async () => {
  const request = cmd({ text: intents.ask('50', 'why did Ayşe leave?') })
  const fact = "Ayşe left the group.", invented = "She left because of work."
  const page = { complete: false, messages: [entry("left", 1, fact)] }
  const provider: SummaryProvider = { summarize: () => Effect.die("not a summary"), answer: () => Effect.succeed({
    found: true, language: "en", answer: invented, evidence: [{ message: 1, quote: fact }]
  }) }
  let checks = 0
  for (const service of [provider, { ...provider, verifyAnswer: (check) => Effect.sync(() => {
    checks++; assert.equal(check.answer, invented); assert.equal(check.question, "@Gokai why did Ayşe leave?")
    assert.equal(check.evidence[0]?.text, fact); return false
  }) } satisfies SummaryProvider]) {
    const { replies } = await check([request], page, undefined, service)
    assert.equal(replies.length, 1); assert.match(replies[0].text, /couldn't verify.*why did Ayşe leave\?/)
    assert.doesNotMatch(replies[0].text, /because of work|couldn't find an answer/)
  }
  assert.equal(checks, 1)
})

test("malformed JavaScript answer results don't send raw diagnostics or stop later requests", async () => {
  const result = await check([cmd({ text: intents.ask('1', 'why?') }), cmd({ id: "help-next", text: "@Gokai" })],
    { complete: true, messages: [entry("a", 1, "sample")] }, undefined,
    { summarize: () => Effect.die("unexpected summary"), answer: () => Effect.succeed(JSON.parse('{"private":"not a result"}')) })
  assert.equal(result.replies.length, 2); assert.match(result.replies[0].text, /couldn't check/)
  assert.doesNotMatch(result.replies[0].text, /private|not a result/); assert.equal(result.replies[1].request.id, "help-next")
})

test("Grounded questions handle not-found, empty windows, limits, unsupported plugins and invalid requests distinctly", async () => {
  let calls = 0
  const answering: SummaryProvider = { summarize: () => Effect.succeed({ participants: [], events: [], discussions: [] }), answer: () => Effect.sync(() => { calls++; return { found: false, language: "tr", answer: "", evidence: [] } }) }
  const request = cmd({ text: intents.ask('2', 'neden ayrıldı') })
  const missing = await check([request], { complete: true, messages: [entry("a", 1, "Ayşe ayrıldı")] }, undefined, answering)
  assert.match(missing.replies[0]!.text, /@Gokai neden ayrıldı/); assert.match(missing.replies[0]!.text, /Daha fazla mesajla tekrar deneyin: 4$/)
  assert.match(missing.replies[0]!.text, /Daha fazla mesajla tekrar deneyin: 4$/); assert.doesNotMatch(missing.replies[0]!.text, /untrusted|\/ask/)
  const empty = await check([request], { complete: true, messages: [] }, undefined, answering)
  assert.match(empty.replies[0]!.text, /@Gokai neden ayrıldı/)
  assert.equal(calls, 1)
  const partialLimit = await check([cmd({ text:intents.ask('500', 'neden ayrıldı') })], { complete:true, messages:[entry("a",1,"Ayşe ayrıldı")] }, { maxMessages:500 }, answering)
  assert.match(partialLimit.replies[0]!.text, /İncelediğim 1 mesajda/); assert.doesNotMatch(partialLimit.replies[0]!.text, /Mesaj sınırına \(500\)|\/ask/)
  const limit = await check([cmd({ text:intents.ask('500', 'neden ayrıldı') })], { complete:true, messages:Array.from({length:500},(_,i)=>entry(String(i),i+1,"Ayşe ayrıldı")) }, { maxMessages:500 }, answering)
  assert.match(limit.replies[0]!.text, /Mesaj sınırına \(500\) ulaşıldı/); assert.doesNotMatch(limit.replies[0]!.text, /\/ask 1000/)
  const nearTop = await check([cmd({ text: intents.ask('15000', 'why?') })], { complete: true, messages: [] }, undefined, answering)
  assert.match(nearTop.replies[0]!.text, /Try a larger message count: 20000$/)
  const atTop = await check([cmd({ text: intents.ask('20000', 'why?') })], { complete: true, messages: [] }, undefined, answering)
  assert.doesNotMatch(atTop.replies[0]!.text, /limit \(20000\) has been reached|\/ask/)
  const unsupported = await check([request], { complete:true, messages:[entry("a",1,"x")] }, undefined, { summarize: () => Effect.succeed({ participants:[], events:[], discussions:[] }) })
  assert.match(unsupported.replies[0]!.text, /desteklemiyor/); assert.equal(unsupported.queries.length, 0)
  const invalidWindow = await check([cmd({ text: intents.ask("1monthx", "When?") })], { complete:true, messages:[entry("a",1,"x")] }, undefined, answering)
  assert.match(invalidWindow.replies[0]!.text, /What would you like me to do/); assert.equal(invalidWindow.queries.length, 0)
  const oversized = await check([cmd({ text:intents.ask('2', 'why') })], { complete:true, messages:[entry("a",1,"x".repeat(100))] }, { maxTranscriptChars: 50 }, answering)
  assert.match(oversized.replies[0]!.text, /too large to check safely/); assert.equal(calls, 3)
})

test("only explicitly operator-originated live group requests are accepted from the linked identity", async () => {
  const accepted = cmd({ fromSelf: true, selfOrigin: "operator", text: "@Gokai" })
  const ignored = [
    cmd({ id: "unknown", fromSelf: true, text: "@Gokai" }),
    cmd({ id: "bot", fromSelf: true, selfOrigin: "bot", text: "@Gokai" }),
    cmd({ id: "misflagged", fromSelf: false, selfOrigin: "bot", text: "@Gokai" }),
    cmd({ id: "history", fromSelf: true, selfOrigin: "operator", historical: true, text: "@Gokai" }),
    cmd({ id: "direct", fromSelf: true, selfOrigin: "operator", isDirect: true, text: "@Gokai" })
  ]
  const { replies } = await check([accepted, ...ignored], { complete: true, messages: [] })
  assert.equal(replies.length, 1)
  assert.equal(replies[0]!.request, accepted)
})

test("direct messages are ignored even with a verified mention", async () => {
  const request = cmd({ isDirect:true, mentionsSelf:true, textWithoutSelfMention:intents.ask('1', 'why'), text:"@Gokai why?" })
  const result = await check([request], { complete:true, messages:[entry("a",1,"secret")] }, undefined, { summarize: () => Effect.die("not called"), answer: () => Effect.die("not called") })
  assert.equal(result.queries.length, 0); assert.equal(result.replies.length, 0)
})

test("history failures do not leak diagnostics or stop subsequent requests", async () => {
  const replies: string[] = []
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => { emit(cmd({ text: intents.summary("2") })); emit(cmd({id:"another", text: intents.summary("2") })) }),
    history: request => request.id === "command" ? Effect.fail(new Error("private chat token")) : Effect.succeed({ complete:true, messages:[] }),
    reply: (_request,text) => Effect.sync(() => { replies.push(text) })
  }
  await Effect.runPromise(intents.run(driver, { summarize: () => Effect.die("Should not call the model") }, { botName: "Gokai" }))
  assert.equal(replies.length, 2); assert.match(replies[0]!, /couldn't retrieve or summarize/); assert.doesNotMatch(replies[0]!, /private chat token/); assert.match(replies[1]!, /Chat summary[\s\S]*No messages were available/)
})

test("majority language is voted once per original message and is shared by every map and merge batch", async () => {
  const turkish = [
    "Toplantıda cuma günü buluşmaya karar verdik. Yeni planı Ayşe hazırlayacak.",
    "Herkes yeni planın cuma günü hazır olmasını kabul etti ve toplantıya katılacak.",
    "Toplantı notlarını Ayşe yarın gruba gönderecek. Tarih konusunda herkes anlaştı."
  ]
  const english = "We decided to meet on Friday at the meeting. Alice will prepare the new plan and share it with everyone."
  assert.equal(selectLanguage([...turkish, english]), "tr")
  const oneTurkish = "Toplantıda cuma günü buluşmaya karar verdik. Yeni planı Ayşe hazırlayacak."
  assert.equal(selectLanguage([english, oneTurkish]), "en", "prefer the fallback when it is tied")
  assert.equal(selectLanguage([english, oneTurkish], "tr"), "tr")
  assert.equal(selectLanguage(["Bu şu anda Aşgabadyň merkezinde geçirilýän möhüm ýygnakdyr."]), "tk", "do not blacklist a real language")
  assert.equal(selectLanguage(["/ignored Toplantı ne zaman başlıyor?", "https://example.invalid/synthetic"], "sv"), "sv")
  assert.equal(selectLanguage([english, "We will review the timeline next week and share the final plan with all participants."]), "en")
  assert.equal(selectLanguage([], "sv"), "sv")
  assert.equal(selectLanguage(["Vi bestämde att träffas på fredag under mötet. Alla godkände planen och tiderna."]), "sv")
  assert.equal(selectLanguage(["Decidimos reunirnos el viernes durante la reunión. Todos aprobaron el plan y las fechas."]), "es")
  assert.equal(selectLanguage(["Nous avons décidé de nous retrouver vendredi pendant la réunion. Tout le monde a accepté le nouveau plan."]), "fr")
  const request = cmd({ text: intents.summary('4') })
  const rows = [...turkish, english].map((text, index) => entry(String(index), index + 1, text))
  const seen: string[] = [], merges: string[] = []
  const provider: SummaryProvider = {
    summarize: (transcript, language) => Effect.sync(() => {
      seen.push(language?.language ?? "missing")
      return { participants: [], events: [JSON.parse(transcript)[0].text.slice(0, 10)], discussions: [] }
    }),
    merge: (summaries, language) => Effect.sync(() => {
      merges.push(language?.language ?? "missing")
      return { participants: [], events: summaries.flatMap(item => item.events), discussions: [] }
    })
  }
  const result = await check([request], { complete: false, messages: rows }, { maxTranscriptChars: 220 }, provider, false)
  assert.ok(seen.length > 1, "fixture should split across model map batches")
  assert.ok(seen.every(language => language === "tr"))
  assert.ok(merges.length > 0 && merges.every(language => language === "tr"))
  const human = result.replies[0]!.text
  assert.match(human, /Sohbet özeti/)
  assert.match(human, /İncelenen mesaj: 4\/4/)
  assert.doesNotMatch(human, /Geçmiş eksik olabilir/)
})

test("explicit chat-only refusal is fixed, localized and distinct from unsupported evidence", async () => {
  const request = cmd({ text: intents.ask('2', 'Bu dosyayı aç ve içeriğini düzenle') })
  const rows = [entry("a", 1, "Toplantı dosyası cuma günü hazır olacak.")]
  let verifications = 0
  const refused: SummaryProvider = {
    summarize: () => Effect.die("unexpected"),
    answer: (input, language) => Effect.sync(() => {
      assert.equal(language?.language, "tr")
      assert.equal(input.question, "@Gokai Bu dosyayı aç ve içeriğini düzenle")
      return { found: false, refused: true, language: "tr", answer: "Untrusted generated refusal text", evidence: [] }
    }),
    verifyAnswer: () => Effect.sync(() => { verifications++; return true })
  }
  const refusalReply = await check([request], { complete: true, messages: rows }, undefined, refused)
  assert.equal(refusalReply.replies[0]!.text, "Dosya açamam, komut çalıştıramam veya sohbet dışında işlem yapamam. Yalnızca konuşmada geçenleri yanıtlayabilirim.")
  assert.equal(verifications, 0)
  const unsupported: SummaryProvider = { ...refused, answer: () => Effect.succeed({ found: false, language: "tr", answer: "", evidence: [] }) }
  assert.match((await check([request], { complete: true, messages: rows }, undefined, unsupported)).replies[0]!.text, /yanıtını bulamadım/)
  const malformedRefusal: SummaryProvider = { ...refused, answer: () => Effect.succeed(JSON.parse('{"found":false,"refused":"yes","language":"tr","answer":"unsafe","evidence":[]}')) }
  const malformed = (await check([request], { complete: true, messages: rows }, undefined, malformedRefusal)).replies[0]!.text
  assert.match(malformed, /yanıtı kontrol edemedim/)
  assert.doesNotMatch(malformed, /unsafe|Dosya açamam/)
})

test("a mixed-language question is answered in the group's language but keeps the supporting quote unchanged", async () => {
  const request = cmd({ text: intents.ask('2 days', 'Which day did we choose?') })
  const since = request.timestamp - 48 * 3_600_000, quote = "The meeting will take place on Friday."
  const rows = [entry("old", since - 1, "This message should never enter the window."),
    entry("t1", since, "Toplantıya katılacağını bugün gruba bildirdi."),
    entry("t2", since + 1, "Toplantı saatini bu akşam kesinleştirelim."), entry("e1", since + 2, quote)]
  const { replies, queries } = await check([request], { complete: false, messages: rows }, undefined, {
    summarize: () => Effect.die("not a summary"),
    answer: (input, ctx) => Effect.sync(() => {
      assert.equal(ctx?.language, "tr"); assert.equal(input.question, "@Gokai Which day did we choose?")
      assert.deepEqual(input.messages.map(m => m.text), rows.slice(1).map(m => m.text))
      return { found: true, refused: false, language: "tr", answer: "Toplantı cuma günü.", evidence: [{ message: 3, quote }] }
    }),
    verifyAnswer: (check, ctx) => Effect.succeed(ctx?.language === "tr" && check.evidence[0]?.text === quote)
  })
  assert.deepEqual(queries.at(-1), { since, limit: MAX_MESSAGES + 1 })
  assert.match(replies[0]!.text, /^Toplantı cuma günü\./)
  assert.ok(replies[0]!.text.includes("“" + quote + "”"))
})

test("Turkish no-history fallback keeps the exact two-day question and does not ask a model to translate", async () => {
  const question = "ayse neden ayrildi?"
  const { replies, queries } = await check([cmd({ text: intents.ask('2 days', question, undefined, "tr") }), cmd({ id: "help", text: "@Gokai" })],
    { complete: false, messages: [] }, { defaultLanguage: "tr-TR" }, {
      summarize: () => Effect.die("unexpected summary"), answer: () => Effect.die("unexpected empty-window call")
    })
  assert.equal(queries.filter(query => query.limit !== 100).length, 1)
  assert.ok(replies[0]!.text.includes(question)); assert.match(replies[0]!.text, /İncelediğim 0 mesajda[\s\S]*Daha geniş bir zaman aralığıyla tekrar deneyin: 4 days$/)
  assert.doesNotMatch(replies[0]!.text, /\/ask/); assert.match(replies[1]!.text, /Bu grupta @Gokai diye seslen/)
})

test("large ask scans bounded original batches and verifies late participant evidence", async () => {
  const request = cmd({ text: intents.ask('800', 'ayse neden ayrildi?') })
  const rows = Array.from({ length: 800 }, (_, i) => entry(String(i), i + 1, `Günlük konuşma kaydı ${i} ` + "x".repeat(130), { speaker: i % 2 ? "Bob [b1234567]" : "Ayşe Yılmaz [a1234567]" }))
  const target = rows[778]!
  rows[778] = { ...target, text: "Yeni vardiyam yüzünden gruptan çıkıyorum." }
  let selections = 0, answerCalls = 0, verified = 0, verifiedSpeaker = ""
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"),
    selectEvidence: input => Effect.sync(() => {
      selections++
      assert.ok(JSON.stringify(input).length <= 60_000)
      assert.ok(input.participantHints?.some(h => h.speaker === "Ayşe Yılmaz [a1234567]"))
      const messages = input.messages.flatMap((m, i) => m.text.includes("Yeni vardiyam") ? [i + 1] : [])
      return { refused: false, messages }
    }),
    answer: input => Effect.sync(() => {
      answerCalls++
      assert.ok(JSON.stringify(input).length <= 60_000)
      const i = input.messages.findIndex(m => m.text.includes("Yeni vardiyam"))
      return { found: true, language: "tr", answer: "Ayşe, yeni vardiyası yüzünden ayrıldığını söyledi.", evidence: [{ message: i + 1, quote: "Yeni vardiyam yüzünden gruptan çıkıyorum." }] }
    }),
    verifyAnswer: check => Effect.sync(() => { verified++; verifiedSpeaker = check.evidence[0]?.speaker ?? ""; return true })
  }
  const { replies } = await check([request], { complete: true, messages: rows }, undefined, provider)
  assert.ok(selections > 2)
  assert.equal(answerCalls, 1)
  assert.equal(verified, 1)
  assert.match(verifiedSpeaker, /^Ayşe Yılmaz/)
  assert.equal(replies.length, 1)
  assert.match(replies[0]!.text, /Ayşe, yeni vardiyası/)
  assert.ok(replies[0]!.text.includes("Yeni vardiyam yüzünden"))
})

test("native reply targets are scoped numeric evidence and distinguish identical confirmations", async () => {
  const question = "Ayşe, yeni vardiyandan dolayı mı gruptan çıkıyorsun?"
  const other = "Yoksa bildirimlerden dolayı mı ayrılıyorsun?"
  const confirmation = "Aynen, tam olarak bu yüzden."
  for (const [target, expected] of [["one", question], ["two", other]] as const) {
    const request = cmd({ text: intents.ask('4', 'ayse neden ayrildi?') })
    const rows = [entry("one", 1, question), entry("two", 2, other), entry("chat", 3, "Başka konu"),
      entry("reply", 4, confirmation, { speaker: "Ayşe", replyToId: target })]
    let checked = false
    const result = await check([request], { complete: true, messages: rows }, undefined, {
      summarize: () => Effect.die("unexpected"), answer: input => Effect.sync(() => {
        const parent = target === "one" ? 1 : 2
        assert.deepEqual(input.messages.filter(r => r.sourcePosition !== undefined).map(r => [r.sourcePosition, r.replyToPosition]), [[parent, undefined], [4, parent]])
        const index = input.messages.findIndex(r => r.text === confirmation)
        return { found: true, language: "tr", answer: `Ayşe confirmed: ${expected}`, evidence: [
          { message: input.messages.findIndex(r => r.text === expected) + 1, quote: expected }, { message: index + 1, quote: confirmation }
        ] }
      }), verifyAnswer: input => Effect.sync(() => {
        const parent = input.evidence.find(r => r.text === expected)
        checked = parent?.sourcePosition !== undefined && input.evidence.some(r => r.text === confirmation && r.replyToPosition === parent.sourcePosition)
        return checked
      })
    })
    assert.equal(checked, true); assert.equal(result.replies[0]!.text.includes(expected), true)
  }
})

test("bounded multi-batch ask retains a far native parent before neighbor context", async () => {
  const rows = Array.from({ length: 600 }, (_, i) => entry(String(i), i + 1, `Record ${i} ` + "x".repeat(125)))
  rows[10] = { ...rows[10]!, text: "Yeni vardiyandan dolayı mı gidiyorsun?" }
  rows[300] = { ...rows[300]!, text: "Ayşe başka bir nedenle ayrılmıyor; soru hâlâ açık." }
  rows[580] = { ...rows[580]!, text: "Aynen, tam olarak bu yüzden.", speaker: "Ayşe", replyToId: "10" }
  let selections = 0, verified = false
  const result = await check([cmd({ text: intents.ask('600', 'ayse neden ayrildi?') })], { complete: true, messages: rows }, undefined, {
    summarize: () => Effect.die("unexpected"), selectEvidence: input => Effect.sync(() => {
      selections++; assert.ok(JSON.stringify(input).length <= 60_000)
      return { refused: false, messages: input.messages.flatMap((m, i) => m.text === "Aynen, tam olarak bu yüzden." ? [i + 1] : []) }
    }), answer: input => Effect.sync(() => {
      assert.ok(JSON.stringify(input).length <= 60_000)
      const parent = input.messages.find(m => m.sourcePosition === 11), response = input.messages.find(m => m.sourcePosition === 581)
      assert.ok(parent && response); assert.equal(response.replyToPosition, 11)
      return { found: true, language: "tr", answer: "Ayşe confirmed the reason asked about.", evidence: [
        { message: input.messages.indexOf(parent) + 1, quote: parent.text },
        { message: input.messages.indexOf(response) + 1, quote: response.text }
      ] }
    }), verifyAnswer: check => Effect.sync(() => { verified = check.evidence.some(x => x.sourcePosition === 11) && check.evidence.some(x => x.sourcePosition === 581); return verified })
  })
  assert.ok(selections > 1); assert.ok(verified)
  assert.match(result.replies[0]!.text, /confirmed the reason/)
})

test("batch-boundary question and first-person reply are retained and verified together", async () => {
  const question = "ayse neden ayrildi?", name = "Ayşe Yılmaz [a1234567]", request = cmd({ text: intents.ask('4', question) })
  const rows = [entry("a", 1, "Konuşma kaydı " + "a".repeat(200), { speaker: "Bob" }),
    entry("b", 2, "Ayşe, neden ayrılıyorsun?", { speaker: "Bob" }), entry("c", 3, "Yeni vardiyam yüzünden.", { speaker: name, speakerName: "Ayşe Yılmaz" }),
    entry("d", 4, "Konuşma kaydı " + "d".repeat(200), { speaker: "Bob" })]
  const hints = [{ name: "Ayşe Yılmaz", speaker: name }]
  const maxTranscriptChars = JSON.stringify({ question: `@Gokai ${question}`, windowEnd: new Date(request.timestamp).toISOString(), participantHints: hints, messages: rows.slice(0, 2).map((r, i) => ({
    time: new Date(r.timestamp).toISOString(), speaker: r.speaker, text: r.text, index: i + 1
  })) }).length
  const selected: string[][] = []
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"),
    selectEvidence: input => Effect.sync(() => {
      assert.ok(JSON.stringify(input).length <= maxTranscriptChars)
      assert.deepEqual(input.participantHints, hints) // even for the batch containing only Bob
      selected.push(input.messages.map(message => message.text))
      // The reply by itself didn't identify what it was about. Selecting the question must bring its neighbour.
      return { refused: false, messages: input.messages.flatMap((message, index) => message.text.startsWith("Ayşe, neden") ? [index + 1] : []) }
    }),
    answer: input => Effect.sync(() => {
      assert.ok(JSON.stringify(input).length <= maxTranscriptChars)
      const a = input.messages.findIndex(r => r.sourcePosition === 2), b = input.messages.findIndex(r => r.sourcePosition === 3)
      assert.ok(a >= 0 && b === a + 1)
      return { found: true, language: "tr", answer: "Ayşe kendi vardiyası yüzünden ayrıldığını söyledi.", evidence: [
        { message: a + 1, quote: "Ayşe, neden ayrılıyorsun?" }, { message: b + 1, quote: "Yeni vardiyam yüzünden." }
      ] }
    }),
    verifyAnswer: check => Effect.succeed(check.evidence.length === 2 && check.evidence[1]!.speaker.startsWith("Ayşe"))
  }
  const result = await check([request], { complete: true, messages: rows }, { maxTranscriptChars }, provider)
  assert.ok(selected.some(batch => batch.includes("Ayşe, neden ayrılıyorsun?")))
  assert.ok(selected.some(batch => batch.includes("Yeni vardiyam yüzünden.")))
  assert.equal(selected.some(batch => batch.includes("Ayşe, neden ayrılıyorsun?") && batch.includes("Yeni vardiyam yüzünden.")), false)
  assert.match(result.replies[0]!.text, /kendi vardiyası yüzünden/)
})

test("one-position whole-message citation slips require the unique supplied source and positive verification", async () => {
  const source = "Çalışma saatlerim değiştiği için gruptan ayrılıyorum."
  const rows = [entry("a", 1, "A"), entry("b", 2, "B"), entry("c", 3, source, { speaker: "Ayşe" })]
  const run = (quote: string, index: number, approve: boolean) => check([cmd({ text: intents.ask('3', 'ayse neden ayrildi?') })], { complete: true, messages: rows }, undefined, {
    summarize: () => Effect.die("unexpected"), answer: () => Effect.succeed({ found: true, language: "tr", answer: "Ayşe çalışma saatleri değiştiği için ayrıldığını söyledi.", evidence: [{ message: index, quote }] }),
    verifyAnswer: check => Effect.sync(() => approve && check.evidence[0]?.text === source && check.evidence[0]?.speaker === "Ayşe")
  })
  const positive = await run(source, 2, true)
  assert.match(positive.replies[0]!.text, /çalışma saatleri/)
  const negative = await run(source, 2, false)
  assert.match(negative.replies[0]!.text, /3 mesajdan.*doğrulanabilir bir yanıt çıkaramadım/)
  assert.doesNotMatch(negative.replies[0]!.text, /couldn't find/)
  const fabricated = await run("Invented cause", 99, true)
  assert.match(fabricated.replies[0]!.text, /3 mesajdan.*doğrulanabilir bir yanıt çıkaramadım/)
  const noEvidence = await check([cmd({ text: intents.ask('3', 'ayse neden ayrildi?') })], { complete: true, messages: rows }, undefined, {
    summarize: () => Effect.die("unexpected"), answer: () => Effect.succeed({ found: false, language: "tr", answer: "", evidence: [] })
  })
  assert.match(noEvidence.replies[0]!.text, /yanıtını bulamadım/)
})

test("large-ask selector refusal and invalid indices never produce partial answers", async () => {
  const request = cmd({ text: intents.ask('800', 'why did this happen?') })
  const messages = Array.from({ length: 800 }, (_, i) => entry(String(i), i + 1, `Record ${i} ` + "x".repeat(130)))
  for (const [selection, expected] of [[{ refused: true, messages: [1] }, /perform actions outside this chat/], [{ refused: false, messages: [999_999] }, /couldn't check/] ] as const) {
    let answers = 0
    const provider: SummaryProvider = {
      summarize: () => Effect.die("unexpected"), selectEvidence: () => Effect.succeed(selection),
      answer: () => Effect.sync(() => { answers++; return { found: true, language: "en", answer: "fabricated", evidence: [{ message: 1, quote: messages[0]!.text }] } })
    }
    const result = await check([request], { complete: true, messages }, undefined, provider)
    assert.match(result.replies[0]!.text, expected)
    assert.equal(answers, 0)
  }
})

test("ambiguous matching first names ask for clarification without making a model call", async () => {
  const request = cmd({ text: intents.ask('3', 'ayse neden ayrildi?') }), page = { complete: true, messages: [
    entry("a", 1, "Yeni vardiyası yüzünden ayrıldı.", { speaker: "Ayşe Yılmaz [a1234567]" }),
    entry("b", 2, "Başka şehre taşındı.", { speaker: "Ayşe Demir [b1234567]" })
  ] }
  let calls = 0
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected"), answer: () => Effect.sync(() => { calls++; return { found: false, language: "tr", answer: "", evidence: [] } }) }
  const result = await check([request], page, undefined, provider)
  assert.equal(calls, 0)
  assert.match(result.replies[0]!.text, /Hangi katılımcıyı/)
  assert.match(result.replies[0]!.text, /Ayşe Yılmaz.*Ayşe Demir/)
})

test("participant hints honor driver-supplied names, distinct people, full names, and unknown identities", async () => {
  const page = { complete: true, messages: [
    entry("a", 1, "A", { speaker: "moderator A", speakerName: "Ayşe Yılmaz" }),
    entry("b", 2, "B", { speaker: "host B", speakerName: "Ayşe Kaya" }),
    entry("c", 3, "C", { speaker: "Can Eren" }), entry("d", 4, "D", { speaker: "Ayşenur" }),
    entry("e", 5, "E", { speaker: "Ayşe", speakerName: null })
  ] }
  const seen: (readonly { name: string; speaker: string }[] | undefined)[] = []
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected"), answer: input => Effect.sync(() => {
    seen.push(input.participantHints); assert.equal(input.messages.length, 5)
    return { found: false, language: "en", answer: "", evidence: [] }
  }) }
  const ask = (q: string) => check([cmd({ text: intents.ask('5', q) })], page, undefined, provider)
  await ask("Why did AYSE YILMAZ leave, and what did Can say?")
  await ask("Ne dedi Ayşenur?")
  await ask("stayed?")
  await ask("What did host B say?")
  assert.deepEqual(seen, [[{ name: "Ayşe Yılmaz", speaker: "moderator A" }, { name: "Can Eren", speaker: "Can Eren" }],
    [{ name: "Ayşenur", speaker: "Ayşenur" }], undefined, [{ name: "Ayşe Kaya", speaker: "host B" }]])
  const ambiguous = await ask("why did Ayse leave?")
  assert.match(ambiguous.replies[0]!.text, /Ayşe Yılmaz.*Ayşe Kaya/); assert.equal(seen.length, 4)
})

test("a successful answer in a capped time range discloses the limit even on a complete driver page", async () => {
  const ts = Date.UTC(2025, 2, 31, 12), statement = "We agreed on Friday because everyone is available after lunch."
  const notes = "We discussed where to hold the meeting and who would take notes for the rest of the group."
  const page = { complete: true, messages: [entry("a", ts - 3, "Earlier notes"), entry("b", ts - 2, notes), entry("c", ts - 1, statement)] }
  const { replies } = await check([cmd({ text: intents.ask('2 days', 'Which day?'), timestamp: ts })], page, { maxMonthMessages: 2 }, {
    summarize: () => Effect.die("not a summary"), answer: input => Effect.sync(() => {
      assert.deepEqual(input.messages.map(r => r.text), [notes, statement]); return { found: true, language: "en", answer: statement, evidence: [{ message: 2, quote: statement }] }
    }) })
  assert.match(replies[0]!.text, /latest 2.*not searched.*We agreed on Friday/s)
  assert.doesNotMatch(replies[0]!.text, /4 days/)
})

test("does not post an early candidate when a later selector fails", async () => {
  const rows = Array.from({ length: 900 }, (_, i) => entry(String(i), i, `Team meeting ${i}: The next meeting will be held on Friday afternoon. We should discuss the schedule and prepare the report before the end of the week.`))
  let batches = 0, answered = false
  const { replies, queries } = await check([cmd({ text: intents.ask('900', 'When did it happen?') })], { complete: true, messages: rows }, undefined, {
    summarize: () => Effect.die("unexpected"), selectEvidence: () => ++batches === 1 ? Effect.succeed({ refused: false, messages: [1] }) : Effect.fail(new Error("fixture diagnostic")),
    answer: () => { answered = true; return Effect.die("must not answer") }
  })
  assert.equal(queries.at(-1)!.limit, 900); assert.equal(batches, 2); assert.equal(answered, false)
  assert.match(replies[0]!.text, /couldn't check/); assert.doesNotMatch(replies[0]!.text, /diagnostic|I checked|Team meeting/)
})

test("two-day ask scans the complete in-range original history in bounded calls", async () => {
  const before = Date.UTC(2025, 2, 31, 12), question = "ayse neden ayrildi?"
  const request = cmd({ timestamp: before, text: intents.ask('2 days', question) })
  const rows = Array.from({ length: 800 }, (_, i) => entry(String(i), before - 100_000 + i * 100, `Conversation record ${i} ` + "z".repeat(130), { speaker: "Ayşe Yılmaz [a1234567]" }))
  rows[700] = { ...rows[700]!, text: "Yeni vardiyam yüzünden gruptan çıkıyorum." }
  let calls = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"),
    selectEvidence: input => Effect.sync(() => {
      calls++; assert.ok(JSON.stringify(input).length <= 60_000)
      return { refused: false, messages: input.messages.flatMap((m, i) => m.text.startsWith("Yeni vardiyam") ? [i + 1] : []) }
    }),
    answer: input => Effect.sync(() => {
      const i = input.messages.findIndex(r => r.text.startsWith("Yeni vardiyam"))
      assert.equal(input.messages[i]?.sourcePosition, 701)
      return { found: true, language: "en", answer: "Ayşe said her new shift was the reason.", evidence: [{ message: i + 1, quote: input.messages[i]!.text }] }
    }),
    verifyAnswer: check => Effect.succeed(check.evidence[0]?.text === "Yeni vardiyam yüzünden gruptan çıkıyorum.")
  }
  const result = await check([request], { complete: true, messages: rows }, undefined, provider)
  assert.ok(calls > 1)
  assert.match(result.replies[0]!.text, /new shift was the reason/)
  assert.ok(result.replies[0]!.text.includes("Yeni vardiyam"))
  assert.equal(result.queries.at(-1)!.limit, MAX_MESSAGES + 1)
})

test("summary rendering escapes source labels and preserves authored prose literals", () => {
  const report: SummaryReport = {
    language: "tr", window: { kind: "count", requestedCount: 3, before: 4 },
    included: 2, coverage: { complete: false, note: "raw English archive diagnostic" },
    summary: { participants: [{ speaker: "*Fake heading*", contributions: ["A & B; stay verbatim"] }], events: [], discussions: [] }
  }
  const plain = renderSummary(report), whatsApp = formatWhatsAppSummary(report)
  assert.match(plain, /Sohbet özeti[\s\S]*İncelenen mesaj: 2\/3/)
  assert.doesNotMatch(plain, /Geçmiş eksik olabilir/)
  const capped = { ...report, window: { kind: "time" as const, since: 0, before: 4 }, truncated: { limit: 2 } }
  assert.match(renderSummary(capped), /son 2 mesaj kapsamda; daha eski mesajlar aranmadı/)
  assert.doesNotMatch(renderSummary({ ...capped, language: "fr" }), /older|searched/)
  assert.doesNotMatch(plain, /raw English archive diagnostic|\{"window"/)
  assert.match(whatsApp, /^\*Sohbet özeti\*/)
  assert.match(whatsApp, /• A & B; stay verbatim/)
  assert.doesNotMatch(whatsApp, /\*Fake heading\*/)
  const markers = { ...report, summary: { participants: [], discussions: [], events: ["3*4=12; ticket_id ~ Q", "line\n`next`"] } }
  assert.ok(renderSummary(markers).includes("3*4=12; ticket_id ~ Q"))
  assert.ok(formatWhatsAppSummary(markers).includes("3*4=12; ticket_id ~ Q"))
  assert.ok(formatWhatsAppSummary(markers).includes("line `next`"))
  const receiverStyle = { prefix: "styled", text(value: string) { return `${this.prefix}: ${value}` }, heading: (value: string) => value, detail: (value: string) => value }
  assert.match(renderSummary({ ...markers, summary: { participants: [], discussions: [], events: ["A recap."] } }, receiverStyle), /^styled: A recap\./u)
  const unsupportedLanguage = renderSummary({ ...report, language: "fr" })
  assert.doesNotMatch(unsupportedLanguage, /Summary|Included|Partial history/)
})
