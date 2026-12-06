import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { answerQuestion, type AnswerInput, type TranscriptRecord } from "../src/core/evidence/questions.js"
import { questionWireInput } from "../src/core/evidence/question-context.js"
import { evidenceSample } from "../src/core/evidence/sample.js"

const window = { kind: "count" as const, max: 3_600 }
const rows: TranscriptRecord[] = Array.from({ length: 3_600 }, (_, i) => ({
  time: `2025-01-${String(Math.floor(i / 120) + 1).padStart(2, "0")}`, speaker: `Speaker ${i % 5}`,
  text: `Original exchange ${i + 1}: the reading group discussed a distinct item ${i + 1}.`,
  ...(i === 0 ? { sourcePosition: 1 } : {}), ...(i === 1 ? { sourcePosition: 2, replyToPosition: 1 } : {})
}))
const budget = 12_000
const answer = "The selected examples mention the reading group."
const start = async (service: Parameters<typeof answerQuestion>[0], messages = rows, dialogue?: AnswerInput["dialogue"]) => Effect.runPromise(answerQuestion(service, {
  question: "What did the group discuss?", windowEnd: "2025-02-01T00:00:00.000Z", requesterSenderHash: "a0b1c2d3", messages, ...(dialogue ? { dialogue } : {}),
  ...(service.windowReasoner && {windowScope:{window:{kind:"count" as const,count:window.max},end:"2025-02-01T00:00:00.000Z",available:messages.length,complete:true}})
}, window, budget, "en"))

const selector = (input: { readonly messages: readonly TranscriptRecord[] }) => Effect.succeed({ refused: false, messages: input.messages.map((_, i) => i + 1) })

test("only strict overflow gets spread whole-original sample, bounded numbered wire and same-scope independent review", async () => {
  let selectCalls = 0, answerCalls = 0, reviewCalls = 0
  let scopedPositions: number[] = []
  const dialogue = { latestUtterance: "What did the group discuss?", currentRequester: "Reader", currentRequesterSenderHash: "a0b1c2d3",
    turns: Array.from({ length: 4 }, (_, i) => ({ utterance: `Earlier question ${i}`, author: "Reader", reply: "older branch context ".repeat(90) })) }
  const result = await start({
    select: input => Effect.sync(() => { selectCalls++; return { refused: false, messages: input.messages.map((_, i) => i + 1) } }),
    answer: () => Effect.die("strict answer should not run"),
    answerExamples: input => Effect.sync(() => {
      answerCalls++
      const serialized = JSON.stringify(questionWireInput(input))
      assert.ok(serialized.length <= budget, `numbered sample JSON is bounded: ${serialized.length}`)
      assert.deepEqual(input.exampleScope, { scanned: rows.length, candidates: rows.length })
      assert.equal(input.requesterSenderHash, "a0b1c2d3"); assert.equal(input.windowEnd, "2025-02-01T00:00:00.000Z")
      assert.equal(input.dialogue?.latestUtterance, "What did the group discuss?")
      const sampled = input.messages
      scopedPositions = sampled.map(r => r.sourcePosition!)
      assert.ok(sampled.length > 2 && sampled.length < 100)
      assert.ok(scopedPositions[0]! < 50, "early source included")
      assert.ok(scopedPositions.at(-1)! > rows.length - 50, "late source included")
      assert.ok(scopedPositions.includes(1) && scopedPositions.includes(2), "native exchange is complete when parent selected")
      assert.deepEqual(scopedPositions, [...scopedPositions].sort((a, b) => a - b))
      assert.ok(sampled.every(r => rows[r.sourcePosition! - 1]!.text === r.text), "no clipped or invented originals")
      const first = sampled[0]!
      return { found: true, language: "en", answer, evidence: [{ message: 1, quote: first.text }] }
    }),
    review: check => Effect.sync(() => {
      reviewCalls++
      assert.ok(JSON.stringify(check).length <= budget, "verification payload bounded")
      assert.deepEqual(check.exampleScope, { scanned: rows.length, candidates: rows.length })
      assert.equal(check.requesterSenderHash, "a0b1c2d3"); assert.equal(check.windowEnd, "2025-02-01T00:00:00.000Z")
      assert.equal(check.dialogue?.latestUtterance, "What did the group discuss?")
      assert.deepEqual(check.evidence.map(e => e.sourcePosition), [scopedPositions[0]])
      assert.equal(check.evidence[0]!.text, rows[scopedPositions[0]! - 1]!.text)
      return { verdict: "answer", quotes: [] }
    })
  }, rows, dialogue)
  assert.ok(selectCalls > 1)
  assert.deepEqual([answerCalls, reviewCalls], [1, 1])
  assert.equal(result.followUp, "answer")
  assert.ok(result.text.startsWith(`I scanned ${rows.length} accessible messages; this answer uses examples from ${scopedPositions.length} selected messages, not an exhaustive comparison.`))
  assert.deepEqual(result.sourcePositions, [scopedPositions[0]])
})

test("a sampled repair retains its scope notice and source binding, but publishes checked prose rather than a quote", async () => {
  const narrower = "One selected exchange concerned a reading group."
  let checks = 0
  const result = await start({
    windowReasoner:{plan:()=>Effect.succeed("passages"),
      write:packet=>Effect.sync(()=>{assert.equal(packet.basis,"cited");assert.deepEqual(packet.messages,[rows[0]])
        assert.equal(packet.frame.scope.available,rows.length);return {status:"ok" as const,text:narrower}}),
      check:(packet,proposal)=>Effect.sync(()=>{checks++;return packet.messages?.length===1 && proposal===narrower})},
    select: selector, answer: () => Effect.die("strict answer should not run"),
    answerExamples: input => {
      const first = input.messages[0]!
      return Effect.succeed({ found: true, language: "en", answer, evidence: [{ message: 1, quote: first.text }] })
    },
    review: () => Effect.succeed({ verdict: "quotes", quotes: [1] })
  })
  assert.ok(result.text.startsWith(`I scanned ${rows.length} accessible messages;`))
  assert.equal(checks,1);assert.ok(result.text.endsWith(narrower));assert.doesNotMatch(result.text,/“Original exchange/)
  assert.deepEqual(result.sourcePositions, [1])
})

test("sample decline is same-window clarification; invalid claims, refusals and provider failure remain distinct", async () => {
  let calls = 0
  const declined = await start({
    select: selector, answer: () => Effect.die("unused"),
    answerExamples: () => Effect.sync(() => { calls++; return { found: false, language: "en", answer: "", evidence: [] } }),
    review: () => Effect.die("decline does not reach review")
  })
  assert.equal(calls, 1); assert.equal(declined.followUp, "clarification")
  assert.match(declined.text, /selected examples aren't enough/); assert.doesNotMatch(declined.text, /couldn't find|3,600 messages/)

  calls = 0
  const unsupported = await start({
    select: selector, answer: () => Effect.die("unused"),
    answerExamples: () => Effect.sync(() => { calls++; return { found: true, language: "en", answer, evidence: [{ message: 1, quote: "not a source" }] } }),
    review: () => Effect.die("unsupported evidence cannot reach review")
  })
  assert.equal(calls, 1); assert.equal(unsupported.followUp, null); assert.match(unsupported.text, /couldn't verify/); assert.doesNotMatch(unsupported.text, /selected examples mention/)

  calls = 0
  const refused = await start({
    select: selector, answer: () => Effect.die("unused"),
    answerExamples: () => Effect.sync(() => { calls++; return { found: false, refused: true, language: "en", answer: "", evidence: [] } }),
    review: () => Effect.die("refusal does not reach review")
  })
  assert.equal(calls, 1); assert.match(refused.text, /perform actions outside this chat/)

  calls = 0
  await assert.rejects(start({
    select: (input: AnswerInput) => Effect.sync(() => { calls++; if (calls > 1) throw new Error("late selector failure"); return { refused: false, messages: input.messages.map((_, i) => i + 1) } }),
    answer: () => Effect.die("unused"), answerExamples: () => { throw new Error("must not sample after failed batch") }, review: () => Effect.die("unused")
  }), /late selector failure/)
})

test("an oversized branch is compacted before budgeting examples; an oversized sibling need not hide a short native exchange", async () => {
  const rec = (text: string, extra?: Partial<TranscriptRecord>) => ({ text, time: "t", speaker: "S", ...extra })
  for (const branch of [true, false]) {
    const messages = branch ? Array.from({ length: 35 }, (_, i) => rec(`Original ${i} ` + "q".repeat(80))) :
      [rec("abc".repeat(100), { sourcePosition: 1 }), rec("x".repeat(500), { sourcePosition: 2, replyToPosition: 1 }),
        rec("A short related reply.", { sourcePosition: 3, replyToPosition: 1 })]
    const question = "Which exchanges stand out?", limit = branch ? 900 : 740
    const input = { question, messages, ...(branch && { previousReply: "z".repeat(900),
      dialogue: { turns: [{ utterance: "Earlier", author: "S", reply: "abc ".repeat(500) }], latestUtterance: question, currentRequester: "A" } }) }
    const result = await Effect.runPromise(answerQuestion({
      select: x => Effect.succeed({ refused: false, messages: x.messages.flatMap((m, i) => branch || m.sourcePosition === 1 ? [i + 1] : []) }),
      answer: () => Effect.die("strict union has no room"), answerExamples: x => Effect.sync(() => {
        assert.ok(JSON.stringify(questionWireInput(x)).length <= limit)
        if (!branch) assert.deepEqual(x.messages.map(m => m.sourcePosition), [1, 3])
        else assert.equal(x.dialogue?.latestUtterance, question)
        const last = x.messages.at(-1)!
        return { found: true, language: "en", answer: "One example stands out.", evidence: [{ message: x.messages.length, quote: last.text }] }
      }), review: x => Effect.sync(() => {
        assert.equal(x.exampleScope?.scanned, messages.length); assert.ok(JSON.stringify(x).length <= limit); return { verdict: "answer", quotes: [] }
      })
    }, input, window, limit, "en"))
    assert.equal(result.followUp, "answer"); assert.match(result.text, /One example stands out/)
  }
})

test("illustrations can keep a setup and rejoinder together even when nobody used native Reply", () => {
  const messages = Array.from({ length: 3600 }, (_, i) => ({ time: "t", speaker: i % 2 ? "B" : "A",
    text: i % 2 ? "The metronome has better attendance than our band." : "Who made it to every rehearsal this month?" }))
  const shown = evidenceSample(messages, new Set(messages.keys()), 110, 6500)!
  const positions = new Set(shown.map(m => m.sourcePosition))
  const pairs = shown.filter(m => m.speaker === "A" && positions.has(m.sourcePosition! + 1))
  assert.ok(pairs.some(m => m.sourcePosition! < 600) && pairs.some(m => m.sourcePosition! > 3000))
  assert.ok(shown.every(m => m.replyToPosition === undefined), "proximity is not proof of a native reply")
})

test("sample costs include real 1-based local labels (10/100), escape characters and the exact boundary", () => {
  for (const n of [10, 100]) {
    const messages = Array.from({length: n}, (_, i) => ({ time: "t", speaker: "S", text: `Line ${i} "quoted"\n\\`, sourcePosition: i + 1 }))
    const fields = { question: "examples?", exampleScope: { scanned: n, candidates: n } }
    const cost = (messages: readonly TranscriptRecord[]) => JSON.stringify(questionWireInput({ ...fields, messages })).length
    const candidates = new Set(messages.map((_, i) => i))
    assert.deepEqual(evidenceSample(messages, candidates, cost([]), cost(messages)), messages)
    const less = evidenceSample(messages, candidates, cost([]), cost(messages) - 1)!
    assert.ok(less.length < n && cost(less) <= cost(messages) - 1)
  }
})

test("legacy, missing reviewer, reference-only and declined capability never use the illustrative sampler", async () => {
  let sampled = 0, legacy = 0
  const legacyResult = await start({ answer: (input: AnswerInput) => Effect.sync(() => {
    legacy++; const record = input.messages[0]!
    return { found: true, language: "en", answer: record.text, evidence: [{ message: 1, quote: record.text }] }
  }), answerExamples: () => { sampled++; throw new Error("legacy fallback") } })
  assert.ok(legacy > 1); assert.equal(sampled, 0); assert.equal(legacyResult.followUp, "answer")

  const noReview = await start({ select: selector, answer: () => Effect.die("unused"),
    answerExamples: () => { sampled++; throw new Error("review required") } })
  assert.equal(sampled, 0); assert.equal(noReview.followUp, "clarification")

  const referenceOnly = await Effect.runPromise(answerQuestion({ select: selector, answer: input => Effect.sync(() => {
    const source = input.messages[0]!
    return { found: true, language: "en", answer: source.text, evidence: [{ message: 1, quote: source.text }] }
  }), answerExamples: () => { sampled++; throw new Error("reference-only") }, review: () => Effect.succeed({ verdict: "answer", quotes: [] }) },
  { question: "What was said?", messages: rows }, window, budget, "en", { referenceOnly: true, positions: [1] }))
  assert.equal(sampled, 0); assert.notEqual(referenceOnly.followUp, "clarification")
})
