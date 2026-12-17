import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import { makeModelProvider } from "../src/core/model.js"
import { answerQuestion, type TranscriptRecord } from "../src/core/evidence/questions.js"
import { batchStarts, evidenceRecords, questionWireInput } from "../src/core/evidence/question-context.js"

const fx = intentFixture()

const row = (n: number, text: string, extra?: Partial<ChatMessage>): ChatMessage => ({ chatId: "club", threadId: "book", id: `native-${n}`,
  timestamp: n + 1, speaker: "Reader", text, fromSelf: false, isDirect: false, mentionsSelf: false, historical: true, ...extra })
const ask = async (rows: ChatMessage[], command: string, provider: SummaryProvider) => {
  const replies: string[] = []
  await Effect.runPromise(fx.run({ run: emit => Effect.sync(() => emit(row(1000, command, { historical: false }))),
    history: () => Effect.succeed({ messages: rows, complete: true }), reply: (_, text) => Effect.sync(() => { replies.push(text) }) }, provider))
  assert.equal(replies.length, 1); return replies[0]!
}

test("a late third-party account reaches the answer even if selection only finds the event or misses it altogether", async () => {
  const event = "Meral left the reading group.", account = "Meral told me the new venue is too far for her to walk, so she switched clubs."
  const rows = Array.from({ length: 900 }, (_, i) => row(i, `Library newsletter item ${i}. The catalog will remain available to readers throughout the weekend.`))
  rows[175] = row(175, event); rows[847] = row(847, account, { speaker: "Librarian" })
  const answer = "According to the librarian, the new venue was too far for Meral to walk."
  for (const selectEvent of [false, true]) {
    let scanned = 0, batches = 0, verified = 0
    const result = await ask(rows, fx.ask("900", "Why did Meral switch clubs?"), makeModelProvider(op => Effect.sync(() => {
      const d = JSON.parse(op.input)
      assert.equal(d.participantHints, undefined); assert.equal(op.input.includes("native-"), false)
      assert.ok(op.input.length <= 60_000, "wire input budget including local labels")
      if (op.operation === "verifyAnswer") {
        verified++; return JSON.stringify({ supported: d.answer === answer && d.evidence[0].text === account && d.evidence[0].speaker === "Librarian" })
      }
      const messages = d.messages as (TranscriptRecord & {index: number})[]
      assert.deepEqual(messages.map(m => m.index), messages.map((_, i) => i + 1))
      if (op.operation === "selectEvidence") {
        scanned += messages.length; batches++
        return JSON.stringify({ refused: false, messages: messages.filter(m => selectEvent && m.text === event).map(m => m.index) })
      }
      assert.equal(op.operation, "answer"); assert.ok(messages.length < 20, "bounded original excerpts instead of the full 900")
      const source = messages.find(m => m.text === account)
      assert.equal(source?.sourcePosition, 848)
      return JSON.stringify({ found: true, refused: false, language: "en", answer, evidence: [{ message: source!.index, quote: account }] })
    })))
    assert.ok(batches > 1, "multi-batch search"); assert.equal(scanned, 900); assert.equal(verified, 1)
    assert.equal(result, `${answer}\n“${account}” (Librarian)`)
  }
})

test("the grounded model packet attributes first-person facts to the linked speaker, not the reply author or requester", async () => {
  const received = "They called me yesterday", reply = "Did you answer?"
  const seen: string[] = []
  const generated = makeModelProvider(request => Effect.sync(() => {
    seen.push(request.operation)
    const input = JSON.parse(request.input) as { messages?: (TranscriptRecord & { index: number })[]; evidence?: (TranscriptRecord & { quote: string })[] }
    if (request.operation === "answer") {
      const messages = input.messages!
      assert.deepEqual(messages.map(row => [row.index, row.speaker, row.senderHash, row.text, row.replyToPosition]), [
        [1, "Sam", "aaaaaaaa", received, undefined], [2, "Sam", "bbbbbbbb", reply, 1]
      ])
      assert.match(request.instructions, /first-person words/)
      return JSON.stringify({ found: true, refused: false, language: "en", answer: "Sam received the call.", evidence: [{ message: 1, quote: received }] })
    }
    assert.equal(request.operation, "verifyAnswer")
    assert.equal(input.evidence?.length, 1)
    assert.deepEqual([input.evidence![0]!.speaker, input.evidence![0]!.senderHash, input.evidence![0]!.text, input.evidence![0]!.quote], ["Sam", "aaaaaaaa", received, received])
    return JSON.stringify({ supported: true })
  }))
  const answer = await Effect.runPromise(answerQuestion({
    select: input => Effect.succeed({ refused: false, messages: input.messages.map((_, i) => i + 1) }),
    answer: input => generated.answer!(input),
    verify: input => generated.verifyAnswer!(input)
  }, { question: "Who received the call?", requesterSenderHash: "cccccccc", messages: [
    { time: "t1", speaker: "Sam", senderHash: "aaaaaaaa", sourcePosition: 1, text: received },
    { time: "t2", speaker: "Sam", senderHash: "bbbbbbbb", sourcePosition: 2, replyToPosition: 1, text: reply }
  ] }, { kind: "count", max: 2 }, 12_000, "en"))
  assert.equal(answer.text, `Sam received the call.\n“${received}” (Sam)`)
  assert.deepEqual(seen, ["answer", "verifyAnswer"])
})

test("reply metadata cannot pull excluded originals into a count window", async () => {
  const excluded = [row(0, "outside the count"), row(1, "another chat", { chatId: "other" }), row(2, "another thread", { threadId: "other" }),
    row(3, "a DM", { isDirect: true }), row(4, "bot response", { fromSelf: true }), row(5, "/help")]
  const references = [...[0, 1, 2, 3, 4, 5, 12, 14].map((target, i) => row(6 + i, `reply ${i}`, { replyToId: `native-${target}` })), row(14, "later")]
  let calls = 0
  await ask([...excluded, ...references], fx.ask(String(references.length), "What happened?"), {
    summarize: () => Effect.die("unexpected"), answer: input => Effect.sync(() => {
      calls++; assert.deepEqual(input.messages.map(m => m.text), references.map(r => r.text))
      assert.equal(input.messages.some(m => m.replyToPosition !== undefined || m.sourcePosition !== undefined), false)
      return { found: false, language: "en", answer: "", evidence: [] }
    }) })
  assert.equal(calls, 1)
})

test("numbered batch planning matches escaped JSON at exact boundaries, and a required native reply cannot silently fall out", () => {
  const messages = Array.from({ length: 105 }, (_, i) => ({ time: "t", speaker: "R", text: `line ${i} \"\\\n` }))
  const input = { question: "Why?", messages, participantHints: [{ name: "N", speaker: "R" }] }
  const wireSize = (messages: readonly TranscriptRecord[]) => JSON.stringify(questionWireInput({ ...input, messages })).length
  const budget = wireSize(messages.slice(0, 10)), overhead = wireSize([])
  const starts = batchStarts(messages, overhead, budget)!
  assert.equal(starts[1], 10)
  for (const [i, start] of starts.entries()) assert.ok(wireSize(messages.slice(start, starts[i + 1])) <= budget, "serialized map fits")
  assert.equal(batchStarts(messages, overhead, budget - 1)?.[1], 9)
  const linked = [ { ...messages[0]!, sourcePosition: 1 }, { ...messages[1]!, sourcePosition: 2, replyToPosition: 1 } ]
  const linkedInput = { ...input, messages: linked }
  const clue = [{ ...messages[0]!, text: "Why?" }]
  assert.equal(evidenceRecords({ ...input, messages: clue }, new Set(), overhead, wireSize(clue)), undefined)
  for (const seed of [0, 1]) {
    assert.deepEqual(evidenceRecords(linkedInput, new Set([seed]), overhead, wireSize(linked)), linked)
    assert.equal(evidenceRecords(linkedInput, new Set([seed]), overhead, wireSize(linked) - 1), undefined)
  }
})

test("shrink old dialogue before rejecting selected originals or their verification for size", async () => {
  const latest = "What does this mean?", messages = Array.from({ length: 3 }, (_, i) => ({ time:"t", speaker:"R", text:String(i) + "a".repeat(500) }))
  const turn = { author:"R", utterance:"We were discussing a rehearsal.", reply:"The earlier reply. " + "b".repeat(440) }
  const input = { question:"What are the plans?\\nFollow-up: " + latest, previousReply:turn.reply,
    dialogue:{ latestUtterance:latest, currentRequester:"R", turns:[turn] }, messages }
  const budget = 2200
  let maps = 0, checks = 0
  const result = await Effect.runPromise(answerQuestion({
    select: x => Effect.sync(() => { maps++; assert.ok(JSON.stringify(questionWireInput(x)).length <= budget); return { refused:false, messages:x.messages.map((_, i) => i + 1) } }),
    answer: x => Effect.sync(() => {
      assert.deepEqual(x.messages.map(m => m.text), messages.map(m => m.text)); assert.ok(JSON.stringify(questionWireInput(x)).length <= budget)
      assert.equal(x.dialogue?.latestUtterance, latest); assert.match(x.dialogue.turns[0]!.reply, /earlier reply/)
      return { found:true, language:"en", answer:"A checked answer.", evidence: x.messages.map((m, i) => ({message:i + 1, quote:m.text.slice(0, 40)})) }
    }), verify: x => Effect.sync(() => { checks++; assert.ok(JSON.stringify(x).length <= budget); return x.dialogue?.latestUtterance === latest && x.evidence.length === 3 })
  }, input, { kind:"count", max:3 }, budget, "en"))
  assert.ok(maps > 1); assert.equal(checks, 1); assert.equal(result.followUp, "answer"); assert.deepEqual(result.sourcePositions, [1, 2, 3])
})

test("an index repair never bypasses verification, uniqueness, complete text, answer length or local bounds", async () => {
  const source = "I switched clubs after the library moved.", window = { kind: "count" as const, max: 3 }
  for (const variant of ["duplicate", "no verifier", "partial", "out of range", "overlong answer"]) {
    const messages = [variant === "duplicate" ? source : "Other news", "Nothing to add", source].map((text, i) => ({ text, speaker: `S${i}`, time: "t" }))
    let checks = 0
    const result = await Effect.runPromise(answerQuestion({answer: () => Effect.succeed({ found: true, language: "en",
      answer: variant === "overlong answer" ? "z".repeat(2001) : source,
      evidence: [{ message: variant === "out of range" ? 4 : 2, quote: variant === "partial" ? "library moved" : source }] }),
      ...(variant === "no verifier" ? {} : { verify: () => Effect.sync(() => { checks++; return true }) })
    }, { question: "Why?", messages }, window, 60_000, "en"))
    assert.match(result.text, /couldn't verify/, variant); assert.equal(result.text.includes(source), false, variant)
    assert.equal(result.followUp, null, variant); assert.equal(checks, 0, variant)
  }
})
