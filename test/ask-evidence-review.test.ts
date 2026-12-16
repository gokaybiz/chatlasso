import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import { answerQuestion, type AnswerVerification, type TranscriptRecord } from "../src/core/evidence/questions.js"
import { fitDialogue } from "../src/core/conversation/dialogue.js"
import { makeModelProvider } from "../src/core/model.js"

const fx = intentFixture()

const plan = "I plan to visit the library.", overclaim = "Dara visited the library."
const q = "What did Dara do today?", end = Date.UTC(2025, 1, 2, 0, 3), windowEnd = new Date(end).toISOString()
const msg = (id: string, timestamp: number, speaker: string, text: string): ChatMessage => ({ chatId:"club", threadId:"club", id,
  timestamp, text, speaker, historical:true, fromSelf:false, isDirect:false, mentionsSelf:false })
const originals = Array.from({length:600}, (_,i) => i === 450 ? msg("plan", end - 200, "Dara", plan) :
  msg(`note-${i}`, end - 650 + i, "Peer", `We're discussing the rehearsal schedule in the hall. Note ${i}.`))
const proposal = (message: number, quote: string) => ({found:true, language:"en", answer:overclaim, evidence:[{message, quote}]})

// Exercise the real history filter, batching, local index insertion, selected slice and support-check boundary.
test("count and rolling-day questions: search 600, show three, verify sourcePosition 451, and publish only the supported plan", async () => {
  for (const window of ["600", "1 day"]) {
    const root = { ...msg("request", end, "Reader", fx.ask(window, q)), historical:false, speakerKey:"reader-private", senderHash:"FEDC9876" }
    let scanned = 0, batches = 0, answered = 0, reviewed = 0, repairs = 0, checks = 0, sent = ""
    const narrower = "Dara said she planned a library visit; the visit itself is unconfirmed."
    const cutoff = end - 86_400_000, hash = "abcde456"
    const rows = originals.map(m => m.id === "plan" ? { ...m, speakerKey:"driver-private-person", senderHash:hash } : m)
    rows[0] = { ...rows[0]!, timestamp:cutoff } // inclusive lower bound
    const provider = makeModelProvider(req => Effect.sync(() => {
      assert.doesNotMatch(req.input, /driver-private|reader-private|Outside this window/)
      assert.ok(req.input.length <= 9_000)
      const d = JSON.parse(req.input) as {windowEnd:string; requesterSenderHash:string; messages:(TranscriptRecord & {index:number})[]}
      assert.equal(d.windowEnd, windowEnd); assert.equal(d.requesterSenderHash, "fedc9876")
      if (req.operation === "selectEvidence") {
        assert.match(req.instructions, /UTC cutoff/); batches++; scanned += d.messages.length
        return JSON.stringify({refused:false, messages:d.messages.filter(m=>m.text===plan).map(m=>m.index)})
      }
      assert.equal(req.operation, "answer"); answered++
      assert.deepEqual(d.messages.map(m=>[m.index,m.sourcePosition]), [[1,450],[2,451],[3,452]])
      assert.equal(d.messages[1]!.senderHash, hash)
      return JSON.stringify({...proposal(451, "plan to visit"), refused:false})
    }), {generateAnswerReviewText:req=>Effect.sync(()=>{
      reviewed++; assert.equal(req.operation, "reviewAnswer"); assert.match(req.instructions, /plan is not a completed action/)
      const d = JSON.parse(req.input) as AnswerVerification
      assert.equal(d.windowEnd,windowEnd); assert.equal(d.requesterSenderHash,"fedc9876"); assert.equal(d.answer, overclaim); assert.equal(d.evidence.length,1)
      assert.deepEqual([d.evidence[0]!.speaker,d.evidence[0]!.sourcePosition,d.evidence[0]!.text,d.evidence[0]!.quote,d.evidence[0]!.senderHash],
        ["Dara",451,plan,"plan to visit",hash]); return JSON.stringify({verdict:"quotes",quotes:[1]})
    }), generateWindowText:req=>Effect.sync(()=>{
      const data = JSON.parse(req.input)
      if (req.operation === "planWindow") return '{"route":"passages"}'
      assert.equal(data.basis,"cited"); assert.equal(data.stage,"answer"); assert.equal(data.frame.scope.available,600)
      assert.equal(data.frame.scope.start,window === "1 day" ? new Date(cutoff).toISOString() : undefined)
      assert.deepEqual(data.messages.map((m:TranscriptRecord)=>[m.sourcePosition,m.text,m.speaker,m.senderHash]),[[451,plan,"Dara",hash]])
      if (req.operation === "writeWindow") { repairs++; return JSON.stringify({status:"ok",text:narrower}) }
      checks++; assert.equal(data.proposal,narrower); return '{"supported":true}'
    })})
    await Effect.runPromise(fx.run({ run: emit=>Effect.sync(()=>emit(root)), history:(anchor,query)=>Effect.sync(()=>{
      assert.equal(anchor,root); assert.equal(query.since, window === "600" ? undefined : cutoff)
      return { complete:true, messages:[msg("too-old",cutoff-1,"Peer","Outside this window"),...rows,msg("future",end+1,"Dara","Outside this window")] }
    }), reply:(_,s,register)=>Effect.sync(()=>{assert.ok(register);sent=s}) },provider,{maxTranscriptChars:9000}))
    assert.deepEqual([scanned,answered,reviewed,repairs,checks],[600,1,1,1,1]); assert.ok(batches>1)
    assert.equal(sent, narrower)
  }
})

const record = (text: string, sourcePosition?: number): TranscriptRecord => ({ speaker:"Dara", time:windowEnd, text, sourcePosition })
test("a citation repair never imports a source the answerer was not shown or resolves duplicate/changed evidence by guessing", async () => {
  const window = Array.from({length:600},(_,i)=>record(i===450 ? plan : `Original note ${i}.`))
  for (const variant of ["absent from slice", "duplicate outside slice", "changed quote", "out of window", "no reviewer", "valid"] as const) {
    const rows = [...window]
    if (variant === "duplicate outside slice") rows[12] = {...record(`Yesterday: ${plan}`),speaker:"Finch"}
    let checks = 0
    const result = await Effect.runPromise(answerQuestion({answer:shown=>Effect.sync(()=>{
      assert.equal(shown.messages.length, 1)
      return proposal(variant === "out of window" ? 601 : 451, variant === "changed quote" ? "I went to the library." : plan)
    }), ...(variant === "no reviewer" ? {} : {verify:()=>Effect.sync(()=>{checks++;return true})})},
    {question:q,messages:rows}, {kind:"count",max:600}, 9000,"en", {referenceOnly:true,positions:[variant === "absent from slice" ? 450 : 451]}))
    assert.equal(checks, variant === "valid" ? 1 : 0, variant)
    assert.equal(result.followUp, variant === "valid" ? "answer" : null, variant)
    if (variant !== "valid") assert.doesNotMatch(result.text, /library/, variant)
  }
  // Slot 2 and window address 2 designate *different* shown messages containing the same quote.
  const same = [record(plan,2),record(plan,7)]
  const ambiguous = await Effect.runPromise(answerQuestion({answer:()=>Effect.succeed(proposal(2,plan)),verify:()=>Effect.die("ambiguous")},
    {question:q,messages:same},{kind:"count",max:10},9000,"en"))
  assert.equal(ambiguous.followUp,null)
  // With ordinary local indexes, repeated text is fine: no repair, selected slot is unambiguous.
  const correct = await Effect.runPromise(answerQuestion({answer:()=>Effect.succeed(proposal(2,plan)),verify:v=>Effect.succeed(v.evidence[0]?.speaker === "Finch")},
    {question:q,messages:[record(plan),{...record(plan),speaker:"Finch"}]},{kind:"count",max:2},9000,"en"))
  assert.equal(correct.followUp,"answer"); assert.deepEqual(correct.sourcePositions,[2])
})

test("an unusable proposed citation from a legacy batch is not reported as a genuine empty search", async () => {
  const messages = Array.from({length:12}, (_,i)=>record(`Rehearsal note ${i}.`))
  let calls = 0
  const result = await Effect.runPromise(answerQuestion({answer:()=>Effect.sync(()=>{
    calls++
    return calls === 1 ? proposal(1,"Not an original.") : {found:false,language:"en",answer:"",evidence:[]}
  })}, {question:"Departure?",messages},{kind:"count",max:20}, 275,"en"))
  assert.ok(calls>1); assert.equal(result.followUp,null)
  assert.match(result.text,/couldn't verify.*Departure\?.*12 messages/); assert.doesNotMatch(result.text,/couldn't find|visited the library/)
})

test("review selects exactly the cited whole originals; malformed or irrelevant results never post a claim", async () => {
  const messages = [record("The tint is blue.",11),record(plan,15)], input = {question:q,messages}, window = {kind:"count" as const,max:20}
  const reply = (decision:unknown, rows=messages) => Effect.runPromise(answerQuestion({
    answer:()=>Effect.succeed({...proposal(1,"tint"),evidence:[{message:1,quote:"tint"},{message:2,quote:"plan"}]}),
    review:()=>Effect.succeed(decision as never),verify:()=>Effect.die("only one check")
  }, {...input,messages:rows}, window,9000,"en"))
  const narrower = await reply({verdict:"quotes",quotes:[2]})
  assert.match(narrower.text,/couldn't verify/); assert.equal(narrower.followUp,null); assert.equal(narrower.sourcePositions,undefined)
  const withheld = await reply({verdict:"insufficient",quotes:[]})
  assert.equal(withheld.followUp,null); assert.match(withheld.text,/couldn't verify/); assert.doesNotMatch(withheld.text,/tint|library/)
  for (const decision of [{verdict:"quotes",quotes:[]},{verdict:"quotes",quotes:[1,1]},{verdict:"quotes",quotes:[3]},
    {verdict:"quotes",quotes:[0]},{verdict:"quotes",quotes:[1.5]},{verdict:"answer",quotes:[1]},
    {verdict:"insufficient",quotes:[1]},{verdict:"answer",quotes:[],extra:true}]) await assert.rejects(reply(decision))
  await assert.rejects(reply({verdict:"quotes",quotes:[2]},[messages[0]!,record("plan".padEnd(301,"x"),15)]))
})

test("the same originals and relative question on different dates get distinct anchored inputs; compaction keeps the cutoff", async () => {
  const original = msg("same", end-1,"Peer","We rehearsed the new arrangement together."), inputs: unknown[] = []
  for (const t of [end, end+86_400_000]) {
    const root = {...msg("root",t,"Reader",fx.ask("20", q)),historical:false}
    const provider: SummaryProvider = {summarize:()=>Effect.die("unused"),answer:input=>Effect.sync(()=>{
      inputs.push(input); return {found:false,language:"en",answer:"",evidence:[]}
    })}
    await Effect.runPromise(fx.run({run:emit=>Effect.sync(()=>emit(root)),history:()=>Effect.succeed({complete:true,messages:[original]}),reply:()=>Effect.void},provider))
  }
  const expected = {question:fx.ask("20", q),messages:[{speaker:original.speaker,text:original.text,time:new Date(original.timestamp).toISOString()}]}
  const ambientContext = { coverage: "complete", notes: [], messages: [
    { role: "human", speaker: "Peer", text: original.text },
    { role: "human", speaker: "Reader", text: fx.ask("20", q) }
  ] }
  assert.deepEqual(inputs,[{...expected,ambientContext,windowEnd},{...expected,ambientContext,windowEnd:new Date(end+86_400_000).toISOString()}])
  const compact = fitDialogue({question:q, windowEnd, dialogue:{turns:[{utterance:"earlier",author:"Reader",reply:"x".repeat(500)}],
    latestUtterance:q,currentRequester:"Reader"}}, candidate=>JSON.stringify(candidate).length < 20)
  assert.equal(compact.windowEnd,windowEnd)
})

test("malformed structured review stays a recoverable provider failure, not an ordinary search miss or a dead listener", async () => {
  const provider = makeModelProvider(()=>Effect.succeed(JSON.stringify({...proposal(1,"plan"),refused:false})),{
    generateAnswerReviewText:()=>Effect.succeed('{"verdict":"quotes","quotes":[42]}')})
  const check:AnswerVerification = {question:q,answer:overclaim,evidence:[{...record(plan),quote:"plan"}]}
  await assert.rejects(Effect.runPromise(provider.reviewAnswer!(check)), /review slots/)
  const outgoing:string[] = []
  await Effect.runPromise(fx.run({run:emit=>Effect.sync(()=>{
    for (const [i,text] of [fx.ask("1", q),"@Gokai"].entries()) emit({...msg(String(i), end+i, "Reader",text), historical:false})
  }), history:()=>Effect.succeed({messages:[msg("src",end-1,"Dara",plan)],complete:true}),
  reply:(_,s)=>Effect.sync(()=>{outgoing.push(s)})},provider))
  assert.match(outgoing[0]!,/couldn't check/); assert.match(outgoing[1]!,/@Gokai/)
  assert.equal(makeModelProvider(()=>Effect.die("legacy")).reviewAnswer, undefined)
})
