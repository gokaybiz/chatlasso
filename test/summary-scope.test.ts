import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type HistoryQuery, type IntentPlan, type SummaryProvider, type SummaryReport } from "../src/core/bot.js"
import { decideSummaryScope } from "../src/core/summary/scope.js"

const day = (n: number) => Date.UTC(2025, 2, n)
const cutoff = day(7) + 12 * 3_600_000
const message = (id: string, text: string, extra?: Partial<ChatMessage>): ChatMessage => ({
  chatId: "room", threadId: "topic", id, text, timestamp: cutoff, sequence: 10, speaker: "Reader",
  historical: false, isDirect: false, fromSelf: false, mentionsSelf: false, ...extra
})
const reply = (id: string, parent: string, text: string, extra?: Partial<ChatMessage>) =>
  message(id, text, { timestamp: day(8), replyToId: "out:" + parent, ...extra })
const summary = (window: string | null): IntentPlan => ({ kind: "summary", window, text: null })
const missing = { missing: "scope" } as const

test("summary scopes require complete bounded arguments; UTC days round-trip and retain partial endpoints", () => {
  const decide = (s: string | null) => decideSummaryScope(s, 80, cutoff)
  assert.deepEqual(decide(null), { kind: "summary-needs-input", slot: missing })
  assert.deepEqual(decide("80"), { kind: "summary", window: { kind: "count", count: 80 } })
  assert.deepEqual(decide("2 weeks"), { kind: "summary", window: { kind: "time", amount: 2, unit: "weeks" } })
  const start = "2024-02-29", end = "2024-03-01"
  const range = { kind: "summary", window: { kind: "dates", since: Date.UTC(2024, 1, 29), until: Date.UTC(2024, 2, 2) } }
  assert.deepEqual(decide(start + ".." + end), range)
  const yearless = decideSummaryScope("--12-01..--12-03", 80, Date.UTC(2026, 11, 5, 12))
  assert.deepEqual(yearless, { kind: "summary", window: { kind: "dates", since: Date.UTC(2026, 11, 1), until: Date.UTC(2026, 11, 4) } })
  // Supplying a complete replacement is just as explicit while an endpoint is pending.
  assert.deepEqual(decideSummaryScope("--12-01..--12-03", 80, Date.UTC(2026, 11, 5), { missing: "end", start: "2026-11-15" }), yearless)
  for (const invalid of ["--12-06..--12-07", "--12-03..--12-01", "--02-29..--03-01", "--12-01..--13-01"]) {
    assert.equal(decideSummaryScope(invalid, 80, Date.UTC(2026, 11, 5, 12)), undefined, invalid)
  }
  const from = { missing: "end", start } as const, through = { missing: "start", end } as const
  assert.deepEqual(decide(start + ".."), { kind: "summary-needs-input", slot: from })
  assert.deepEqual(decide(".." + end), { kind: "summary-needs-input", slot: through })
  assert.deepEqual(decideSummaryScope(end, 80, cutoff, from), range)
  assert.deepEqual(decideSummaryScope(start, 80, cutoff, through), range)
  for (const bad of ["0", "81", "-1", "2 people", "1.5", "1week extra", "9000000000000000 years", "..",
    "2025-02-29..", "..2025-04-00", "2024-13-01..", "2025-03-08..", "..2025-03-08", "2025-03-03..2025-03-02",
    "2025-03-01..2025-03-03 extra", "2025-03-01..2025-03-03.."]) assert.equal(decide(bad), undefined, bad)
})

// Register actual prompt IDs at delivery. Enqueue even before the send returns to exercise success/failure rechecks.
async function exchange(options: {
  readonly root: ChatMessage
  readonly first: string | null
  readonly after?: Readonly<Record<string, readonly ChatMessage[]>>
  readonly stopAfter: string
  readonly plan?: (q: string, slot?: "scope" | "start" | "end") => IntentPlan
  readonly rows?: readonly ChatMessage[]
  readonly failAt?: string
  readonly textOnly?: true
  readonly timeLimit?: number
  readonly replyIdsGuaranteed?: true
  readonly firstText?: string | null
}) {
  const { root, first, after, stopAfter } = options
  const plans: [string, string | undefined][] = [], reads: { anchor: ChatMessage; query: HistoryQuery }[] = []
  const sent: { target: ChatMessage; text: string; reads: number; summaries: number }[] = [], inputs: string[][] = [], reports: SummaryReport[] = []
  let finish!: () => void
  const stopped = new Promise<void>(resolve => { finish = resolve })
  let emit!: (m: ChatMessage) => void
  const driver: ChatDriver = {
    ...(options.replyIdsGuaranteed ? { providesReplyIds: true } : {}),
    run: push => Effect.promise(async () => { emit = push; push(root); await stopped }),
    history: (anchor, query) => Effect.sync(() => { reads.push({ anchor, query }); return { complete: true, messages: options.rows ?? [] } }),
    formatSummary: report => { reports.push(report); return "The fixture summary." },
    reply: (target, text, register) => Effect.gen(function*() {
      sent.push({ target, text, reads: reads.length, summaries: inputs.length })
      if (!options.textOnly) register?.("out:" + target.id)
      for (const m of after?.[target.id] ?? []) emit(m)
      if (target.id === stopAfter) finish()
      if (target.id === options.failAt) return yield* Effect.fail(new Error("Fixture delivery failed"))
    }),
    memoryIdentity: () => { throw Error("Scope collection must not access note identity") }
  }
  const forbidden = () => Effect.die("Scope collection cannot invoke another operation")
  const provider: SummaryProvider = {
    planIntent: (q, _, slot) => Effect.sync(() => { plans.push([q, slot]); return plans.length === 1 ? { ...summary(first), text: options.firstText ?? null } : options.plan!(q, slot) }),
    summarize: input => Effect.sync(() => { inputs.push(JSON.parse(input).map((m: { text: string }) => m.text)); return { participants: [], events: ["A recap."], discussions: [] } }),
    answer: forbidden, answerGeneral: forbidden, pickMemories: forbidden
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", maxMonthMessages: options.timeLimit,
    memory: { list: forbidden, add: forbidden, forget: forbidden } }), { signal: AbortSignal.timeout(4_000) })
  return { sent, plans, reads, inputs, reports }
}

const root = message("root", "@Gokai Please summarize our conversation.")

test("a noisy unscoped summary can only send the approved Turkish native scope question", async () => {
  const result = await exchange({ root: message("root", "@Gokai bana bir ozet versene"), first: null, firstText: "son 80 mesaj", replyIdsGuaranteed: true, stopAfter: "root" })
  assert.deepEqual(result.sent.map(s => [s.text, s.reads, s.summaries]), [[
    "Tabii. Ne kadar geriye gideyim? Mesela “son iki gün” ya da “son 50 mesaj” diyebilirsin.", 0, 0
  ]])
  assert.deepEqual(result.reads, [])
  assert.deepEqual(result.inputs, [])
})

test("only a reply to the delivered scope prompt fills it, once, for the exact original anchor", async () => {
  const answer = reply("answer", "root", "80")
  const result = await exchange({ root, first: null, stopAfter: "answer", after: { root: [
    message("ambient", "80"), reply("copy", "untracked", "80"), reply("room", "root", "80", { chatId: "elsewhere" }),
    reply("thread", "root", "80", { threadId: "other" }), reply("past", "root", "80", { historical: true }),
    reply("echo", "root", "80", { fromSelf: true, selfOrigin: "bot" }), reply("slash", "root", "/summarize 80"),
    answer, answer, reply("second", "root", "2")
  ] }, rows: [message("early", "Earlier.", { timestamp: cutoff - 1 }), message("tie", "Before the request.", { sequence: 9 }),
    root, message("after", "Later.", { sequence: 11 }), answer] })
  assert.deepEqual(result.sent.map(s => [s.target.id, s.reads, s.summaries]), [["root", 0, 0], ["answer", 1, 1]])
  assert.match(result.sent[0]!.text, /how many recent messages/i)
  assert.match(result.sent[0]!.text, /@Gokai/)
  assert.equal(result.sent[1]!.target, answer)
  assert.equal(result.reads[0]!.anchor, root)
  assert.equal(result.reads[0]!.query.limit, 80)
  assert.deepEqual(result.plans, [["Please summarize our conversation.", undefined]])
  assert.deepEqual(result.inputs, [["Earlier.", "Before the request."]])
})

test("a natural partial date, invalid date and unrelated addressed task cannot widen or switch the pending summary", async () => {
  const last = reply("last", "unrelated", "2025-03-03"), known = "2025-03-01"
  const result = await exchange({ root, first: null, stopAfter: "last", after: {
    root: [reply("from", "root", "From March first, 2025.")], from: [reply("invalid", "from", "2025-02-30")],
    invalid: [reply("unrelated", "invalid", "@Gokai remember BLUE")], unrelated: [last] },
    plan: (q, slot) => { if (slot === "scope") return summary(known + "..")
      assert.equal(q, "remember BLUE"); assert.equal(slot, "end"); return { kind: "remember", window: null, text: "BLUE" } },
    rows: [message("before", "Too early.", { timestamp: day(1) - 1 }), message("first", "First.", { timestamp: day(1) }),
      message("last-in-range", "Last.", { timestamp: day(4) - 1 }), message("after", "Too late.", { timestamp: day(4) })] })
  assert.deepEqual(result.plans, [["Please summarize our conversation.", undefined], ["From March first, 2025.", "scope"], ["remember BLUE", "end"]])
  assert.deepEqual(result.sent.map(s => [s.target.id, s.reads, s.summaries]), [["root",0,0], ["from",0,0], ["invalid",0,0], ["unrelated",0,0], ["last",1,1]])
  for (const s of result.sent.slice(1, 4)) assert.match(s.text, /2025-03-01.*through which UTC date/)
  assert.equal(result.reads[0]!.anchor, root); assert.equal(result.sent.at(-1)!.target, last)
  assert.deepEqual(result.reads[0]!.query, { limit: 20_001, since: day(1), until: day(4) })
  assert.deepEqual(result.inputs, [["First.", "Last."]])
  assert.deepEqual(result.reports[0]!.window, { kind: "time", before: day(4), since: day(1) })
  assert.equal(result.reports[0]!.coverage.complete, false, "the driver returned rows past the explicit end")
})

test("a through-date asks only for the start; the original same-day cutoff and overflow sentinel still apply", async () => {
  const first = message("root", "@Gokai summarize up through March 7, 2025")
  const result = await exchange({ root: first, first: "..2025-03-07", stopAfter: "start", timeLimit: 2,
    after: { root: [reply("start", "root", "@Gokai 2025-03-07")] },
    rows: [message("1", "At midnight.", { timestamp: day(7) }), message("2", "Earlier.", { timestamp: cutoff - 1000 }),
      message("3", "Earlier sequence.", { sequence: 9 }), message("4", "Later sequence.", { sequence: 11 }),
      message("5", "Later time.", { timestamp: cutoff + 1 })] })
  assert.match(result.sent[0]!.text, /Ending on 2025-03-07.*first UTC date/)
  assert.deepEqual(result.reads.map(r => [r.anchor.id, r.query]), [["root", { since: day(7), until: day(8), limit: 3 }]])
  assert.deepEqual(result.inputs, [["Earlier.", "Earlier sequence."]])
  assert.deepEqual(result.reports[0]!.window, { kind: "time", since: day(7), before: cutoff })
  assert.deepEqual(result.reports[0]!.truncated, { limit: 2 })
  assert.equal(result.plans.length, 1)
})

test("ready calendar range runs without prompting; a pending partial can instead be completed with a rolling duration", async () => {
  const direct = await exchange({ root: message("root", "@Gokai recap March 1–3, 2025"), first: "2025-03-01..2025-03-03", stopAfter: "root" })
  assert.deepEqual(direct.sent.map(s => [s.target.id, s.reads]), [["root",1]])
  assert.deepEqual(direct.reads[0]!.query, { limit: 20_001, since: day(1), until: day(4) })
  const relative = await exchange({ root: message("root", "@Gokai recap from March 1, 2025"), first: "2025-03-01..", stopAfter: "week",
    after: { root: [reply("week", "root", "1 week")] } })
  assert.deepEqual(relative.reads[0]!.query, { limit: 20_001, since: cutoff - 7 * 86_400_000 })
  assert.equal(relative.plans.length, 1)
})

test("failed delivery, expiry during scope interpretation, and a missing native ID grant no continuation", async t => {
  const failed = await exchange({ root, first: null, stopAfter: "root", failAt: "root", after: { root: [reply("n", "root", "2")] } })
  assert.deepEqual([failed.reads.length, failed.sent.length], [0, 1])
  t.mock.timers.enable({ apis:["Date"], now: 1_000 })
  const expired = await exchange({ root, first: null, stopAfter: "root", after: { root: [reply("n", "root", "the last two, please")] },
    plan: () => { t.mock.timers.tick(30 * 60_000); return summary("2") } })
  assert.deepEqual([expired.plans.length, expired.reads.length, expired.sent.length], [2, 0, 1])
  const fresh = message("fresh", "@Gokai summarize the last two", { timestamp: day(8) })
  const fallback = await exchange({ root, first: null, stopAfter: "fresh", textOnly: true, plan: () => summary("2"),
    after: { root: [reply("fake", "root", "80"), message("ambient", "80"), fresh] } })
  assert.match(fallback.sent[0]!.text, /send @Gokai a new summary request/)
  assert.deepEqual(fallback.plans.map(p => p[1]), [undefined, undefined])
  assert.deepEqual(fallback.reads.map(r => r.anchor), [fresh])
  const unknownId = await exchange({ root, first: null, stopAfter: "root", replyIdsGuaranteed: true, textOnly: true,
    after: { root: [reply("untracked", "root", "80")] } })
  assert.deepEqual(unknownId.sent.map(send => [send.target.id, send.reads]), [["root", 0]])
  assert.deepEqual(unknownId.reads, [])
})
