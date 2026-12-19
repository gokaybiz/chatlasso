import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"

const fx = intentFixture()

const top = 20_000
const command = (text: string, timestamp = 10_000_000): ChatMessage => ({ chatId: "fixture", threadId: "fixture", id: "command", timestamp,
  speaker: "operator", text, fromSelf: false, isDirect: false, mentionsSelf: false, historical: false })
const row = (id: number, timestamp: number, text: string): ChatMessage => ({
  chatId: "fixture", threadId: "fixture", id: `row-${id}`, timestamp, sequence: id, speaker: "Member", text,
  fromSelf: false, isDirect: false, mentionsSelf: false, historical: true
})
const run = async (request: ChatMessage, messages: ChatMessage[], provider: SummaryProvider, options: { maxMessages?: number; maxMonthMessages?: number } = {}) => {
  const replies: string[] = [], queries: number[] = []
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => emit(request)),
    history: (_request, query) => Effect.sync(() => { queries.push(query.limit); return { complete: true, messages } }),
    reply: (_request, text) => Effect.sync(() => { replies.push(text) }),
    formatSummary: report => JSON.stringify({ window: { included: report.included }, coverage: report.coverage, truncated: report.truncated, summary: report.summary })
  }
  await Effect.runPromise(fx.run(driver, provider, options))
  return { replies, queries }
}

test("20,000-message summary maps all originals in order, even when it needs more than 48 calls", async () => {
  const schedule = "09:00–09:30, 10:00–10:30, 11:00–11:30, 12:00–12:30, 13:00–13:30, 14:00–14:30, 15:00–15:30, 16:00–16:30"
  const messages = Array.from({ length: top }, (_, i) => row(i, i + 1, `${i}: ${schedule}`))
  let mapped = 0, calls = 0
  const provider: SummaryProvider = {
    summarize: text => Effect.sync(() => {
      calls++; assert.ok(text.length <= 60_000, "map input limit")
      const records = JSON.parse(text) as { text: string }[]
      for (const record of records) assert.equal(record.text, messages[mapped++]!.text)
      return { participants: [], events: [String(records.length)], discussions: [] }
    }),
    merge: summaries => Effect.sync(() => {
      calls++; assert.ok(JSON.stringify(summaries).length <= 60_000, "merge input limit")
      return { participants: [], events: summaries.flatMap(summary => summary.events), discussions: [] }
    })
  }
  const result = await run(command(fx.summary("20000")), messages, provider)
  assert.deepEqual(result.queries, [top]); assert.equal(result.replies.length, 1); assert.equal(mapped, top)
  assert.ok(calls > 48 && calls <= 320, `expected a bounded large job, got ${calls} calls`)
  assert.equal(JSON.parse(result.replies[0]!).summary.events.reduce((sum: number, count: string) => sum + Number(count), 0), top)
})

test("20,001 count requests do no work; count and time asks search only the newest 20,000 originals", async () => {
  const decision = "The late decision: Friday."
  const rows = Array.from({ length: top + 1 }, (_, i) => row(i, i + 1, i === top ? decision : `#${i}`))
  let scanned = 0, batches = 0, verified = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"),
    selectEvidence: input => Effect.sync(() => {
      batches++
      for (const message of input.messages) assert.equal(message.text, rows[++scanned]!.text)
      return { refused: false, messages: input.messages.flatMap((m, i) => m.text === decision ? [i + 1] : []) }
    }),
    answer: input => Effect.succeed({ found: true, language: "en", answer: "The late decision was Friday.",
      evidence: [{ message: input.messages.findIndex(m => m.text === decision) + 1, quote: decision }] }),
    verifyAnswer: check => Effect.sync(() => { verified++; return check.evidence[0]?.text === decision })
  }
  for (const request of [command(fx.ask("20001", "why?")), command(fx.summary("20001"))]) {
    const invalid = await run(request, rows, provider)
    assert.deepEqual(invalid.queries, [])
    assert.match(invalid.replies[0]!, /What would you like me to do|Biraz açar mısın/i)
  }
  assert.equal(batches, 0); assert.equal(verified, 0)
  for (const window of ["20000", "2 days"]) {
    scanned = 0; batches = 0; verified = 0
    const answer = await run(command(fx.ask(window, "What was the late decision?")), rows, provider)
    assert.deepEqual(answer.queries, [100, window === "20000" ? top : top + 1])
    assert.equal(scanned, top); assert.ok(batches > 1, "scanned all batches"); assert.equal(verified, 1)
    assert.equal(answer.replies.length, 1); assert.match(answer.replies[0]!, /late decision was Friday/)
    assert.match(answer.replies[0]!, /The late decision: Friday\./)
    if (window === "2 days") assert.match(answer.replies[0]!, /20000/)
  }
})

test("programmatic ceilings above 20,000 are rejected instead of silently widening a scan", async () => {
  const provider: SummaryProvider = { summarize: () => Effect.die("must not run") }
  await assert.rejects(run(command("/help"), [], provider, { maxMessages: top + 1 }), /Message limits.*20000/)
  await assert.rejects(run(command("/help"), [], provider, { maxMonthMessages: top + 1 }), /Message limits.*20000/)
})

test("dense rolling summaries disclose the cap and never expose the older overflow row", async () => {
  const end = 10_000_000
  const messages = Array.from({ length: top + 1 }, (_, i) => row(i, end - (top + 1) + i, String(i)))
  let modelRows = 0
  const provider: SummaryProvider = {
    summarize: text => Effect.sync(() => {
      const records = JSON.parse(text) as { text: string }[]
      for (const r of records) assert.equal(r.text, String(++modelRows))
      return { participants: [], events: [String(records.length)], discussions: [] }
    }),
    merge: summaries => Effect.succeed({ participants: [], events: summaries.flatMap(summary => summary.events), discussions: [] })
  }
  const result = await run(command(fx.summary("2 days"), end), messages, provider)
  assert.deepEqual(result.queries, [top + 1]); assert.equal(modelRows, top)
  const report = JSON.parse(result.replies[0]!)
  assert.equal(report.window.included, top)
  assert.equal(report.summary.events.reduce((sum: number, count: string) => sum + Number(count), 0), top)
  assert.equal(report.truncated.limit, top)
  assert.equal(report.coverage.complete, false)
})
