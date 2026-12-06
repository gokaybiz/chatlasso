import { intentFixture, chooseReport } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { activityIntent, activityReport, activityResult } from "../src/core/evidence/activity.js"
import { parseWindow } from "../src/core/conversation/windows.js"
import { makeModelProvider, type ModelRequest } from "../src/core/model.js"
import type { TopicInput } from "../src/core/evidence/activity-topics.js"
import { type ChatDriver, type ChatMessage, type SummaryProvider, type HistoryQuery } from "../src/core/bot.js"

const fx = intentFixture()

const question = "Katılımcıların yüzdesel olarak aktiflik oranları nedir? Top list yapalım. Ve hangi katılımcı hangi konuya dahil olma eğiliminde bunu inceleyelim."
const row = (id: number, speaker: string, text: string): ChatMessage => ({
  chatId: "room", threadId: "room", id: String(id), timestamp: id, speaker, text, fromSelf: false, isDirect: false, mentionsSelf: false, historical: true
})

test("activity intent distinguishes rankings from opinions, other percentages and quotations", () => {
  for (const q of [question, "Kim en çok mesaj yazdı?", "En aktif üyeler kim?", "Who sent the most messages?", "What topics does each participant discuss?", "Hur stor andel av meddelandena skrev varje deltagare?", "¿Qué porcentaje de mensajes escribió cada participante?"]) assert.ok(activityIntent(q), q)
  for (const q of ["What percentage of participants voted yes?", "Did Alex discuss a top list?", "When did the activity start?", "Katılımcıların yüzde kaçı evet dedi?", "Ayşe neden ayrıldı?"]) assert.equal(activityIntent(q), undefined, q)
  for (const q of ["Grubun en güzel geyik yapanı kim? Örnek muhabbetleri de ver.", "En güzel geyikleri kim yapıyor? Örnek konuşmalar da verir misin?",
    "En iyi kim konusuyor? Bir örnek ver."]) assert.equal(activityIntent(q), undefined, q)
  assert.equal(activityIntent("Kim hangi konularda konuştu?")?.topics, true)
  assert.equal(activityIntent("rank participants by message count, top 8\nFollow-up: ilk 3")?.top, 3)
  assert.deepEqual(parseWindow("72h", 10), { kind: "time", amount: 72, unit: "hours" })
  assert.deepEqual(parseWindow("72h", 10), parseWindow("72 hours", 10))
  for (const invalid of ["72hrsX", "72h soru?", "72 hours and counting", "3 monthly plans?"]) assert.equal(parseWindow(invalid, 20_000), undefined)
})

test("top N and Other use the full denominator, not insertion order; identical names stay distinct", () => {
  const members = [1, 50, 2, 40, 3, 30, 4, 20, 5, 10, 6, 9]
  const messages = members.flatMap((n, i) => Array.from({ length: n }, (_, j) => ({ ...row(100 * i + j, "s" + i, "hello"), speakerName: i === 1 || i === 3 ? "Alex" : "Person " + i })))
  const text = Effect.runSync(activityReport(activityIntent("most active participants, top 2")!, messages, "en"))
  assert.match(text, /180 messages/); assert.match(text, /1\. Alex: 50 \(27.8%\)/); assert.match(text, /2\. Alex: 40 \(22.2%\)/)
  assert.doesNotMatch(text, /Alex \(1\)|Alex \(2\)/)
  assert.match(text, /Others \(10\): 90 \(50%\)/); assert.doesNotMatch(text, /phrases|hello/)
  assert.match(Effect.runSync(activityReport(activityIntent(question)!, [], "tr")),  /0 mesaj$/)
})

test("stable group-local hashes reach bounded topic examples but rankings publish only duplicate human names", async () => {
  const messages = [
    ...Array.from({ length: 4 }, (_, i) => ({ ...row(i, "Alex", `first ${i}`), speakerKey: "private-a", senderHash: "a1b2c3d4", speakerName: "Alex" })),
    ...Array.from({ length: 3 }, (_, i) => ({ ...row(10 + i, "Alex", `second ${i}`), speakerKey: "private-b", senderHash: "e5f6a7b8", speakerName: "Alex" }))
  ]
  let input: TopicInput | undefined
  const result = await Effect.runPromise(activityResult({ top: 10, topics: true }, messages, "en", value => Effect.sync(() => {
    input = value
    assert.deepEqual([...new Set(value.examples.map(e => e.senderHash))], ["a1b2c3d4", "e5f6a7b8"])
    return { topics: [] }
  })))
  assert.ok(input)
  assert.deepEqual(result.snapshot.rows.map(r => [r.label, r.count]), [["Alex", 4], ["Alex", 3]])
  assert.deepEqual(result.snapshot.rows.map(r => r.senderHash), ["a1b2c3d4", "e5f6a7b8"])
  assert.match(result.text, /1\. Alex: 4/); assert.match(result.text, /2\. Alex: 3/)
  assert.doesNotMatch(result.text, /a1b2c3d4|e5f6a7b8|Alex \(1\)|Alex \(2\)/)
  const noPrivateKey = messages.map(({speakerKey: _, ...m})=>m)
  const byHash = Effect.runSync(activityResult({top:10,topics:false},noPrivateKey,"en"))
  assert.deepEqual(byHash.snapshot.rows.map(r=>[r.label,r.count]), [["Alex",4],["Alex",3]])
})

test("stable group-local sender counts survive renamed labels; unattributed rows stay in the denominator", () => {
  const messages = [ {...row(1, "old label", "x"), speakerKey:"s", speakerName:"Old"}, {...row(2,"new label","y"),speakerKey:"s",speakerName:"New"},
    {...row(3,"unknown","z"),speakerKey:null}, {...row(4,"unknown2","w"),speakerKey:null} ]
  const text = Effect.runSync(activityReport(activityIntent("who sent the most messages?")!, messages, "en"))
  assert.match(text,/1\. New: 2 \(50%\)/); assert.match(text,/Unattributed: 2 \(50%\)/); assert.doesNotMatch(text,/Old|2\. /)
})

test("sampled phrases come from multiple originals, including later discussions after early vocabulary changes", () => {
  const rows = Array.from({ length: 240 }, (_, i) => row(i, "One", i === 0 ? "solo solo solo solo" : i < 80 ? "x" + i : "Maraton antrenmanı ve koşu programı"))
  const text = Effect.runSync(activityReport(activityIntent(question)!, rows, "tr"))
  assert.match(text, /Maraton antrenmanı/i); assert.doesNotMatch(text, /solo|messages/)
  const sparse = Effect.runSync(activityReport(activityIntent(question)!, [row(1, "One", "piyano piyano"), row(2, "Two", "piyano piyano")], "tr"))
  assert.match(sparse, /tekrarlanan ifade yok/); assert.doesNotMatch(sparse, /piyano/)
})

test("counts never reach the model; optional themes need multiple examples from the same anonymous speaker", async () => {
  const rows = Array.from({length: 2400}, (_, i) => row(i, i % 2 ? "Private B" : "Private A",
    i % 2 ? "Bütçe toplantısı ve tasarruf planı. " + i : "Konser akşamı; gitar provası. " + i))
  const requests: ModelRequest<"describeTopics">[] = []
  const hook = makeModelProvider(() => Effect.die("not a grounded evidence query"), {generateTopicText: req => Effect.sync(() => {
    requests.push(req)
    const {examples} = JSON.parse(req.input) as {examples:{speaker:number;index:number;text:string}[]}
    assert.deepEqual(Object.keys(JSON.parse(req.input)), ["examples"])
    assert.equal(examples.length, 12); assert.ok(examples.some(e=>e.text.includes("2399"))); assert.doesNotMatch(req.input,/Private|timestamp|chatId/)
    assert.equal(req.operation,"describeTopics"); assert.match(req.instructions,/at least two of their own sampled messages/)
    const a=examples.filter(e=>e.speaker===1), b=examples.filter(e=>e.speaker===2)
    return JSON.stringify({topics:[{speaker:1,label:"Müzik",examples:[a[0]!.index,a[1]!.index]},
      {speaker:2,label:"Unsupported attribution",examples:[a[1]!.index,b[0]!.index]}]})
  })})
  const text = await Effect.runPromise(activityReport(activityIntent(question)!,rows,"tr",hook.describeTopics,2000))
  assert.equal(requests.length,1); assert.ok(requests[0]!.input.length <= 2000)
  assert.match(text,/Müzik.*Konser/); assert.doesNotMatch(text,/Unsupported attribution/); assert.match(text,/Private B: 1200 \(%50\)/)
  await Effect.runPromise(activityReport(activityIntent("who sent the most messages?")!,rows,"en",hook.describeTopics))
  await Effect.runPromise(activityReport(activityIntent(question)!,rows,"tr",hook.describeTopics,6))
  assert.equal(requests.length,1)
  const failed = await Effect.runPromise(activityReport(activityIntent(question)!,rows,"tr",()=>Effect.fail(new Error("sensitive"))))
  assert.match(failed,/Private A: 1200/);assert.doesNotMatch(failed,/sensitive/)
})

test("a selected group report ranks a week or 72h of originals without generating prose", async () => {
  const timestamp = Date.UTC(2025, 0, 10)
  const originals = Array.from({ length: 3000 }, (_, i) => ({ ...row(i, i % 2 ? "B" : "A", i % 2 ? "Orkestra provası bu akşam yapılacak." : "Maraton antrenmanı için koşu programı yaptık."), timestamp: timestamp - i - 1000 }))
  originals.push({ ...originals[0]!, id: "cmd", text: "@123 /ask 72h say", timestamp: timestamp - 2 }, { ...originals[1]!, id: "off", chatId: "other" }, { ...originals[2]!, id: "self", fromSelf: true })
  for (const window of ["72h", "1 week"]) {
    const req = { ...row(9000, "C", fx.ask(window, question)), timestamp, historical: false }
    let calls = 0, captured = "", query: HistoryQuery | undefined
    const driver: ChatDriver = { run: emit => Effect.sync(() => emit(req)), history: (_req, q) => Effect.sync(() => { query = q; return { complete: false, messages: originals } }), reply: (_, text) => Effect.sync(() => { captured = text }) }
    const trap = () => { calls++; return Effect.die("unexpected model call") }
    const provider: SummaryProvider = { windowReasoner: chooseReport, summarize: trap, answer: trap, selectEvidence: trap, verifyAnswer: trap }
    await Effect.runPromise(fx.run(driver, provider))
    assert.equal(calls, 0); assert.match(captured, /3000 mesaj/); assert.match(captured, /A: 1500 \(%50\)/); assert.match(captured, /B: 1500 \(%50\)/)
    assert.match(captured, /orkestra provası/i); assert.doesNotMatch(captured, /eksik olabilir|karşılaştırılamayacak/)
    assert.equal(query?.limit, 20_001); assert.equal(query?.since, timestamp - (window === "72h" ? 72 : 168) * 3_600_000)
  }
})
