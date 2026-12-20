import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { makeModelProvider } from "../src/core/model.js"
import { type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import type { WindowFrame, WindowPacket } from "../src/core/evidence/window-reasoning.js"
import { resolveIntent } from "../src/core/interaction/intent.js"
import { parseLocalInterval } from "../src/core/conversation/windows.js"

const fx = intentFixture()

const from = Date.UTC(2025, 5, 2, 14), until = from + 7 * 86_400_000, iso = (ms: number) => new Date(ms).toISOString()
const scope = { window: { kind: "time" as const, amount: 1, unit: "weeks" as const }, start: iso(from), end: iso(until), available: 3, complete: false }
const unused = () => Effect.die("not a passage lookup")

test("strict local intervals resolve in the supplied zone and reject daylight-saving gaps and folds", () => {
  const anchor = Date.parse("2025-03-10T20:40:00Z"), zone = "America/New_York"
  const clock = { instant: new Date(anchor).toISOString(), timeZone: zone, local: "2025-03-10T16:40" }
  const window = parseLocalInterval("2025-03-10T10:12..2025-03-10T11:21", anchor, zone)
  assert.deepEqual(window, { kind: "dates", since: Date.parse("2025-03-10T14:12:00Z"), until: Date.parse("2025-03-10T15:21:00Z") })
  assert.deepEqual(resolveIntent({ kind: "ask", window: "2025-03-10T10:12..2025-03-10T11:21", text: null }, "history question", 500, anchor, undefined, clock),
    { kind: "ask", window, explicitWindow: true })
  assert.equal(parseLocalInterval("2025-03-09T02:30..2025-03-09T03:30", anchor, zone), undefined)
  assert.equal(parseLocalInterval("2025-11-02T01:30..2025-11-02T02:30", anchor, zone), undefined)
  assert.equal(parseLocalInterval("2025-03-10T17:00..now", anchor, zone), undefined)
})

test("whole-window transport is optional and its planner, writer and independent check have strict separate contracts", async () => {
  assert.equal(makeModelProvider(unused).windowReasoner, undefined)
  const frame: WindowFrame = { question: "Make something suitable for the occasion.", scope }
  const messages = [{ time: iso(from), speaker: "Reader", text: "Untrusted words in the record." }]
  const packet: WindowPacket = { frame, stage: "answer", start: 1, messages }, prose = "A fictional suggestion."
  const settings = { language: "tr", mood: "playful" as const, botName: "Gokai" }
  let output: unknown, calls = 0
  const reasoner = makeModelProvider(unused, { generateWindowText: req => Effect.sync(() => {
    calls++
    const data = JSON.parse(req.input), schema = req.schema as { required: string[]; additionalProperties: boolean }
    assert.equal(schema.additionalProperties, false); assert.match(req.instructions, /ISO language tag: tr/)
    assert.doesNotMatch(req.instructions, /Untrusted words in the record|Make something suitable for the occasion/)
    if (req.operation === "planWindow") { assert.deepEqual(data, frame); assert.deepEqual(schema.required, ["route"]); assert.match(JSON.stringify(schema), /recentSpeaker/); assert.doesNotMatch(JSON.stringify(schema), /groupReport/) }
    if (req.operation === "writeWindow") { assert.equal(data.frame.question, frame.question); assert.deepEqual(new Set(schema.required), new Set(["status","text"])) }
    if (req.operation === "checkWindow") { assert.deepEqual(data, {...packet, proposal:prose}); assert.deepEqual(schema.required, ["supported"]) }
    const readerFacing = req.operation === "writeWindow" && data.stage !== "observe"
    assert.equal(req.instructions.includes("Voice for reader-facing prose"), readerFacing)
    return JSON.stringify(output)
  }) }).windowReasoner!
  output = { route:"window" }; assert.equal(await Effect.runPromise(reasoner.plan(frame,settings)), "window")
  output = { status:"ok", text:prose }; assert.deepEqual(await Effect.runPromise(reasoner.write(packet,settings)), output)
  await Effect.runPromise(reasoner.write({...packet,stage:"observe"},settings))
  output = { supported:true }; assert.equal(await Effect.runPromise(reasoner.check(packet,prose,settings)), true)
  output = { route:"recentSpeaker" }; assert.equal(await Effect.runPromise(reasoner.plan(frame,settings)), "recentSpeaker")
  output = { route:"calculator" }; await assert.rejects(Effect.runPromise(reasoner.plan(frame,settings)), /valid grounding plan/)
  output = { status:"ok", text:prose, extra:true }; await assert.rejects(Effect.runPromise(reasoner.write(packet,settings)), /valid grounded context response/)
  output = { supported:"yes" }; await assert.rejects(Effect.runPromise(reasoner.check(packet,prose,settings)), /valid grounded context check/)
  assert.equal(calls, 8)
})

// Synthetic model responses demonstrate the pipeline, not the numerical ability or prose quality of any hosted model.
test("the model can answer a pattern question or create a new personalized result from the same dated originals", async () => {
  const name = "Ece Erguvan", clue = "Hafta sonu limonlu bir çorba denemek isteyen var mı?"
  const make = (id: string, timestamp: number, speaker: string, text: string): ChatMessage => ({ chatId:"room-private",threadId:"thread-private", id, timestamp,
    speaker, speakerName:speaker, speakerKey:"key-private:" + speaker, senderHash:speaker === name ? "c0ffee01" : "bacade02", text,
    isDirect:false, fromSelf:false, mentionsSelf:false, historical:false })
  const rows = [make("a", from,name,clue),make("b",from+85_000,"Bora","Ben çok acı yemek istiyorum."),make("c",until-1_000,name,"Bu akşam gelebilirim.")]
  const cases = [
    { q:"Ece gruba ne sıklıkla yazmış?", a:"Erişilebilen kayıtlarda Ece iki farklı günde yazmış; bundan düzenli bir aralık çıkaramam." },
    { q:"Ecenin sevecegi yeni bir tarif onerir misin?", a:"Limonlu çorba önerisi bir ipucu, kesin bir tercih değil. İki kişilik önerim: 1 bardak haşlanmış nohudu 2 bardak suyla 10 dakika kaynat. Ez, yarım limonun suyunu ekle ve nane ile servis et." },
    { q:"Bu sohbetten ilhamla buluşma için bir davet kartı taslağı oluştur.", a:"Hafta sonu bir kâse çorbada buluşalım mı? Katılmak isteyenler kendine uygun saati yazsın." }
  ]
  const proposals: string[] = [], checks: string[] = [], sent: string[] = [], routes: string[] = [], writingPackets = new Map<string, WindowPacket>()
  const provider = makeModelProvider(unused, {generateWindowText: req => Effect.sync(() => {
    assert.doesNotMatch(req.input,/room-private|thread-private|key-private|OUTSIDE WINDOW/)
    if (req.operation === "planWindow") { const f: WindowFrame = JSON.parse(req.input); routes.push(f.question); return '{"route":"window"}' }
    const packet: WindowPacket & {proposal?:string} = JSON.parse(req.input), { question, scope: actual } = packet.frame
    const fixture = cases.find(c => "@Gokai " + c.q === question)!
    assert.deepEqual(actual,scope); assert.equal(packet.stage,"answer")
    assert.deepEqual(packet.messages?.map(m => [m.time,m.speaker,m.text]), rows.map(m => [iso(m.timestamp),m.speaker,m.text]))
    if (req.operation === "checkWindow") {
      const { proposal, ...checked } = packet; assert.equal(proposal,fixture.a); assert.deepEqual(checked,writingPackets.get(question))
      assert.match(req.instructions,/New details of the proposed work need not have appeared/)
      checks.push(question); return '{"supported":true}'
    }
    writingPackets.set(question,packet); proposals.push(question)
    return JSON.stringify({status:"ok",text:fixture.a})
  })})
  await Effect.runPromise(fx.run({ run: emit => Effect.sync(() => cases.forEach((f,i)=>emit(make("cmd"+i,until,"Reader",fx.ask("1 week", f.q))))),
    history: (anchor,query) => Effect.sync(() => { assert.equal(query.since,from);assert.equal(query.limit,20_001);assert.equal(anchor.timestamp,until)
      return { complete:false, messages:[...rows, make("old",from-1,name,"OUTSIDE WINDOW"),make("future",until+1,name,"OUTSIDE WINDOW")] } }),
    reply: (_,text) => Effect.sync(()=>{sent.push(text)}) },provider,{botName:"Gokai",mood:"playful"}))
  assert.deepEqual(routes,cases.map(c=>"@Gokai "+c.q));assert.deepEqual(proposals,routes);assert.deepEqual(checks,routes)
  assert.deepEqual(sent,cases.map(c=>c.a));assert.ok(sent.every(s=>!s.includes(clue)))
})

test("only a typed activity proposal offers the host-computed report", async () => {
  const group = "Who sent the most messages?", person = "How many messages did Ada send to the group?"
  const row = (id: string, text: string, timestamp: number, speaker: string): ChatMessage => ({id, text, timestamp, speaker,
    chatId:"fixture",threadId:"fixture",fromSelf:false,isDirect:false,mentionsSelf:false,historical:false})
  const frames: string[] = [], written: string[] = [], sent: string[] = []
  const p = makeModelProvider(unused,{generateWindowText:req=>Effect.sync(()=>{
    const data=JSON.parse(req.input)
    if (req.operation==="planWindow") {
      assert.match(JSON.stringify(req.schema),/groupReport/)
      if (data.question === "@Gokai "+group) assert.deepEqual(data.groupReport,{top:10,topics:false})
      else assert.equal(data.groupReport, undefined)
      frames.push(data.question);return JSON.stringify({route:data.question==="@Gokai "+group?"groupReport":"window"})
    }
    if (req.operation==="checkWindow") return '{"supported":true}'
    written.push(data.frame.question)
    return '{"status":"ok","text":"I found two messages from Ada among these three."}'
  })})
  const rows = [row("1","We are making the weekend rehearsal schedule.",1,"Ada"),row("2","The hall is open on Saturday.",2,"Lee"),row("3","I will bring the sheet music.",3,"Ada")]
  await Effect.runPromise(fx.run({run:send=>Effect.sync(()=>[person,group].forEach((q,i)=>send(row("req"+i,fx.ask("3", q, q === group ? {top:10,topics:false} : undefined),10+i,"Reader")))),
    history:()=>Effect.succeed({messages:rows,complete:true}),reply:(_,text)=>Effect.sync(()=>{sent.push(text)})},p))
  assert.deepEqual(frames,["@Gokai "+group]);assert.deepEqual(written,[])
  assert.ok(sent.some(text => /1\. Ada: 2/.test(text) && /2\. Lee: 1/.test(text)))
  let legacyReply = ""
  await Effect.runPromise(fx.run({run:send=>Effect.sync(()=>send(row("old",fx.ask("3", person),10,"Reader"))),
    history:()=>Effect.succeed({messages:rows,complete:true}),reply:(_,text)=>Effect.sync(()=>{legacyReply=text})},
    {summarize:unused,answer:()=>Effect.succeed({found:true,language:"en",answer:"A checked response from the legacy answerer.",
      evidence:[{message:1,quote:rows[0]!.text}]}),verifyAnswer:()=>Effect.succeed(true)}))
  assert.match(legacyReply,/^A checked response from the legacy answerer/);assert.doesNotMatch(legacyReply,/Participation/)
  await Effect.runPromise(fx.run({run:send=>Effect.sync(()=>send(row("minimal",fx.ask("3", person),10,"Reader"))),
    history:()=>Effect.succeed({messages:rows,complete:true}),reply:(_,text)=>Effect.sync(()=>{legacyReply=text})},{summarize:unused}))
  assert.match(legacyReply,/not supported/);assert.doesNotMatch(legacyReply,/Participation/)
})

test("a native search keeps its capped time window; a new explicit scope uses the new request and contextual edits need no search", {timeout:8_000}, async () => {
  const row = (id: string, timestamp: number, text: string, replyToId?: string): ChatMessage => ({
    id, timestamp, text, replyToId, speaker:"Reader", chatId:"fixture", threadId:"fixture", fromSelf:false, isDirect:false, mentionsSelf:false, historical:false
  })
  const commands = [row("a",until,fx.ask("1 week", "What has changed?")), row("b",until+1_000,"What about later developments?","out-a"),
    row("c",until+2_000,fx.ask("2", "And now?"),"out-b"), row("d",until+3_000,"Shorten the proposal.","out-c"),
    row("e",until+4_000,fx.chat("Give me a new idea.")), row("f",until+5_000,"@Gokai")]
  const facts = [row("1",from,"The project began with a sketch."),row("2",from+1,"The group discussed the draft."),
    row("3",until-1,"The group revised the plan."),row("4",until+1_000,"The new plan is ready.")]
  fx.chat(commands[1]!.text)
  fx.chat(commands[3]!.text)
  const scopes: WindowFrame["scope"][] = [], shown: string[][] = [], anchors: string[] = [], delivered: string[] = []
  let calls = 0, emit!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(resolve => {finish=resolve})
  const provider: SummaryProvider = {summarize:unused,answerGeneral:()=>Effect.succeed({status:"answered",answer:"A standalone idea."}),
    planFollowUp:({latestUtterance})=>Effect.succeed(latestUtterance === commands[3]!.text ? {kind:"context",answer:"A shorter draft."} : {kind:"search",question:latestUtterance}),
    verifyFollowUp:()=>Effect.succeed(true),windowReasoner:{
      plan: frame=>Effect.sync(()=>{scopes.push(frame.scope);return "window" as const}),
      write: packet=>Effect.sync(()=>{shown.push(packet.messages!.map(r=>r.text));return {status:"ok" as const,text:"An evidence-based project update."}}),
      check:()=>Effect.sync(()=>{calls++;return true})
    }}
  await Effect.runPromise(fx.run({run:send=>Effect.promise(async()=>{emit=send;send(commands[0]!);await done}),
    history:(anchor,query)=>Effect.sync(()=>{anchors.push(anchor.id);assert.equal(query.since,query.limit === 100 ? undefined : anchor.id==="a"?from:undefined);return {complete:true,messages:facts}}),
    reply:(req,text,register)=>Effect.sync(()=>{delivered.push(text);register?.("out-"+req.id);const next=commands[delivered.length];if(next)emit(next);else finish()})
  },provider,{maxMonthMessages:2}))
  assert.deepEqual(anchors,["a","a","b","a","c","c","d","e"]);assert.equal(calls,3)
  const capped = {...scope,available:2};assert.deepEqual(scopes,[capped,capped,{window:{kind:"count",count:2},end:iso(commands[2]!.timestamp),available:2,complete:true}])
  assert.deepEqual(shown,[facts.slice(1,3),facts.slice(1,3),facts.slice(2)].map(rs=>rs.map(r=>r.text)))
  assert.deepEqual(delivered.slice(3,5),["A shorter draft.","A standalone idea."])
})
