import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { answerQuestion, type TranscriptRecord } from "../src/core/evidence/questions.js"
import { windowBatches, type WindowScope, type WindowPacket, type WindowReasoner, type WindowFrame } from "../src/core/evidence/window-reasoning.js"

const scope: WindowScope = { window: { kind: "time", amount: 7, unit: "days" }, start: "2025-01-01T00:00:00.000Z", end: "2025-01-08T00:00:00.000Z", available: 2, complete: true }
const messages: TranscriptRecord[] = [
  { time: "2025-01-02T00:00:00.000Z", speaker: "Ada", text: "Morning, everyone." },
  { time: "2025-01-05T00:00:00.000Z", speaker: "Ada", text: "I will join later." }
]
const run = (maxChars = 20_000) => {
  const calls: string[] = []
  const reasoner = {
    plan: () => Effect.succeed("window" as const),
    write: (packet: { stage: string; messages?: readonly TranscriptRecord[] }) => Effect.sync(() => {
      calls.push(`write:${packet.stage}:${packet.messages?.length ?? 0}`)
      return { status: "ok" as const, text: "Ada posted on two different days [1, 2]." }
    }),
    check: (packet: { stage: string }, proposal: string) => Effect.sync(() => {
      calls.push(`check:${packet.stage}:${proposal}`); return true
    })
  }
  return Effect.runPromise(answerQuestion({ answer: () => Effect.die("passages should not run"), windowReasoner: reasoner },
    { question: "How regularly did Ada post?", windowScope: scope, messages }, { kind: "time", max: 20 }, maxChars, "en").pipe(
      Effect.map(reply => ({ reply, calls }))
    ))
}

test("generic question can use an optional verified whole-window model path", async () => {
  const { reply, calls } = await run()
  assert.match(reply.text, /Ada posted on two different days/)
  assert.deepEqual(calls, ["write:answer:2", "check:answer:Ada posted on two different days."])
})

test("window batching is disjoint, chronological, exhaustive, and accounts for exact JSON budget", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ time: messages[0]!.time, speaker: "Ada", text: `${i}: ${"x".repeat(80)}` }))
  const batches = windowBatches({ question: "sequence?", scope }, rows, 2_500, 300)
  assert.ok(batches && batches.length > 1)
  assert.deepEqual(batches.flatMap(b => b.messages.map(m => m.text)), rows.map(m => m.text))
  assert.deepEqual(batches.map(b => b.start), batches.map((_, i) => batches!.slice(0, i).reduce((n, b) => n + b.messages.length, 1)))
  for (const batch of batches) assert.ok(JSON.stringify({ frame: { question: "sequence?", scope }, stage: "observe", start: batch.start, messages: batch.messages }).length <= 2_200)
})

test("each disjoint batch is checked against its own originals before combining; rejection never becomes a partial answer", async () => {
  const max = 2_500, rows = Array.from({length:78}, (_, i) => ({...messages[i % 2]!, text:`Row ${i} uses "quoted" text.\n` + "abc ".repeat(24)}))
  const frame: WindowFrame = {question:"Turn this sequence into a retrospective.",scope:{...scope,available:rows.length,complete:false}}
  for (const mode of ["success","reject batch","truthy final check","refused note","oversized note set"] as const) {
    const seen: TranscriptRecord[] = [], notes: string[] = [], checked: WindowPacket[] = []
    let combined = false, delivered = ""
    const reasoner: WindowReasoner = {
      plan: f => Effect.sync(() => {assert.deepEqual(f,frame);return "window" as const}),
      write: packet => Effect.sync(() => {
        assert.ok(JSON.stringify(packet).length <= max); assert.equal(packet.frame.scope.complete,false)
        if (packet.stage === "observe") {
          assert.equal(packet.start,seen.length + 1);seen.push(...packet.messages)
          if (mode === "refused note" && notes.length === 1) return {status:"refused" as const,text:""}
          const text = mode === "oversized note set" ? "x".repeat(450) : "Fact for disjoint batch " + packet.start
          notes.push(text);return {status:"ok" as const,text}
        }
        assert.equal(packet.stage,"combine");assert.equal(seen.length,rows.length)
        assert.deepEqual(packet.notes!.map(n=>n.text),notes);combined = true
        delivered = "A synthesis that wasn't present in the originals."
        return {status:"ok" as const,text:delivered}
      }),
      check: (packet,proposal) => Effect.sync(() => {
        assert.ok(JSON.stringify({...packet,proposal}).length <= max);checked.push(packet)
        if (packet.stage === "combine") return mode === "truthy final check" ? "true" as unknown as boolean : true
        assert.equal(proposal,notes.at(-1));return mode !== "reject batch" || notes.length !== 2
      })
    }
    const result = await Effect.runPromise(answerQuestion({answer:()=>Effect.die("no passage fallback"),windowReasoner:reasoner},
      {question:frame.question,windowScope:frame.scope,messages:rows},{kind:"time",max:20_000},max,"en"))
    if (mode === "success") {
      assert.deepEqual(seen,rows);assert.ok(notes.length>1);assert.equal(checked.length,notes.length+1)
      assert.equal(result.text,delivered);assert.equal(result.sourcePositions,undefined)
    } else {
      assert.notEqual(result.followUp,"answer");assert.notEqual(result.text,delivered);assert.doesNotMatch(result.text,/couldn't find|Row \d/)
      assert.equal(combined,mode==="truthy final check")
      if (mode==="refused note" || mode==="reject batch") assert.equal(result.followUp,null)
      if (mode==="reject batch") {assert.ok(seen.length < rows.length);assert.ok(result.text.includes(`the ${seen.length} messages I checked`))}
    }
  }
})

test("a quote-only verdict can repair a restricted reference in prose, but cannot fetch unseen originals or publish a rejected draft", async () => {
  const rows = [...messages, {...messages[0]!,text:"Unseen and unrelated."}], positions = [2]
  for (const confirmed of [false,true]) {
    let repair = 0, checks = 0
    const reasoner: WindowReasoner = {plan:()=>Effect.die("no fresh search on referenceOnly"),
      write: packet => Effect.sync(() => {repair++;assert.equal(packet.basis,"cited");assert.deepEqual(packet.messages,[{...rows[1],sourcePosition:2}])
        assert.ok(!JSON.stringify(packet).includes("Unseen"));return {status:"ok" as const,text:"It was a plan to join, not a confirmed arrival."}}),
      check: (p,proposal) => Effect.sync(()=>{checks++;assert.equal(p.basis,"cited");assert.match(proposal,/a plan to join/);return confirmed})
    }
    const reply = await Effect.runPromise(answerQuestion({windowReasoner:reasoner,
      answer:()=>Effect.succeed({found:true,language:"en",answer:"The speaker joined.",evidence:[{message:1,quote:"join later"}]}),
      review:()=>Effect.succeed({verdict:"quotes",quotes:[1]})},
      {question:"Did the speaker actually arrive?",messages:rows,windowScope:{...scope,available:rows.length}},
      {kind:"time",max:20_000},2_000,"en",{positions,referenceOnly:true}))
    assert.equal(repair,1);assert.equal(checks,1);assert.equal(reply.followUp,confirmed?"answer":null)
    assert.deepEqual(reply.sourcePositions,confirmed?[2]:undefined);assert.doesNotMatch(reply.text,/I will join later|The speaker joined/)
  }
})

test("unusable plan, enormous original or over-budget frame never falls through to an irrelevant quote", async () => {
  const trap=()=>Effect.die("must not submit an oversized packet or use the passage path")
  const input={question:"q",messages,windowScope:scope}
  await assert.rejects(Effect.runPromise(answerQuestion({answer:trap,windowReasoner:{plan:()=>Effect.succeed("other" as never),write:trap,check:trap}},
    input,{kind:"time",max:100},2000,"en")))
  let planned=0
  const reasoner: WindowReasoner={plan:()=>Effect.sync(()=>{planned++;return "window" as const}),write:trap,check:trap}
  const run=(q:string,text:string)=>Effect.runPromise(answerQuestion({windowReasoner:reasoner},{...input,question:q,messages:[{...messages[0]!,text}]},
    {kind:"time",max:100},600,"en"))
  assert.notEqual((await run("q","x".repeat(700))).followUp,"answer")
  assert.notEqual((await run("q".repeat(700),"x")).followUp,"answer");assert.equal(planned,1)
})
