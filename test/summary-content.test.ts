import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type HistoryQuery, type Summary, type SummaryProvider } from "../src/core/bot.js"
import { makeModelProvider, type GenerateText, type ModelRequest } from "../src/core/model.js"
import type { TranscriptRecord } from "../src/core/questions.js"
import { extractSummary, hasSummaryContent } from "../src/core/summary-content.js"
import { summarizeRecords } from "../src/core/summary-batches.js"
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
  for (const summary of [content("🇹🇷"), { ...empty, participants: [{ speaker: "", contributions: ["OK"] }] },
    ...[{ points: ["延期"] }, { agreement: "Cuma" }, { disagreementOrUncertainty: "Saat belirsiz" }].map(body => ({ ...empty, discussions: [{ ...topic, ...body }] }))]) {
    assert.ok(hasSummaryContent(summary))
    const output = formatWhatsAppSummary({ summary, language: "tr", included: 1,
      window: { kind: "count", requestedCount: 1, before: 9 }, coverage: { complete: true, note: "" } })
    assert.ok(output.split("\n").length > 3); assert.ok(!output.includes("\n**\n"))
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
  assert.deepEqual(plans.map(s => JSON.parse(s)), [{ utterance: "bana bir ozet versene" }, { utterance: follow.text, missingSummaryArgument: "scope" }])
  assert.deepEqual(reads, [{ limit: 20_001, since: day(1), until: day(4) }]); assert.deepEqual(sends.map(s => s.to), ["root", "scope"])
  for (const w of writes) {
    assert.equal(w.operation, "summarize")
    assert.deepEqual(JSON.parse(w.input), originals.map(r => ({ time: new Date(r.timestamp).toISOString(), speaker: r.speaker, senderHash: r.senderHash, text: r.text })))
  }
  return { writes, text: sends[1]!.text }
}
const json = (s: Summary) => Effect.succeed(JSON.stringify(s))

test("calendar window of 183: a blank draft is corrected on the identical wire input and only the usable body is sent", async () => {
  let calls = 0
  const point = statements.get(182)!
  const { writes, text } = await calendar(() => json(++calls === 1 ? empty : content(point)))
  assert.equal(writes.length, 2); assert.equal(writes[1]!.input, writes[0]!.input); assert.equal(writes[1]!.schema, writes[0]!.schema)
  assert.match(writes[0]!.instructions, /For nonempty input, give at least one concrete/)
  assert.doesNotMatch(writes[0]!.instructions, /prior structured answer/); assert.match(writes[1]!.instructions, /prior structured answer/)
  assert.doesNotMatch(writes[1]!.instructions, /NEVER_INCLUDE|toplantı pazar/u)
  assert.match(text, /İncelenen mesaj: 183/); assert.deepEqual(text.split("\n").filter(l => l.startsWith("• ")), ["• " + point])
})

test("calendar window of 183: a second unusable response delivers labelled originals, not failure, metadata, or another window", async () => {
  for (const second of [json(labelOnly), Effect.fail(new Error("private repair diagnostic")), Effect.succeed("{}")]) {
    let calls = 0
    const { writes, text } = await calendar(() => ++calls === 1 ? json(empty) : second)
    assert.equal(writes.length, 2); assert.equal(writes[0]!.input, writes[1]!.input)
    assert.match(text, /\*Sohbetten alıntılar\*/); assert.match(text, /İncelenen mesaj: 183/)
    assert.deepEqual(text.split("\n").filter(l => l.startsWith("• ")), [...statements.values()].map(s => `• Deniz: “${s.replaceAll("*", "∗")}”`))
    assert.doesNotMatch(text, /NEVER_INCLUDE|deadbeef|private repair diagnostic|ayarları|selected original/i)
  }
})

test("true empty history, first-pass success, and initial provider errors stay distinct from body repair", async () => {
  const none = await calendar(() => Effect.die("no history"), [])
  assert.equal(none.writes.length, 0); assert.match(none.text, /incelenecek mesaj yok/)
  const ok = await calendar(() => json(content("Pazar günü.")))
  assert.equal(ok.writes.length, 1); assert.match(ok.text, /• Pazar günü\./)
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

test("only one correction across maps and merge; when another stage is blank the extract uses the WHOLE original window", async () => {
  const rs = batchRows(3), marks: (string | undefined)[] = [], wires: string[] = []
  const got = await run(rs, { summarize: (s, _, mark) => { marks.push(mark); wires.push(s); return Effect.succeed(mark ? content("fixed map") : empty) },
    merge: () => Effect.die("never combine a partial map") })
  assert.deepEqual(marks, [undefined, "repair-empty", undefined]); assert.equal(wires[0], wires[1]); assert.notEqual(wires[1], wires[2])
  assert.deepEqual(got, extractSummary(rs, "en")); assert.match(got!.discussions[0]!.points.at(-1)!, /Original statement 3;/)
})

test("at the 16-call ceiling blank maps and blank merges cannot take a reserved call", async () => {
  const rs = batchRows(15)
  for (const blankMap of [false, true]) {
    const ops: string[] = []
    const got = await run(rs, { summarize: (_, _ctx, flag) => { assert.equal(flag, undefined); ops.push("map"); return Effect.succeed(blankMap ? empty : content("point")) },
      merge: (_, _ctx, flag) => { assert.equal(flag, undefined); ops.push("merge"); return Effect.succeed(empty) } })
    assert.equal(ops.length, blankMap ? 1 : 16); assert.deepEqual(got, extractSummary(rs, "en"))
  }
})

test("a correction cannot make a window too large just by using a necessary synthesis slot", async () => {
  const rs = batchRows(12), marks: (string | undefined)[] = [], long = content("a".repeat(180)) // Four maps per merge; three merges need one final call.
  const got = await run(rs, { summarize: (_, _ctx, flag) => { marks.push(flag); return Effect.succeed(marks.length === 1 ? empty : long) },
    merge: () => Effect.die("not enough budget for a complete synthesis after the correction") })
  assert.equal(marks.length, 13); assert.deepEqual(got, extractSummary(rs, "en"))
})

test("extracts retain source order, bound long quotes and handle reactions or genuinely invisible inputs", () => {
  const original = { time: "same timestamp", speaker: "", text: "👍" }
  const dig = (texts: string[], language: string) => extractSummary(texts.map(text => ({ ...original, text })), language)
  const french = dig(["\u200b".repeat(300) + "Les invitations sont prêtes."], "fr").discussions[0]!
  assert.match(french.topic, /Excerpts/); assert.deepEqual(french.points, ["💬: “Les invitations sont prêtes.”"])
  const reaction = dig(["👍", "👍", "?!"], "sv")
  assert.equal(reaction.discussions[0]!.topic, "Citat från chatten"); assert.deepEqual(reaction.discussions[0]!.points, ["💬: “👍”", "💬: “?!”"])
  const quotes = dig(["uno primero", "a".repeat(219) + "🚂".repeat(180)], "es").discussions[0]!.points
  assert.ok(quotes[0]!.includes("uno primero")); assert.ok(quotes[1]!.endsWith('” […]')); assert.doesNotMatch(quotes[1]!, /[\ud800-\udfff]/u)
  assert.match(dig(["\n​\u202e"], "tr").events[0]!, /görünür metin yok/)
})
