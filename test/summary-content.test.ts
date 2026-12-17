import { intentClockContext } from "../src/core/conversation/windows.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type HistoryQuery, type Summary, type SummaryProvider } from "../src/core/bot.js"
import { makeModelProvider, type GenerateText, type ModelRequest } from "../src/core/model.js"
import type { TranscriptRecord } from "../src/core/evidence/questions.js"
import { hasSummaryContent } from "../src/core/summary/content.js"
import { summarizeRecords } from "../src/core/summary/batches.js"
import { formatWhatsAppSummary } from "../src/adapters/msgplatforms/whatsapp/format.js"

const empty: Summary = { participants: [], discussions: [], events: [] }
const content = (s: string): Summary => ({ ...empty, events: [s] })
const labelOnly: Summary = { events: ["•", "\u200b\u3164"], participants: [{ speaker: "Ana", contributions: [" \t"] }],
  discussions: [{ topic: "Program", points: [], agreement: "\u202e\n", disagreementOrUncertainty: "—" }] }

test("only body fields count; a point needs neither a made-up topic label nor a minimum length", () => {
  assert.ok(!hasSummaryContent(empty)); assert.ok(!hasSummaryContent(labelOnly))
  assert.throws(() => formatWhatsAppSummary({ summary: labelOnly, language: "tr", included: 183, window: { kind: "count", requestedCount: 183, before: 9 },
    coverage: { complete: false, note: "" } }), /without summary content/)
  const topic = { topic: "", points: [], agreement: "", disagreementOrUncertainty: "" }
  const cases: [Summary, string][] = [
    [content("🇹🇷"), "🇹🇷"], [{ ...empty, participants: [{ speaker: "", contributions: ["OK"] }] }, "OK"],
    [{ ...empty, discussions: [{ ...topic, points: ["延期"] }] }, "延期"],
    [{ ...empty, discussions: [{ ...topic, agreement: "Cuma" }] }, "Cuma"],
    [{ ...empty, discussions: [{ ...topic, disagreementOrUncertainty: "Saat belirsiz" }] }, "Saat belirsiz"]
  ]
  for (const [summary, body] of cases) {
    assert.ok(hasSummaryContent(summary))
    const output = formatWhatsAppSummary({ summary, language: "tr", included: 1,
      window: { kind: "count", requestedCount: 1, before: 9 }, coverage: { complete: true, note: "" } })
    assert.ok(output.includes(body)); assert.ok(!output.includes("\n**\n"))
  }
})

const day = (n: number) => Date.UTC(2026, 11, n)
const make = (id: string, text: string, timestamp: number, extra?: Partial<ChatMessage>): ChatMessage => ({
  chatId: "fixture-room", threadId: "fixture-thread", id, speaker: "Deniz", text, timestamp,
  isDirect: false, fromSelf: false, historical: true, mentionsSelf: false, ...extra
})
const root = make("root", "@Gokai bana bir ozet versene", day(5) + 43_200_000, { historical: false })
const follow = make("scope", "1 dec to 3 dec", root.timestamp + 120_000, { historical: false, replyToId: "out-root" })
const statements = new Map([[2, "Toplantı ilk olarak cumartesi için planlandı."], [63, "Sunum dosyasını hepimiz birlikte kontrol ettik."],
  [104, "Yeni salon için *duyuru* hazırlandı."], [182, "Son karar: toplantı pazar gününe alındı."]])
const rows = Array.from({ length: 183 }, (_, i) => make(`m${i}`, statements.get(i) ?? "👍", day(1) + i * 1000, { senderHash: "deadbeef" }))
const outside = make("later", "NEVER_INCLUDE", day(4))

// Only the two semantic plan decisions and writer output are test doubles. Exercise the real core,
// prompt/JSON decoder, original-scope read, native-prompt continuation and WhatsApp presentation.
async function calendar(answer: GenerateText, originals: readonly ChatMessage[] = rows) {
  const writes: ModelRequest[] = [], plans: string[] = [], reads: HistoryQuery[] = [], sends: { to: string; text: string }[] = []
  let emit!: (m: ChatMessage) => void, finish!: () => void
  const stopped = new Promise<void>(resolve => { finish = resolve })
  const driver: ChatDriver = {
    providesReplyIds: true,
    run: push => Effect.promise(async () => { emit = push; push(root); await stopped }),
    history: (anchor, query) => Effect.sync(() => {
      assert.equal(anchor, root); reads.push(query)
      return { complete: false, messages: [outside, ...originals] }
    }),
    formatSummary: formatWhatsAppSummary,
    reply: (target, text, register) => Effect.sync(() => {
      sends.push({ to: target.id, text })
      if (target === root) { assert.equal(reads.length + writes.length, 0); register?.("out-root"); emit(follow) }
      else { assert.equal(target, follow); finish() }
    })
  }
  const provider = makeModelProvider(r => { writes.push(r); return answer(r) }, { generateIntentText: r => Effect.sync(() => {
    plans.push(r.input)
    return JSON.stringify({ kind: "summary", window: plans.length === 1 ? null : "--12-01..--12-03", text: null })
  }) })
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", mood: "playful", defaultLanguage: "tr" }), { signal: AbortSignal.timeout(5_000) })
  assert.deepEqual(plans.map(s => JSON.parse(s)), [{ utterance: "bana bir ozet versene", clock: intentClockContext(root.timestamp) }, { utterance: follow.text, missingSummaryArgument: "scope", clock: intentClockContext(root.timestamp) }])
  assert.deepEqual(reads, [{ limit: 20_001, since: day(1), until: day(4) }]); assert.deepEqual(sends.map(s => s.to), ["root", "scope"])
  for (const w of writes) {
    assert.equal(w.operation, "summarize")
    assert.deepEqual(JSON.parse(w.input), originals.map(r => ({ time: new Date(r.timestamp).toISOString(), speaker: r.speaker, senderHash: r.senderHash, text: r.text })))
  }
  return { writes, text: sends[1]!.text }
}
const json = (s: Summary) => Effect.succeed(JSON.stringify(s))

test("local intervals filter originals at the request instant, including a pending scope and a configured cap", async () => {
  const since = root.timestamp - 3_600_000
  for (const pending of [false, true]) {
    const until = pending ? root.timestamp : since + 1_800_000
    const cap = pending ? 15 : 30
    const originals = Array.from({ length: 20 }, (_, i) => make(`local-${i}`, `Entry ${i}`, since + i * 1000))
    const request = { ...root, text: pending ? "@Gokai summarize" : "Please Gokai summarize the earlier period" }
    const clarification = { ...follow, text: "From the start of the session until then" }
    const range = `${intentClockContext(since)!.local}..${pending ? "now" : intentClockContext(until)!.local}`
    const queries: HistoryQuery[] = [], outputs: string[] = [], inputs: string[] = []
    let emit!: (m: ChatMessage) => void, finish!: () => void
    const stopped = new Promise<void>(resolve => { finish = resolve })
    const driver: ChatDriver = {
      providesReplyIds: true,
      run: push => Effect.promise(async () => { emit = push; push(request); await stopped }),
      history: (_, query) => Effect.sync(() => {
        queries.push(query)
        return { complete: true, messages: [make("early", "excluded", since - 1), ...originals, make("end", "excluded", until)] }
      }),
      formatSummary: formatWhatsAppSummary,
      reply: (target, text, register) => Effect.sync(() => {
        outputs.push(text)
        if (pending && target === request) { register?.("out-root"); emit(clarification) } else finish()
      })
    }
    const provider = makeModelProvider(r => {
      inputs.push(...JSON.parse(r.input).map((row: { text: string }) => row.text))
      return json(content("The team recorded its progress."))
    }, { generateIntentText: r => Effect.sync(() => {
      assert.deepEqual(JSON.parse(r.input).clock, intentClockContext(root.timestamp))
      return JSON.stringify({ kind: "summary", window: pending && !outputs.length ? null : range, text: null })
    }) })
    await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", maxMonthMessages: cap }), { signal: AbortSignal.timeout(5000) })
    assert.deepEqual(queries, [{ limit: cap + 1, since, until }])
    assert.deepEqual(inputs, originals.slice(-cap).map(row => row.text))
    assert.ok(outputs.at(-1)?.includes(new Date(until).toISOString()))
  }
})

const paragraph = "Grup sunum dosyasını birlikte gözden geçirdi ve yeni salonun duyurusunu hazırladı. Başta cumartesi için düşünülen toplantı pazara alındı."
const delivered = paragraph + "\n_İncelenen mesaj: 183 · 2026-12-01T00:00:00.000Z → 2026-12-04T00:00:00.000Z_"

test("183 synthetic originals: the ordinary first pass delivers the writer’s paragraph before the calendar scope", async () => {
  const { writes, text } = await calendar(() => json(content(paragraph)))
  assert.equal(writes.length, 1)
  const [request] = writes
  assert.match(request!.instructions, /one short, connected catch-up paragraph/)
  assert.match(request!.instructions, /ISO language tag: tr/)
  assert.doesNotMatch(request!.instructions, /prior structured answer/)
  assert.partialDeepStrictEqual(request!.schema, { properties: {
    participants: { type: "array", maxItems: 0 }, events: { type: "array", minItems: 1, maxItems: 1 }, discussions: { type: "array", maxItems: 0 }
  } })
  assert.equal(text, delivered)
})

test("paragraph rendering keeps literal text, scope and the truncation warning in that order", () => {
  const output = formatWhatsAppSummary({ summary: content("Yeni *salon* için\nduyuru hazır."), language: "tr", included: 2,
    window: { kind: "time", since: day(1), before: day(4) }, coverage: { complete: false, note: "internal" }, truncated: { limit: 2 } })
  assert.deepEqual(output.split("\n"), ["Yeni *salon* için duyuru hazır.", "_İncelenen mesaj: 2 · 2026-12-01T00:00:00.000Z → 2026-12-04T00:00:00.000Z_",
    "_Bu aralıktaki son 2 mesaj kapsamda; daha eski mesajlar aranmadı._"])
})

test("a blank draft is repaired on identical evidence and only the corrected paragraph is delivered", async () => {
  let calls = 0
  const { writes, text } = await calendar(() => json(++calls === 1 ? empty : content(paragraph)))
  assert.equal(writes.length, 2); assert.equal(writes[1]!.input, writes[0]!.input); assert.equal(writes[1]!.schema, writes[0]!.schema)
  assert.doesNotMatch(writes[0]!.instructions, /prior structured answer/); assert.match(writes[1]!.instructions, /prior structured answer/)
  assert.match(writes[1]!.instructions, /ISO language tag: tr/)
  assert.doesNotMatch(writes[1]!.instructions, /NEVER_INCLUDE|toplantı pazar/u)
  assert.equal(text, delivered)
})

test("calendar window of 183: persistent empty, invalid, or failed repair returns a truthful no-body notice", async () => {
  for (const second of [json(labelOnly), Effect.fail(new Error("private repair diagnostic")), Effect.succeed("{}")]) {
    let calls = 0
    const { writes, text } = await calendar(() => ++calls === 1 ? json(empty) : second)
    assert.equal(writes.length, 2); assert.equal(writes[0]!.input, writes[1]!.input)
    assert.equal(text, "Mesajları okudum, ama bu sefer bir özet yazamadım.")
  }
})

test("true empty history and initial provider errors stay distinct from body repair", async () => {
  const none = await calendar(() => Effect.die("no history"), [])
  assert.equal(none.writes.length, 0); assert.match(none.text, /incelenecek mesaj yok/)
  const failed = await calendar(() => Effect.fail(new Error("private configuration")))
  assert.equal(failed.writes.length, 1); assert.doesNotMatch(failed.text, /private configuration|Sohbetten alıntılar/); assert.match(failed.text, /özetleyemedim/)
})

const batchRows = (n: number): TranscriptRecord[] => Array.from({ length: n }, (_, i) => ({
  time: new Date(day(1) + i).toISOString(), speaker: "Ana", text: `Original statement ${i + 1}; ` + "x".repeat(620)
}))
const run = (rs: TranscriptRecord[], provider: SummaryProvider) => Effect.runPromise(summarizeRecords(rs, provider, 1000))

test("blank final synthesis reuses the same merge inputs once; initial maps are not regenerated", async () => {
  const requests: ModelRequest[] = [], rs = batchRows(3)
  const provider = makeModelProvider(r => { requests.push(r); return json(r.operation === "summarize" ? content("one point") : requests.length === 4 ? empty : content("Combined point")) })
  assert.deepEqual(await run(rs, provider), content("Combined point"))
  assert.deepEqual(requests.map(r => r.operation), ["summarize", "summarize", "summarize", "merge", "merge"])
  assert.equal(requests[3]!.input, requests[4]!.input); assert.match(requests[4]!.instructions, /prior structured answer/)
})

test("only one correction across maps and merge; persistent blank content returns no-body", async () => {
  const rs = batchRows(3), marks: (string | undefined)[] = [], wires: string[] = []
  const got = await run(rs, { summarize: (s, _, mark) => { marks.push(mark); wires.push(s); return Effect.succeed(mark ? content("fixed map") : empty) },
    merge: () => Effect.die("never combine a partial map") })
  assert.deepEqual(marks, [undefined, "repair-empty", undefined]); assert.equal(wires[0], wires[1]); assert.notEqual(wires[1], wires[2])
  assert.equal(got, null)
})

test("at the 16-call ceiling blank maps and blank merges cannot take a reserved call", async () => {
  const rs = batchRows(15)
  for (const blankMap of [false, true]) {
    const ops: string[] = []
    const got = await run(rs, { summarize: (_, _ctx, flag) => { assert.equal(flag, undefined); ops.push("map"); return Effect.succeed(blankMap ? empty : content("point")) },
      merge: (_, _ctx, flag) => { assert.equal(flag, undefined); ops.push("merge"); return Effect.succeed(empty) } })
    assert.equal(ops.length, blankMap ? 1 : 16); assert.equal(got, null)
  }
})

test("a correction cannot make a window too large just by using a necessary synthesis slot", async () => {
  const rs = batchRows(12), marks: (string | undefined)[] = [], long = content("a".repeat(180)) // Four maps per merge; three merges need one final call.
  const got = await run(rs, { summarize: (_, _ctx, flag) => { marks.push(flag); return Effect.succeed(marks.length === 1 ? empty : long) },
    merge: () => Effect.die("not enough budget for a complete synthesis after the correction") })
  assert.equal(marks.length, 13); assert.equal(got, null)
})

test("an oversized intermediate remains a size refusal even after a successful repair", async () => {
  let maps = 0
  const got = await run(batchRows(2), { summarize: () => Effect.succeed(++maps === 1 ? empty : content("a".repeat(1_000))),
    merge: () => Effect.die("oversized input must not reach synthesis") })
  assert.equal(maps, 3); assert.equal(got, undefined)
})
