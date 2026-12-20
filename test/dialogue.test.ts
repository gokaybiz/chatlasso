import { intentFixture, chooseReport } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { type ChatDriver, type ChatMessage, type DialogueContext, type SummaryProvider } from "../src/core/bot.js"
import type { WindowPacket, WindowReasoner } from "../src/core/evidence/window-reasoning.js"
import { appendStandaloneTurn, prepareQuestion } from "../src/core/conversation/dialogue.js"
import { makeChatDriver } from "../src/core/driver.js"
import { makeModelProvider } from "../src/core/model.js"
import { answerQuestion, type TranscriptRecord } from "../src/core/evidence/questions.js"
import { replyText } from "../src/core/i18n/catalog.js"

const fx = intentFixture()

const member = (id: string, text: string, key: string | null, timestamp = 2000): ChatMessage => ({
  chatId: "club", threadId: "practice", id, text, speaker: "Robin", speakerKey: key, timestamp, historical: false,
  fromSelf: false, isDirect: false, mentionsSelf: false
})
const follow = (id: string, text: string, key: string | null, parent: string) => ({ ...member(id, text, key), replyToId: "out:" + parent })
const photo = "key:photographer", actor = "key:actor"
const noSummary = () => Effect.die("unexpected summary")

test("native recent-speaker target is projected only by exact stable key and stays out of provider fields", () => {
  const targetKey = "fixture:unavailable-label"
  const request = { ...member("request", "What do you think?", "requester"), mentionedSpeakerKeys: [targetKey] }
  const rows = [member("other", "I think the target's plan is risky.", "fixture:other"),
    member("target-a", "We should delay the launch.", targetKey), member("target-b", "The current tests miss the retry case.", targetKey)]
  const records = rows.map(m => ({ time: new Date(m.timestamp).toISOString(), speaker: m.speaker, text: m.text }))
  const prepared = prepareQuestion(request.text, request, records, rows)
  assert.deepEqual(prepared.input.recentSpeaker, { name: "Robin", speaker: "Robin", available: true })
  assert.deepEqual(prepared.input.messages.map(r => r.isRecentSpeakerOriginal), [undefined, true, true])
  assert.doesNotMatch(JSON.stringify(prepared.input), /fixture:unavailable-label/)
  const absent = prepareQuestion(request.text, request, [], [])
  assert.deepEqual(absent.input.recentSpeaker, { name: "👤", speaker: "👤", available: false })
})

test("a uniquely matched decorated public name uses the same target-only semantic route", () => {
  const request = member("named-request", "What do you think about Rana's proposal?", "requester")
  const target: ChatMessage = { ...member("named-original", "We should delay the launch.", "target"), speakerName: "Rana", speaker: "Rana" }
  const record: TranscriptRecord = { time: new Date(target.timestamp).toISOString(), speaker: target.speaker, text: target.text }
  const prepared = prepareQuestion(request.text, request, [record], [target])
  assert.equal(prepared.input.recentSpeaker?.name, "Rana")
  assert.equal(prepared.input.messages[0]?.isRecentSpeakerOriginal, true)
})

test("recent-speaker semantic route checks chronological target statements and treats absent targets as retryable misses", async () => {
  const messages: TranscriptRecord[] = [
    { time: "2025-01-01T00:00:00.000Z", speaker: "Other", text: "The target wants to launch now." },
    { time: "2025-01-01T00:01:00.000Z", speaker: "👤", text: "We should delay the launch.", isRecentSpeakerOriginal: true },
    { time: "2025-01-01T00:02:00.000Z", speaker: "👤", text: "The tests still miss the retry case.", isRecentSpeakerOriginal: true }
  ]
  const seen: string[][] = []
  const reasoner: WindowReasoner = {
    plan: () => Effect.succeed("recentSpeaker" as const),
    write: (packet: WindowPacket) => Effect.sync(() => {
      const target = packet.messages?.filter(row => row.isRecentSpeakerOriginal)
      assert.deepEqual(target?.map(row => row.text), ["We should delay the launch.", "The tests still miss the retry case."])
      assert.deepEqual(packet.messages?.map(row => row.text), messages.map(row => row.text))
      seen.push(target!.map(row => row.text))
      return { status: "ok" as const, text: "They argue for delaying launch because tests miss a retry case; that is an assessment of their stated concern, not external confirmation." }
    }),
    check: () => Effect.succeed(true)
  }
  const service = { windowReasoner: reasoner }
  const frame = { question: "What do you think?", messages, recentSpeaker: { name: "👤", speaker: "👤", available: true },
    windowScope: { window: { kind: "count" as const, count: 3 }, end: "2025-01-01T00:03:00.000Z", available: 3, complete: true } }
  const reply = await Effect.runPromise(answerQuestion(service, frame, { kind: "count", max: 30, next: "6" }, 20_000, "en"))
  assert.match(reply.text, /delaying launch/)
  assert.equal(seen.length, 1)
  const absent = await Effect.runPromise(answerQuestion(service, { ...frame, messages: [], recentSpeaker: { name: "👤", speaker: "👤", available: false } },
    { kind: "count", max: 30, next: "6" }, 20_000, "en"))
  assert.equal(absent.retryableMissing, true)
  assert.match(absent.text, /quote the message/)
  assert.doesNotMatch(absent.text, /6/)

  const insufficientReasoner: WindowReasoner = { ...reasoner, write: () => Effect.succeed({ status: "insufficient", text: "" }) }
  const insufficient = await Effect.runPromise(answerQuestion({ windowReasoner: insufficientReasoner }, {
    ...frame, messages: [messages[0]!], recentSpeaker: { name: "👤", speaker: "👤", available: true }
  }, { kind: "count", max: 30, next: "6" }, 20_000, "en"))
  assert.equal(insufficient.retryableMissing, true, "a genuine empty insufficiency is retryable even when the slice has unrelated rows")
  const rejectedReasoner: WindowReasoner = { ...reasoner, check: () => Effect.succeed(false) }
  const rejected = await Effect.runPromise(answerQuestion({ windowReasoner: rejectedReasoner }, frame,
    { kind: "count", max: 30, next: "6" }, 20_000, "en"))
  assert.equal(rejected.retryableMissing, undefined, "checker rejection is not a history miss")
})

test("a branch drops the oldest exchange when the twenty-first is added", () => {
  const turns = Array.from({ length: 20 }, (_, i) => ({ utterance: `question ${i + 1}`, author: "user", reply: `answer ${i + 1}`, sources: [] }))
  const retained = appendStandaloneTurn(turns, "question 21", "answer 21")
  assert.equal(retained.length, 20)
  assert.equal(retained[0]!.utterance, "question 2")
  assert.equal(retained.at(-1)!.utterance, "question 21")
})

/** A finite native-driver exchange: only an actual send can create the next incoming quote. */
async function play(root: ChatMessage, turns: readonly ChatMessage[], rows: (read: number) => ChatMessage[], provider: SummaryProvider, budget = 60_000) {
  // These scripted native continuations use their inherited branch; new explicit scopes are tested separately.
  for (const turn of turns) fx.chat(turn.text.trim())
  const sent = new Map<string, { text: string; registered: boolean }>(), anchors: string[] = []
  let evidenceReads = 0
  let push!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(r => { finish = r })
  const driver: ChatDriver = makeChatDriver<ChatMessage>({ allowedChats: [root.chatId], normalize: m => m,
    subscribe: emit => Effect.promise(async () => { push = emit; emit(root); await done }),
    history: { kind: "platform", read: (native, _request, query) => Effect.sync(() => {
      // Ambient context is a separate current-message read; keep fixture evidence pages
      // indexed only by the explicit root-scoped search so arrival order cannot swap them.
      if (query.limit === 100 && query.since === undefined && query.until === undefined) {
        return { complete: true, messages: rows(Math.max(evidenceReads, 1)).slice(-100) }
      }
      assert.equal(native, root); anchors.push(native.id)
      evidenceReads++
      return { complete: true, messages: rows(evidenceReads) }
    }) },
    delivery: { kind: "native", reply: (native, text, _, register) => Effect.sync(() => {
      sent.set(native.id, { text, registered: !!register }); const outgoing = "out:" + native.id
      register?.(outgoing)
      for (const t of turns.filter(t => t.replyToId === outgoing)) { assert.ok(register, `ineligible parent: ${text}`); push(t) }
      if (sent.size === 1 + turns.length) finish()
    }) }
  })
  await Effect.runPromise(fx.run(driver, provider, { maxTranscriptChars: budget }), { signal: AbortSignal.timeout(6000) })
  return { sent, anchors }
}

test("branch dialogue reaches selection, answering and verification; ‘that’ and ‘I’ refer to the correct exchange and sender", async () => {
  const q = "When is the orange rehearsal?", change = "Let's switch to the violet rehearsal instead.", reference = "Who announced that?"
  const firstPerson = "What did I say about the tram?", unsupported = "Did I promise to pay for everyone?", budget = 4700
  const orange = "The orange rehearsal is on Tuesday.", violet = "The violet rehearsal is on Thursday."
  const own = "I can take the tram on Friday.", theirs = "I will take the tram on Monday."
  const root = member("root", fx.ask("90", q), photo, 1000)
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
    if (latest !== root.text) {
      assert.equal(d.dialogue?.currentRequester, "Robin") // both members use this exact display name
      const expected = latest === reference ? [root.text, change] : latest === unsupported ? [root.text, firstPerson] : [root.text]
      assert.deepEqual(d.dialogue.turns.map(t => t.utterance), expected)
      assert.deepEqual(d.dialogue.turns.map(t => t.authorIsCurrent), latest === reference ? [true, false] : latest === unsupported ? [false, true] : [false])
    }
    const relevant = (r: TranscriptRecord) => latest === root.text ? r.text === orange : latest === change ? r.text === violet :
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
  }), { generateFollowUpText: op => Effect.sync(() => {
    const latest = (JSON.parse(op.input) as { latestUtterance: string }).latestUtterance
    return JSON.stringify({ decision: latest === reference
      ? { kind:"reuse", answer:null, focus:null, question:null, top:null, topics:null }
      : { kind:"search", answer:null, focus:null, question:latest, top:null, topics:null } })
  }) })
  const { sent, anchors } = await play(root, turns, () => [...rows, member("later", "after the cutoff", actor)], provider, budget)
  assert.equal(anchors.length, 5); assert.match(sent.get("who")!.text, /Jules announced it/); assert.match(sent.get("self")!.text, /Friday/)
  assert.deepEqual(operations.get(reference), ["answer", "verifyAnswer"])
  for (const newQuestion of [root.text, change, firstPerson, unsupported]) assert.equal(scanned.get(newQuestion), 90)
  assert.match(sent.get("premise")!.text, /couldn't verify/); assert.equal(sent.get("premise")!.registered, true) // Native IDs also identify delivered ambient replies, not continuation authority.
})

test("first-person continuations use sender attribution, never copied display names as identity proof", async () => {
  const root = { ...member("root", fx.ask("2", "What did Robin say?"), photo, 1000), senderHash:"1111aaaa" }
  const rows = [ { ...member("a", "I am taking the bus to the new building.", actor, 1), speaker:"Robin Hill", senderHash:"2222bbbb" },
    { ...member("b", "I will be walking to the rehearsal tomorrow.", photo, 2), speaker:"Robin Moss", senderHash:"1111aaaa" } ]
  const turns = [{ ...follow("known", "I meant me", actor, "root"), senderHash:"2222bbbb" }, { ...follow("unknown", "Me", null, "root"), speaker:"Robin Hill" }]
  const { sent } = await play(root, turns, () => rows, { summarize:noSummary, answer: input => Effect.sync(() => {
    assert.equal(input.participantHints, undefined, "self-reference interpretation is semantic, not a local phrase rule")
    if (input.dialogue?.latestUtterance === "I meant me") {
      assert.equal(input.messages[0]?.byCurrentRequester, true)
      assert.equal(input.messages[0]?.senderHash, "2222bbbb")
      assert.equal(input.dialogue.currentRequesterSenderHash, "2222bbbb")
      assert.equal(input.dialogue.turns[0]?.authorSenderHash, "1111aaaa")
      return { found:true, language:"en", answer:rows[0]!.text, evidence:[{message:1, quote:rows[0]!.text}] }
    }
    assert.equal(input.messages.some(m => m.byCurrentRequester), false, "copied label does not prove sender identity")
    return { found:false, language:"en", answer:"", evidence:[] }
  }) })
  assert.match(sent.get("known")!.text, /taking the bus/)
  assert.notEqual(sent.get("unknown")!.text, sent.get("root")!.text); assert.doesNotMatch(sent.get("unknown")!.text, /Robin Hill.*Robin Moss/)

  const named = { ...root, text:fx.ask("2", "What did Robin Hill say?") }
  const stranger = { ...follow("stranger", "Me?", null, named.id), speaker:"Robin Hill" }
  const second = await play(named, [stranger], () => rows, { summarize:noSummary, answer: input => Effect.sync(() => {
    if (input.dialogue) return { found:false, language:"en", answer:"", evidence:[] }
    return { found:true, language:"en", answer:rows[0]!.text, evidence:[{message:1, quote:rows[0]!.text}] }
  }) })
  assert.doesNotMatch(second.sent.get("stranger")!.text, /taking the bus/); assert.equal(second.sent.get("stranger")!.registered, true)
})

test("an unresolved name choice does not veto an unrelated new question in the same window", async () => {
  const root = member("root", fx.ask("2", "What did Robin say?"), actor, 1000)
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
  const root = member("root", fx.ask("6", "What was decided?"), actor, 1000), turn = follow("ref", "Who said that?", photo, root.id)
  const a = member("a", "We chose the library.", actor, 10), b = member("b", "I booked the room.", photo, 11)
  for (const change of [{ id: "copy" }, { text: "I cancelled the room." }, { speakerKey: actor }, { timestamp: 15 }, { threadId: "elsewhere" }, { replyToId: "other" }]) {
    let answers = 0, verifies = 0
    const provider: SummaryProvider = { summarize: noSummary, planFollowUp: () => Effect.succeed({ kind:"reuse" }), answer: () => Effect.sync(() => {
      answers++; return { found:true, language:"en", answer:"They chose and booked the library.", evidence:[{message:1, quote:a.text}, {message:2, quote:b.text}] }
    }), verifyAnswer: () => Effect.sync(() => { verifies++; return true }) }
    const { sent, anchors } = await play(root, [turn], i => i === 1 ? [a, b] : [a, { ...b, ...change }], provider)
    assert.equal(anchors.length, 2); assert.equal(answers, 1); assert.equal(verifies, 1)
    assert.ok(["en", "tr", "sv", "es", "und"].some(code => sent.get("ref")!.text === replyText(code).unconfirmed))
    assert.equal(sent.get("ref")!.registered, true)
  }
  // Position changes alone are allowed: rebind by ID and content, then use the new local labels.
  const { sent } = await play(root, [turn], i => i === 1 ? [a, b] : [member("earlier", "Before that.", actor, 1), a, b], {
    summarize: noSummary, planFollowUp: () => Effect.succeed({ kind:"reuse" }), answer: input => Effect.sync(() => {
      if (input.dialogue) assert.deepEqual(input.messages.map(r => [r.text, r.sourcePosition]), [[a.text, 2], [b.text, 3]])
      return { found:true, language:"en", answer:"They chose and booked the library.", evidence:[{message:1, quote:a.text}, {message:2, quote:b.text}] }
    }), verifyAnswer: () => Effect.succeed(true)
  })
  assert.equal(sent.get("ref")!.registered, true)
})

test("reuse after a context-only turn binds nearest prior citations or fails closed without scanning", async () => {
  const root = member("root", fx.ask("6", "What was decided?"), actor, 1000)
  const a = member("a", "We chose the library.", photo, 10), b = member("b", "I booked the room.", photo, 11)
  const turns = [follow("context", "🪶", actor, "root"), follow("reuse", "📎", actor, "context")]
  for (const mutate of [false, true]) {
    let answerCalls = 0
    const provider: SummaryProvider = { summarize:noSummary,
      planFollowUp: input => Effect.succeed(input.latestUtterance === "🪶"
        ? { kind:"context", answer:"We discussed a displayed exchange." }
        : { kind:"reuse" }),
      verifyFollowUp:() => Effect.succeed(true),
      answer: input => Effect.sync(() => {
        answerCalls++
        if (input.dialogue) {
          assert.deepEqual(input.dialogue.turns.map(t => t.hasCitations), [true, undefined])
          assert.deepEqual(input.messages.map(m => [m.text, m.citedInPreviousAnswer]), [[a.text, true]])
        }
        return { found:true, language:"en", answer:a.text, evidence:[{message:1, quote:a.text}] }
      }), verifyAnswer:() => Effect.succeed(true) }
    const { sent, anchors } = await play(root, turns, read => read === 1 ? [a,b] : [{...a,...(mutate ? {text:"Changed after citation."} : {})},b], provider)
    assert.deepEqual(anchors, ["root", "root"])
    assert.match(sent.get("context")!.text, /displayed exchange/)
    if (mutate) {
      assert.equal(answerCalls, 1, "missing rebound citations do not fall back to a generic scan")
      assert.equal(sent.get("reuse")!.text, replyText("en").unconfirmed)
    } else {
      assert.equal(answerCalls, 2)
      assert.match(sent.get("reuse")!.text, /We chose the library/)
    }
  }
})

test("semantic context replies are checked against displayed report facts; copied names do not prove identity", async () => {
  const root = member("root", fx.ask("72h", "Katılımcıların yüzdesel aktiflik oranları nedir?", {top:10,topics:false}), actor, 1000)
  const rows = Array.from({ length: 60 }, (_, i) => ({
    ...member(String(i), `Synthetic meeting note ${i}.`, i < 30 ? photo : i < 50 ? actor : "key:unnamed", i + 1),
    speaker: i < 30 ? "Ada" : i < 50 ? "rana_OS" : "Participant [aabbccdd]", speakerName: i < 30 ? "Ada" : i < 50 ? "rana_OS" : null
  }))
  const turns = [follow("self", "🌀", actor, "root"), follow("who", "another novel phrase", photo, "root"),
    { ...follow("copied-label", "same arbitrary comment", null, "root"), speaker: "rana_OS" }]
  const provider: SummaryProvider = { windowReasoner: chooseReport, summarize:noSummary, planFollowUp: () => Effect.succeed({ kind:"context", answer:"This displayed report contains computed participation counts." }),
    verifyFollowUp: input => Effect.succeed(input.dialogue.currentRequester !== "rana_OS") }
  const { sent, anchors } = await play(root, turns, () => rows, provider)
  assert.deepEqual(anchors, ["root"], "supported report context does not trigger a transcript scan")
  assert.match(sent.get("self")!.text, /computed participation counts/); assert.match(sent.get("who")!.text, /computed participation counts/)
  assert.doesNotMatch(sent.get("copied-label")!.text, /rana_OS|Ada|unnamed|aabbccdd/)
  assert.doesNotMatch(JSON.stringify([...sent.values()]), /aabbccdd|key:unnamed/)
})

test("malformed plugin plans fail safely and a truthy non-boolean verifier cannot certify context", async () => {
  const root = member("root", fx.ask("3", "Who sent the most messages?", {top:10,topics:false}), actor, 1000)
  const rows = [{ ...member("source", "Synthetic report evidence.", actor, 1), speakerName:"Reader" }]
  const malformed = await play(root, [follow("bad-plan", "🪐", photo, "root")], () => rows, {
    windowReasoner: chooseReport, summarize:noSummary, planFollowUp:() => Effect.succeed({ kind:"context", answer:42 } as never),
    answer:() => Effect.succeed({ found:false, language:"en", answer:"", evidence:[] })
  })
  assert.doesNotMatch(malformed.sent.get("bad-plan")!.text, /42|context/)

  const truthy = await play(root, [follow("bad-verdict", "🪐", photo, "root")], () => rows, {
    windowReasoner: chooseReport, summarize:noSummary, planFollowUp:() => Effect.succeed({ kind:"context", answer:"An unchecked assertion." }),
    verifyFollowUp:() => Effect.succeed("yes" as never)
  })
  assert.doesNotMatch(truthy.sent.get("bad-verdict")!.text, /unchecked assertion/)
})

test("a semantic refinement can focus displayed context, while a new fact returns to the original scoped search", async () => {
  const root = member("root", fx.ask("3", "Who sent the most messages?", {top:10,topics:false}), actor, 1000)
  const rows = [member("a", "The venue has a piano.", photo, 1), member("b", "I booked Studio North.", actor, 2), member("c", "There is a bus every hour.", photo, 3)]
    .map(m => ({ ...m, speaker: "Participant", speakerName: null }))
  const turns = [follow("which", "arbitrary clarification", actor, "root"), follow("two", "second", actor, "which"),
    follow("venue", "new factual claim", photo, "two")]
  let verified = false
  const provider: SummaryProvider = { windowReasoner: chooseReport, summarize:noSummary,
    planFollowUp: input => Effect.succeed(input.latestUtterance === "new factual claim"
      ? { kind:"search", question:"What did the second unnamed participant say about the venue?" }
      : { kind:"context", answer:"This refers to displayed row two.", focus:2 }),
    verifyFollowUp: input => Effect.succeed(input.dialogue.activity?.rows.some(r => r.rank === 2) === true),
    answer: input => Effect.sync(() => {
      assert.equal(input.dialogue?.latestUtterance, "new factual claim")
      assert.match(input.question, /What did the second unnamed participant say about the venue\?$/)
      const report = input.dialogue.activity; assert.equal(report?.focus, 2); assert.equal(report.total, 3)
      assert.doesNotMatch(JSON.stringify(input), /key:actor|key:photographer/)
      const index = input.messages.findIndex(m => m.activityRank === report.focus); assert.equal(input.messages[index]?.text, rows[1]!.text)
      return { found:true, language:"en", answer:"They booked Studio North.", evidence:[{message:index + 1, quote:rows[1]!.text}] }
    }), verifyAnswer: check => Effect.sync(() => (verified = check.dialogue?.activity?.focus === 2 && check.evidence[0]?.activityRank === 2 && check.evidence[0].text === rows[1]!.text)) }
  const { sent, anchors } = await play(root, turns, () => rows, provider)
  assert.deepEqual(anchors, ["root", "root"]); assert.match(sent.get("which")!.text, /displayed row two/)
  assert.match(sent.get("two")!.text, /displayed row two/); assert.equal(verified, true); assert.match(sent.get("venue")!.text, /Studio North/)
})

test("identical comments on sibling replies keep their own requester, row focus and computed share; a refinement recounts the root window", async () => {
  const root = member("root", fx.ask("6", "Who sent the most messages?", {top:10,topics:false}), actor, 1000)
  const rows = [photo, photo, photo, actor, actor, "third"].map((key, i) => ({
    ...member(String(i), "Gösteri için perşembe günü birlikte prova yapacağız.", key, i + 1), speakerName: key === "third" ? null : "Robin"
  }))
  const sibling = "Et cette part-là ?", reaction = "🫴🏼"
  const turns = [follow("a", reaction, actor, "root"), follow("b", reaction, photo, "root"),
    follow("aa", sibling, null, "a"), follow("bb", sibling, null, "b"), follow("fewer", "上の二人だけでいい。", photo, "bb")]
  const readRows = new Set<number>()
  const { sent, anchors } = await play(root, turns, () => rows, { windowReasoner: chooseReport, summarize: noSummary,
    planFollowUp: (input, language) => Effect.sync(() => {
      assert.equal(language?.language, "tr"); const report = input.dialogue.activity!
      if (input.dialogue.turns.length === 3) return { kind:"activity" as const, top:2, topics:false }
      assert.equal(report.total, 6); assert.equal(report.top, 10); assert.equal(report.topics, false)
      assert.equal(input.dialogue.turns[0]!.authorActivityRank, 2)
      if (input.dialogue.turns.length === 2) assert.equal(input.dialogue.turns[1]!.authorActivityRank, report.focus)
      const row = input.dialogue.turns.length === 1 ? report.rows.find(r => r.isCurrentRequester) : report.rows.find(r => r.rank === report.focus)
      assert.ok(row); return { kind:"context" as const, focus:row.rank, answer:`#${row.rank}: ${row.count}/${report.total} (${row.share})` }
    }),
    verifyFollowUp: check => Effect.sync(() => {
      const report = check.dialogue.activity!, row = report.rows.find(r => r.rank === check.focus)!
      readRows.add(row.rank)
      return check.answer === `#${row.rank}: ${row.count}/${report.total} (${row.share})`
    }) })
  assert.deepEqual(anchors, ["root", "root"]); assert.deepEqual(readRows, new Set([1, 2]))
  assert.equal(sent.get("aa")!.text, "#2: 2/6 (%33,3)"); assert.equal(sent.get("bb")!.text, "#1: 3/6 (%50)")
  assert.match(sent.get("fewer")!.text, /Diğer \(1\): 1/); assert.doesNotMatch(sent.get("fewer")!.text, /\n3\./)
})

test("context-only public turns remove the exact requester, author and report hashes before the next model input", async () => {
  const root = { ...member("root",fx.ask("6", "Who sent the most messages?", {top:10,topics:false}),actor,1000), senderHash:"1234abcd" }
  const r = { ...member("row","Synthetic choir rehearsal.",photo,1), senderHash:"cdef1234" }
  const turn = { ...follow("one","🪺",actor,"root"), senderHash:"5678abcd" }
  const followup = { ...follow("two","🕊️",actor,"one"), senderHash:"8899bcde" }
  const { sent, anchors } = await play(root,[turn,followup],()=>[r],{windowReasoner: chooseReport, summarize:noSummary,
    planFollowUp:input=>Effect.sync(()=>{
      if(input.dialogue.turns.length === 2) assert.doesNotMatch(input.dialogue.turns[1]!.reply,/1234abcd|cdef1234|5678abcd/i)
      assert.equal(input.dialogue.activity?.rows[0]?.senderHash, "cdef1234"); assert.equal(input.dialogue.turns[0]?.authorSenderHash,"1234abcd")
      return {kind:"context" as const, answer:"Private: _CDEF1234_, x1234abcd, f5678abcd. Commit: [defaced0]."}
    }),verifyFollowUp:()=>Effect.succeed(true)})
  assert.deepEqual(anchors, ["root"]); assert.doesNotMatch(sent.get("one")!.text,/1234abcd|cdef1234|5678abcd/i); assert.match(sent.get("one")!.text,/defaced0/)
})

test("a terse reply to an ordinary grounded answer inherits the group language and cannot exceed its verification budget", async () => {
  const root = member("root", fx.ask("1", "When do they meet?"), actor, 1000)
  const source = member("source", "Yarın sabah kütüphanede görüşülecek.", photo, 1)
  const turn = follow("reaction", "🪁", photo, "root"), budget = 550
  let plans = 0, verifies = 0
  const { anchors, sent } = await play(root, [turn], () => [source], { summarize:noSummary,
    answer:() => Effect.succeed({found:true, language:"tr", answer:source.text, evidence:[{message:1, quote:source.text}]}),
    planFollowUp:(input, language) => Effect.sync(() => {
      plans++; assert.equal(language?.language, "tr"); assert.equal(input.latestUtterance, "🪁")
      assert.ok(JSON.stringify(input).length <= budget); return {kind:"context" as const, answer:"z".repeat(500)}
    }), verifyFollowUp:() => Effect.sync(() => { verifies++; return true })
  }, budget)
  assert.deepEqual(anchors, ["root"]); assert.equal(plans, 1); assert.equal(verifies, 0)
  assert.equal(sent.get("reaction")!.text, replyText("tr").unconfirmed); assert.equal(sent.get("reaction")!.registered, true)
})

test("a bounded branch retains the latest question even when it consumes the whole question limit", async () => {
  const root = member("root", fx.ask("1", "Why did we choose this room?"), actor, 1000), source = member("original", "It has a piano.", photo, 10)
  const latest = "X".repeat(1976) + " Please explain the end."; assert.equal(latest.length, 2000)
  const turns = Array.from({ length: 6 }, (_, i) => follow(String(i), i === 5 ? latest : `Round ${i} ` + "detail ".repeat(90), actor, i ? String(i - 1) : "root"))
  let checked = false
  const { sent } = await play(root, turns, () => [source], { summarize: noSummary, answer: input => Effect.sync(() => {
    if (input.question === latest) {
      assert.equal(input.dialogue!.turns.length, 6)
      assert.ok(input.dialogue!.turns[0]!.utterance.includes("Why did we choose this room?"))
      assert.ok(input.dialogue!.turns[1]!.utterance.startsWith("Round 0"))
      assert.match(JSON.stringify(input), /Round 4/)
      checked = true
    }
    return { found:true, language:"en", answer:source.text, evidence:[{message:1,quote:source.text}] }
  }) })
  assert.equal(checked, true); assert.equal(sent.size, 7)
})
