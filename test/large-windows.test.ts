import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core.js"

const command = (text: string, timestamp = 10_000_000): ChatMessage => ({ chatId: "fixture", threadId: "fixture", id: "command", timestamp,
  speaker: "operator", text, fromSelf: false, isDirect: false, mentionsSelf: false, historical: false })
const row = (id: number, timestamp: number, text = `Synthetic record ${id}: the group reviewed the project plan.`): ChatMessage => ({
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
  await Effect.runPromise(runBot(driver, provider, options))
  return { replies, queries }
}

test("realistic 3,000-message summary batches all originals and merges within the scaled call budget", async () => {
  const messages = Array.from({ length: 3_000 }, (_, i) => row(i, i + 1))
  const mapped: string[] = []; let calls = 0
  const provider: SummaryProvider = {
    summarize: text => Effect.sync(() => {
      calls++; const records = JSON.parse(text) as { text: string }[]; mapped.push(...records.map(record => record.text))
      return { participants: [], events: [String(records.length)], discussions: [] }
    }),
    merge: summaries => Effect.sync(() => {
      calls++; return { participants: [], events: summaries.flatMap(summary => summary.events), discussions: [] }
    })
  }
  const result = await run(command("/summarize 3000"), messages, provider)
  assert.deepEqual(result.queries, [3_000])
  assert.equal(mapped.length, 3_000)
  assert.equal(new Set(mapped).size, 3_000)
  assert.ok(mapped.includes("Synthetic record 0: the group reviewed the project plan."))
  assert.ok(mapped.includes("Synthetic record 2999: the group reviewed the project plan."))
  assert.ok(calls >= 3 && calls <= 48)
  assert.equal(JSON.parse(result.replies[0]!).summary.events.reduce((sum: number, count: string) => sum + Number(count), 0), 3_000)
})

test("3,001 count requests do no history or model work; a 3,000-message ask verifies late evidence", async () => {
  let calls = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"),
    selectEvidence: input => Effect.sync(() => {
      calls++; return { refused: false, messages: input.messages.flatMap((message, index) => message.text.includes("late decision") ? [index + 1] : []) }
    }),
    answer: input => Effect.succeed({ found: true, language: "en", answer: "The late decision was Friday.",
      evidence: [{ message: input.messages.findIndex(message => message.text.includes("late decision")) + 1,
        quote: input.messages.find(message => message.text.includes("late decision"))!.text }] }),
    verifyAnswer: check => Effect.succeed(check.evidence.some(item => item.text.includes("late decision")))
  }
  const rows = Array.from({ length: 3_000 }, (_, i) => row(i, i + 1, i === 2_999 ? "The late decision: Friday." : `Routine discussion item ${i}.`))
  for (const request of [command("/ask 3001 why?"), command("/summarize 3001")]) {
    const invalid = await run(request, rows, provider)
    assert.deepEqual(invalid.queries, [])
    assert.match(invalid.replies[0]!, /Usage:/)
  }
  assert.equal(calls, 0)

  const answer = await run(command("/ask 3000 What was the late decision?"), rows, provider)
  assert.deepEqual(answer.queries, [3_000])
  assert.match(answer.replies[0]!, /late decision was Friday/)
  assert.match(answer.replies[0]!, /The late decision: Friday\./)
  assert.ok(calls > 1)
})

test("programmatic ceilings above 3,000 are rejected instead of silently widening a scan", async () => {
  const provider: SummaryProvider = { summarize: () => Effect.die("must not run") }
  await assert.rejects(run(command("/help"), [], provider, { maxMessages: 3_001 }), /Message limits.*3000/)
  await assert.rejects(run(command("/help"), [], provider, { maxMonthMessages: 3_001 }), /Message limits.*3000/)
})

test("dense rolling time windows admit at most 3,000 originals and disclose the excluded older sentinel", async () => {
  const end = 10_000_000
  const messages = Array.from({ length: 3_001 }, (_, i) => row(i, end - 3_001 + i, `Dense day message ${i}.`))
  let modelRows = 0
  const provider: SummaryProvider = {
    summarize: text => Effect.sync(() => {
      const records = JSON.parse(text) as { text: string }[]; modelRows += records.length
      return { participants: [], events: [String(records.length)], discussions: [] }
    }),
    merge: summaries => Effect.succeed({ participants: [], events: summaries.flatMap(summary => summary.events), discussions: [] })
  }
  const result = await run(command("/summarize 2 days", end), messages, provider)
  assert.deepEqual(result.queries, [3_001])
  assert.equal(modelRows, 3_000)
  const report = JSON.parse(result.replies[0]!)
  assert.equal(report.window.included, 3_000)
  assert.equal(report.summary.events.reduce((sum: number, count: string) => sum + Number(count), 0), 3_000)
  assert.equal(report.truncated.limit, 3_000)
  assert.equal(report.coverage.complete, false)
})
