import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { type AnswerVerification, type ChatDriver, type ChatMessage, type ExampleAnswerInput } from "../src/core/bot.js"
import { makeModelProvider } from "../src/core/model.js"
import type { TranscriptRecord } from "../src/core/evidence/questions.js"

const fx = intentFixture()

const end = Date.UTC(2026, 2, 31, 12), since = Date.UTC(2026, 1, 28, 12), count = 600, budget = 8_000
const msg = (id: string, timestamp: number, speaker: string, text: string, extra?: Partial<ChatMessage>): ChatMessage => ({
  chatId: "club", threadId: "rehearsal", id, timestamp, speaker, text, fromSelf: false, isDirect: false, historical: true, mentionsSelf: false, ...extra
})
const root = msg("root", end, "Mina", fx.ask("1 month", "Gruptaki bütün şakaların kesin bir sıralamasını verir misin?"), { historical: false })
const relax = msg("relax", end + 86_400_000, "Mina", "Kesin sıralama şart değil. Gördüklerinden birkaç örnek yeter.", { historical: false, replyToId: "sent-root" })
const revisit = msg("revisit", end + 86_401_000, "Mina", "O konuşmada hangi sözü kim söyledi?", { historical: false, replyToId: "sent-relax" })
const originals = Array.from({ length: count }, (_, i) => i % 2 === 0
  ? msg(`native-${i}`, since + i, "İpek", `Bugünkü provada en çok kim çalıştı? Prova notu ${i}.`, { senderHash: "aabb1122" })
  : msg(`native-${i}`, since + i, "Poyraz", `Metronom tabii, bir vuruş bile kaçırmadı! Prova notu ${i}.`, { replyToId: `native-${i-1}`, senderHash: "ccdd3344" }))
fx.chat(relax.text)
fx.chat(revisit.text)

test("a native reply accepting examples keeps the month, then a citation-only follow-up rebinds the two actual speakers", { timeout: 8000 }, async t => {
  const outside = [msg("old", since - 1, "X", "FORBIDDEN-OLD"), msg("late", end + 10, "X", "FORBIDDEN-LATE"),
    msg("room", since, "X", "FORBIDDEN-ROOM", { chatId: "another" }), msg("thread", since, "X", "FORBIDDEN-THREAD", { threadId: "else" })]
  const reads: string[] = [], sent: string[] = [], scans = [0, 0, 0], reviews: AnswerVerification[] = []
  let phase = 0, push: (m: ChatMessage) => void = () => {}, finish!: () => void
  const done = new Promise<void>(r => { finish = r })
  const driver: ChatDriver = {
    run: emit => Effect.promise(async () => { push = emit; emit(root); await done }),
    history: (request, q) => Effect.sync(() => {
      reads.push(request.id); assert.equal(request, root); assert.equal(q.since, since)
      return { complete: false, messages: [...outside, ...originals] }
    }),
    reply: (request, text, register) => Effect.sync(() => {
      assert.equal(request.id, ["root", "relax", "revisit"][phase]); assert.ok(register)
      sent.push(text); register(`sent-${request.id}`)
      if (++phase === 1) push(relax); else if (phase === 2) push(revisit); else finish()
    })
  }
  type Wire = Omit<ExampleAnswerInput, "messages" | "exampleScope"> & {
    messages: (TranscriptRecord & { index: number })[]; exampleScope?: ExampleAnswerInput["exampleScope"]
  }
  let pair: Wire["messages"] = [], finalCalls = 0, compared = 0
  const bad = /FORBIDDEN|native-\d+|sent-root|sent-relax/
  const provider = makeModelProvider(r => Effect.sync(() => {
    assert.ok(r.input.length <= budget); assert.doesNotMatch(r.input, bad)
    const d: Wire = JSON.parse(r.input)
    assert.equal(d.windowEnd, new Date(end).toISOString())
    if (r.operation === "selectEvidence") {
      assert.ok(phase < 2); scans[phase]! += d.messages.length
      assert.equal(d.exampleScope, undefined)
      return JSON.stringify({ refused: false, messages: d.messages.map(m => m.index) })
    }
    assert.equal(r.operation, "answer"); finalCalls++
    assert.match(r.instructions, /Voice for reader-facing prose: playful/)
    if (phase < 2) {
      assert.deepEqual(d.exampleScope, { scanned: count, candidates: count })
      assert.ok(d.messages.length < count); assert.match(r.instructions, /not an exhaustive or statistical sample/)
      if (!phase) return JSON.stringify({ refused: false, found: false, answer: "", language: "tr", evidence: [] })
      assert.equal(d.dialogue?.latestUtterance, relax.text); compared = d.messages.length
      const child = d.messages.find(m => (m.sourcePosition ?? 0) > count / 2 && m.replyToPosition && d.messages.some(p => p.sourcePosition === m.replyToPosition))
      assert.ok(child, "a later real exchange, not just early messages, was available to compare")
      pair = [d.messages.find(m => m.sourcePosition === child.replyToPosition)!, child]
    } else {
      assert.equal(d.exampleScope, undefined); assert.equal(d.dialogue?.latestUtterance, revisit.text)
      assert.deepEqual(d.messages.map(m => m.text), pair.map(m => m.text)); pair = d.messages
    }
    return JSON.stringify({ refused: false, found: true, language: "tr", answer: "İpek soruyor, Poyraz metronom esprisiyle karşılık veriyor.",
      evidence: pair.map(m => ({ message: m.index, quote: m.text })) })
  }), {
    generateAnswerReviewText: r => Effect.sync(() => {
      assert.ok(r.input.length <= budget); assert.doesNotMatch(r.input, bad); assert.doesNotMatch(r.instructions, /Voice for reader-facing prose/)
      const d: AnswerVerification = JSON.parse(r.input); reviews.push(d)
      assert.deepEqual(d.evidence.map(m => [m.speaker, m.senderHash, m.text]), pair.map(m => [m.speaker, m.senderHash, m.text]))
      assert.equal(d.evidence[1]!.replyToPosition, d.evidence[0]!.sourcePosition)
      if (phase === 1) assert.match(r.instructions, /Reject an unqualified ranking/)
      return '{"verdict":"answer","quotes":[]}'
    }), generateFollowUpText: r => Effect.sync(() => {
      assert.equal(r.operation, "planFollowUp"); assert.match(r.instructions, /accepts examples/); assert.doesNotMatch(r.input, bad)
      const d = JSON.parse(r.input); assert.equal(d.priorVerifiedSourcesAvailable, phase === 2)
      return JSON.stringify({ decision: { kind: phase === 1 ? "search" : "reuse", question: phase === 1 ? "Eldeki örneklerden bir şaka aktar." : null,
        answer: null, focus: null, top: null, topics: null } })
    })
  })
  await Effect.runPromise(fx.run(driver, provider, { defaultLanguage: "tr", mood: "playful", maxTranscriptChars: budget }), { signal: t.signal })
  assert.deepEqual(reads, ["root", "root", "relax", "root", "revisit", "root"]); assert.deepEqual(scans, [count, count, 0]); assert.equal(finalCalls, 3)
  assert.deepEqual(reviews.map(r => r.exampleScope), [{ scanned: count, candidates: count }, undefined])
  assert.doesNotMatch(sent[0]!, /bulamadım|metronom|\/ask 2 months/)
  assert.ok(sent[1]!.includes(String(count))); assert.ok(sent[1]!.includes(String(compared))); assert.match(sent[1]!, /örnek/i)
  for (const text of sent.slice(1)) {
    for (const m of pair) assert.ok(text.includes(`“${m.text}” (${m.speaker})`))
    assert.doesNotMatch(text, /aabb1122|ccdd3344|FORBIDDEN|native-/)
  }
})
