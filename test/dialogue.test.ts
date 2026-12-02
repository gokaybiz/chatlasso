import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type DialogueContext, type SummaryProvider } from "../src/core.js"
import { makeChatDriver } from "../src/driver.js"
import { makeModelProvider } from "../src/model.js"
import type { TranscriptRecord } from "../src/questions.js"
import { replyText } from "../src/reply-text.js"

const member = (id: string, text: string, key: string | null, timestamp = 2000): ChatMessage => ({
  chatId: "club", threadId: "practice", id, text, speaker: "Robin", speakerKey: key, timestamp, historical: false,
  fromSelf: false, isDirect: false, mentionsSelf: false
})
const follow = (id: string, text: string, key: string | null, parent: string) => ({ ...member(id, text, key), replyToId: "out:" + parent })
const photo = "key:photographer", actor = "key:actor"
const noSummary = () => Effect.die("unexpected summary")

/** A finite native-driver exchange: only an actual send can create the next incoming quote. */
async function play(root: ChatMessage, turns: readonly ChatMessage[], rows: (read: number) => ChatMessage[], provider: SummaryProvider, budget = 60_000) {
  const sent = new Map<string, { text: string; registered: boolean }>(), anchors: string[] = []
  let push!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(r => { finish = r })
  const driver: ChatDriver = makeChatDriver<ChatMessage>({ allowedChats: [root.chatId], normalize: m => m,
    subscribe: emit => Effect.promise(async () => { push = emit; emit(root); await done }),
    history: { kind: "platform", read: native => Effect.sync(() => {
      assert.equal(native, root); anchors.push(native.id)
      return { complete: true, messages: rows(anchors.length) }
    }) },
    delivery: { kind: "native", reply: (native, text, _, register) => Effect.sync(() => {
      sent.set(native.id, { text, registered: !!register }); const outgoing = "out:" + native.id
      register?.(outgoing)
      for (const t of turns.filter(t => t.replyToId === outgoing)) { assert.ok(register, `ineligible parent: ${text}`); push(t) }
      if (sent.size === 1 + turns.length) finish()
    }) }
  })
  await Effect.runPromise(runBot(driver, provider, { maxTranscriptChars: budget }), { signal: AbortSignal.timeout(6000) })
  return { sent, anchors }
}

test("branch dialogue reaches selection, answering and verification; ‘that’ and ‘I’ refer to the correct exchange and sender", async () => {
  const q = "When is the orange rehearsal?", change = "Let's switch to the violet rehearsal instead.", reference = "Who announced that?"
  const firstPerson = "What did I say about the tram?", unsupported = "Did I promise to pay for everyone?", budget = 4700
  const orange = "The orange rehearsal is on Tuesday.", violet = "The violet rehearsal is on Thursday."
  const own = "I can take the tram on Friday.", theirs = "I will take the tram on Monday."
  const root = member("root", "/ask 90 " + q, photo, 1000)
  const rows = Array.from({ length: 90 }, (_, i) => member("original:" + i, `The cupboard next to the rehearsal room has spare sheet music and a folding chair. ${i}`, null, i + 1))
  rows[2] = { ...rows[2]!, text: orange }; rows[70] = { ...rows[70]!, text: violet, speaker: "Jules" }
  rows[48] = { ...rows[48]!, text: own, speakerKey: actor }; rows[50] = { ...rows[50]!, text: theirs, speakerKey: photo }
  const turns = [follow("change", change, actor, "root"), follow("who", reference, photo, "change"),
    follow("self", firstPerson, actor, "root"), follow("premise", unsupported, actor, "self")]
  const operations = new Map<string, string[]>(), scanned = new Map<string, number>()
  const provider = makeModelProvider(op => Effect.sync(() => {
    assert.ok(op.input.length <= budget); assert.doesNotMatch(op.input, /key:(?:actor|photographer)|original:\d+|after the cutoff/)
    const d = JSON.parse(op.input) as { question: string; dialogue?: DialogueContext; answer?: string;
      messages?: (TranscriptRecord & { index: number })[]; evidence?: (TranscriptRecord & { quote: string })[] }
    const latest = d.dialogue?.latestUtterance ?? d.question
    const order = operations.get(latest) ?? []; order.push(op.operation); operations.set(latest, order)
    if (latest !== q) {
      assert.equal(d.dialogue?.currentRequester, "Robin") // both members use this exact display name
      const expected = latest === reference ? [q, change] : latest === unsupported ? [q, firstPerson] : [q]
      assert.deepEqual(d.dialogue.turns.map(t => t.utterance), expected)
      assert.deepEqual(d.dialogue.turns.map(t => t.authorIsCurrent), latest === reference ? [true, false] : latest === unsupported ? [false, true] : [false])
    }
    const relevant = (r: TranscriptRecord) => latest === q ? r.text === orange : latest === change ? r.text === violet :
      latest === reference ? r.citedInPreviousAnswer === true : !!r.byCurrentRequester && r.text.includes("tram")
    if (op.operation === "verifyAnswer") {
      assert.ok(d.evidence?.length === 1 && relevant(d.evidence[0]!))
      return JSON.stringify({ supported: latest !== unsupported })
    }
    const batch = d.messages!, hits = batch.filter(relevant)
    if (op.operation === "selectEvidence") {
      scanned.set(latest, (scanned.get(latest) ?? 0) + batch.length)
      return JSON.stringify({ refused: false, messages: hits.map(r => r.index) })
    }
    assert.equal(op.operation, "answer"); assert.equal(hits.length, 1)
    const hit = hits[0]!
    if (latest === reference) { assert.equal(batch.length, 1); assert.equal(hit.text, violet); assert.equal(hit.sourcePosition, 71) }
    if (latest === firstPerson) assert.equal(hit.text, own, "the other Robin's assertion is not mine")
    const answer = latest === reference ? `${hit.speaker} announced it.` : latest === unsupported ? "I promised to pay." : hit.text
    return JSON.stringify({ found: true, refused: false, language: "en", answer, evidence: [{ message: hit.index, quote: hit.text }] })
  }))
  const { sent, anchors } = await play(root, turns, () => [...rows, member("later", "after the cutoff", actor)], provider, budget)
  assert.equal(anchors.length, 5); assert.match(sent.get("who")!.text, /Jules announced it/); assert.match(sent.get("self")!.text, /Friday/)
  assert.deepEqual(operations.get(reference), ["answer", "verifyAnswer"])
  for (const newQuestion of [q, change, firstPerson, unsupported]) assert.equal(scanned.get(newQuestion), 90)
  assert.match(sent.get("premise")!.text, /couldn't verify/); assert.equal(sent.get("premise")!.registered, false)
})

test("‘I meant me’ resolves a pending name choice by sender key, never by a copied display name", async () => {
  const root = member("root", "/ask 2 What did Robin say?", photo, 1000)
  const rows = [ { ...member("a", "I am taking the bus to the new building.", actor, 1), speaker:"Robin Hill" },
    { ...member("b", "I will be walking to the rehearsal tomorrow.", photo, 2), speaker:"Robin Moss" } ]
  const turns = [follow("known", "I meant me", actor, "root"), { ...follow("unknown", "Me", null, "root"), speaker:"Robin Hill" }]
  let calls = 0
  const { sent } = await play(root, turns, () => rows, { summarize:noSummary, answer: input => Effect.sync(() => {
    calls++; assert.deepEqual(input.participantHints, [{name:"Robin Hill", speaker:"Robin Hill"}]); assert.equal(input.messages[0]?.byCurrentRequester, true)
    return { found:true, language:"en", answer:rows[0]!.text, evidence:[{message:1, quote:rows[0]!.text}] }
  }) })
  assert.equal(calls, 1); assert.match(sent.get("known")!.text, /taking the bus/)
  assert.equal(sent.get("unknown")!.text, sent.get("root")!.text); assert.match(sent.get("unknown")!.text, /Robin Hill.*Robin Moss/)

  const named = { ...root, text:"/ask 2 What did Robin Hill say?" }
  const stranger = { ...follow("stranger", "Me?", null, named.id), speaker:"Robin Hill" }
  const second = await play(named, [stranger], () => rows, { summarize:noSummary, answer: input => Effect.sync(() => {
    assert.equal(input.dialogue, undefined, "a bare unknown 'me' does not inherit the previous person's identity")
    return { found:true, language:"en", answer:rows[0]!.text, evidence:[{message:1, quote:rows[0]!.text}] }
  }) })
  assert.match(second.sent.get("stranger")!.text, /can’t match you to a sender/); assert.equal(second.sent.get("stranger")!.registered, true)
})

test("an unresolved name choice does not veto an unrelated new question in the same window", async () => {
  const root = member("root", "/ask 2 What did Robin say?", actor, 1000)
  const rows = [{ ...member("a", "The piano lesson starts at six in the evening.", photo, 1), speaker:"Robin Hill" },
    { ...member("b", "I have a copy of the sheet music with me.", actor, 2), speaker:"Robin Moss" }]
  const turn = follow("change", "When does the piano lesson start?", actor, "root")
  const { sent } = await play(root, [turn], () => rows, { summarize:noSummary, answer: input => Effect.sync(() => {
    assert.equal(input.dialogue?.latestUtterance, turn.text); assert.equal(input.participantHints, undefined)
    return { found:true, language:"en", answer:rows[0]!.text, evidence:[{message:1, quote:rows[0]!.text}] }
  }) })
  assert.match(sent.get("root")!.text, /Robin Hill.*Robin Moss/); assert.match(sent.get("change")!.text, /lesson starts at six/)
})

test("an answer reference needs all of its actual cited originals, not text matches or stale positions", async () => {
  const root = member("root", "/ask 6 What was decided?", actor, 1000), turn = follow("ref", "Who said that?", photo, root.id)
  const a = member("a", "We chose the library.", actor, 10), b = member("b", "I booked the room.", photo, 11)
  for (const change of [{ id: "copy" }, { text: "I cancelled the room." }, { speakerKey: actor }, { timestamp: 15 }, { threadId: "elsewhere" }, { replyToId: "other" }]) {
    let answers = 0, verifies = 0
    const provider: SummaryProvider = { summarize: noSummary, answer: () => Effect.sync(() => {
      answers++; return { found:true, language:"en", answer:"They chose and booked the library.", evidence:[{message:1, quote:a.text}, {message:2, quote:b.text}] }
    }), verifyAnswer: () => Effect.sync(() => { verifies++; return true }) }
    const { sent, anchors } = await play(root, [turn], i => i === 1 ? [a, b] : [a, { ...b, ...change }], provider)
    assert.equal(anchors.length, 2); assert.equal(answers, 1); assert.equal(verifies, 1)
    assert.ok(["en", "tr", "sv", "es", "und"].some(code => sent.get("ref")!.text === replyText(code).unconfirmed))
    assert.equal(sent.get("ref")!.registered, false)
  }
  // Position changes alone are allowed: rebind by ID and content, then use the new local labels.
  const { sent } = await play(root, [turn], i => i === 1 ? [a, b] : [member("earlier", "Before that.", actor, 1), a, b], {
    summarize: noSummary, answer: input => Effect.sync(() => {
      if (input.dialogue) assert.deepEqual(input.messages.map(r => [r.text, r.sourcePosition]), [[a.text, 2], [b.text, 3]])
      return { found:true, language:"en", answer:"They chose and booked the library.", evidence:[{message:1, quote:a.text}, {message:2, quote:b.text}] }
    }), verifyAnswer: () => Effect.succeed(true)
  })
  assert.equal(sent.get("ref")!.registered, true)
})

test("Turkish replies address published rows without a second history read; an unnamed row is not a guessed identity", async () => {
  const root = member("root", "/ask 72h Katılımcıların yüzdesel aktiflik oranları nedir?", actor, 1000)
  const rows = Array.from({ length: 60 }, (_, i) => ({
    ...member(String(i), `Herkes cuma akşamındaki toplantı için programını hazırladı. ${i}`, i < 30 ? photo : i < 50 ? actor : "key:unnamed", i + 1),
    speaker: i < 30 ? "Ada" : i < 50 ? "rana_OS" : "Participant [aabbccdd]", speakerName: i < 30 ? "Ada" : i < 50 ? "rana_OS" : null
  }))
  const turns = [follow("self", "Listeye 2den girmişim", actor, "root"), follow("who", "Participant kim 😄", photo, "root"),
    follow("pct", "Peki yüzdesi?", photo, "self"), { ...follow("copied-label", "Peki ben?", null, "root"), speaker: "rana_OS" },
    follow("other", "Peki ben?", photo, "self")]
  const trap = () => Effect.die("a row lookup must not call a model")
  const { sent, anchors } = await play(root, turns, () => rows, { summarize: trap, selectEvidence: trap, answer: trap, verifyAnswer: trap })
  assert.deepEqual(anchors, ["root"]); assert.match(sent.get("root")!.text, /2\. rana_OS: 20/)
  assert.match(sent.get("self")!.text, /2\. rana_OS: 20\/60 \(%33,3\)/); assert.match(sent.get("pct")!.text, /20\/60/)
  assert.match(sent.get("who")!.text, /adı .*görünmüyor[\s\S]+3\..*10\/60/); assert.match(sent.get("other")!.text, /1\. Ada: 30\/60/)
  assert.match(sent.get("copied-label")!.text, /doğrulayamıyorum/); assert.doesNotMatch(JSON.stringify([...sent.values()]), /aabbccdd|key:unnamed/)
})

test("separate unnamed rows can be clarified by rank; a new factual question about that row must cite its original", async () => {
  const root = member("root", "/ask 3 Who sent the most messages?", actor, 1000)
  const rows = [member("a", "The venue has a piano.", photo, 1), member("b", "I booked Studio North.", actor, 2), member("c", "There is a bus every hour.", photo, 3)]
    .map(m => ({ ...m, speaker: "Participant", speakerName: null }))
  const turns = [follow("which", "Who is the unnamed participant?", actor, "root"), follow("two", "2", actor, "which"),
    follow("venue", "What did that person say about the venue?", photo, "two")]
  let verified = false
  const { sent, anchors } = await play(root, turns, () => rows, { summarize: noSummary, answer: input => Effect.sync(() => {
    const report = input.dialogue?.activity; assert.equal(report?.focus, 2); assert.equal(report.total, 3)
    assert.deepEqual(report.rows.map(r => [r.rank, r.count, r.named, r.isCurrentRequester === true]), [[1, 2, false, true], [2, 1, false, false]])
    assert.doesNotMatch(JSON.stringify(input), /key:actor|key:photographer/)
    const index = input.messages.findIndex(m => m.activityRank === report.focus); assert.equal(input.messages[index]?.text, rows[1]!.text)
    return { found:true, language:"en", answer:"They booked Studio North.", evidence:[{message:index + 1, quote:rows[1]!.text}] }
  }), verifyAnswer: check => Effect.sync(() => (verified = check.dialogue?.activity?.focus === 2 && check.evidence[0]?.activityRank === 2 && check.evidence[0].text === rows[1]!.text)) })
  assert.deepEqual(anchors, ["root", "root"]); assert.match(sent.get("which")!.text, /#1, #2/)
  assert.match(sent.get("two")!.text, /2\. Unnamed participant \(2\): 1\/3/); assert.equal(verified, true); assert.match(sent.get("venue")!.text, /Studio North/)
})

test("a bounded branch retains the latest question even when it consumes the whole question limit", async () => {
  const root = member("root", "/ask 1 Why did we choose this room?", actor, 1000), source = member("original", "It has a piano.", photo, 10)
  const latest = "X".repeat(1976) + " Please explain the end."; assert.equal(latest.length, 2000)
  const turns = Array.from({ length: 6 }, (_, i) => follow(String(i), i === 5 ? latest : `Round ${i} ` + "detail ".repeat(90), actor, i ? String(i - 1) : "root"))
  let checked = false
  const { sent } = await play(root, turns, () => [source], { summarize: noSummary, answer: input => Effect.sync(() => {
    if (input.dialogue?.latestUtterance === latest) {
      assert.equal(input.question, latest); assert.equal(input.dialogue.turns.length, 4)
      assert.ok(input.dialogue.turns[0]!.utterance.startsWith("Round 1")); assert.doesNotMatch(JSON.stringify(input), /Round 0/)
      checked = true
    }
    return { found:true, language:"en", answer:source.text, evidence:[{message:1,quote:source.text}] }
  }) })
  assert.equal(checked, true); assert.equal(sent.size, 7)
})
