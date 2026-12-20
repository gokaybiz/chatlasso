import { intentFixture, chooseReport } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { AskReplies } from "../src/core/conversation/ask-replies.js"
import { type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import { makeModelProvider } from "../src/core/model.js"

const fx = intentFixture()

const latch = () => {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}
const ask: ChatMessage = { chatId:"room", threadId:"room", id:"ask", timestamp:1000, speaker:"Peer", speakerKey:"peer-a", text:fx.ask("2", "Ayşe neden ayrıldı?"), fromSelf:false, isDirect:false, mentionsSelf:false, historical:false }
const quote = (id: string, changes: Partial<ChatMessage> = {}): ChatMessage => ({ ...ask, id, replyToId:"outbound", timestamp:2000, text:"Ayşe Demir", ...changes })
fx.chat("Ayşe Demir")
fx.chat("Peki bunu kim söyledi?")
fx.chat("🪐")

test("a real clarification uses the original anchor, clarified speaker, previous prompt as context and new delivery target", {timeout: 3500}, async t => {
  const done = latch(), replies: string[] = [], reads: ChatMessage[] = [], found: string[] = []
  let push: (m: ChatMessage) => void = () => {}, known: (chat: string, thread: string, id: string) => boolean = () => false
  const driver: ChatDriver = {
    run: (emit, tracked) => Effect.promise(async () => { push = emit; known = tracked!; emit(ask); await done.promise }),
    history: req => Effect.sync(() => { reads.push(req); return {complete:false,messages:[
      { ...ask, id:"d", timestamp:500, speaker:"Ayşe Demir", speakerKey:"member-d", text:"Tatil için ayrıldım." },
      { ...ask, id:"y", timestamp:600, speaker:"Ayşe Yılmaz", speakerKey:"member-y", text:"Yarın yola çıkacağım." },
      { ...ask, id:"later", timestamp:1500, text:"Too late for original ask" }
    ]} }),
    reply: (req, text, register) => Effect.sync(() => {
      replies.push(req.id)
      if (req !== ask) {
        assert.match(text, /Tatil/)
        if (req.id === "follow") {
          register!("chosen-person"); push(quote("pronoun", { replyToId:"chosen-person", text:"Peki bunu kim söyledi?", speaker:"Another peer", speakerKey:"peer-b" }))
        }
        if (req.id === "pronoun") done.resolve()
        return
      }
      assert.match(text, /Ayşe Demir/); assert.match(text, /Ayşe Yılmaz/)
      register!("outbound"); assert.equal(known("room","room","outbound"),true)
      for (const bad of [quote("pasted",{replyToId:undefined,text}),quote("fake",{replyToId:"other"}),quote("quoted-command",{replyToId:ask.id}),quote("quoted-peer",{replyToId:"d"}),quote("other",{chatId:"else"}),quote("thread",{threadId:"else"}),quote("replay",{historical:true}),quote("dm",{isDirect:true}),quote("echo",{fromSelf:true,selfOrigin:"bot"}),quote("blank",{text:"  "}),quote("oversize",{text:"z".repeat(2001)})]) push(bad)
      push(quote("follow"));push(quote("follow"));push(quote("another-peer",{speaker:"Another peer",speakerKey:"peer-b"}))
    })
  }
  const provider: SummaryProvider = {summarize:()=>Effect.die("unexpected"),planFollowUp: input => Effect.succeed({kind:"search", question:input.latestUtterance}),answer:x=>Effect.sync(()=>{
    assert.deepEqual(x.participantHints?.map(h=>h.speaker), ["Ayşe Demir"])
    assert.ok(x.dialogue); assert.match(x.question, /Follow-up: Ayşe Demir/)
    if (x.dialogue.latestUtterance === "Peki bunu kim söyledi?") {
      assert.deepEqual(x.dialogue.turns.map(t => t.utterance), [ask.text, "Ayşe Demir"])
      assert.deepEqual(x.messages.map(m => [m.text, m.citedInPreviousAnswer]), [["Tatil için ayrıldım.", true], ["Yarın yola çıkacağım.", undefined]])
      assert.match(x.previousReply!, /Tatil/)
    } else {
      assert.deepEqual(x.messages.map(m=>[m.text,m.citedInPreviousAnswer]), [["Tatil için ayrıldım.", undefined], ["Yarın yola çıkacağım.", undefined]])
      assert.match(x.previousReply!, /Ayşe Yılmaz/); assert.equal(x.dialogue.latestUtterance, "Ayşe Demir")
      assert.equal(x.dialogue.turns.length, 1, "both siblings quoted the original clarification")
      assert.match(x.dialogue.turns[0]!.reply, /Hangi katılımcı/)
      assert.equal(x.dialogue.turns[0]!.authorIsCurrent, x.dialogue.currentRequester === "Peer")
    }
    found.push(x.question); return {found:true,language:"tr",answer:"Tatil için ayrıldım.",evidence:[{message:1,quote:"Tatil için ayrıldım."}]}
  }),verifyAnswer: x=>Effect.succeed(!!x.previousReply && x.evidence.length===1 && x.evidence[0]!.speaker==="Ayşe Demir" && !!x.dialogue)}
  await Effect.runPromise(fx.run(driver,provider),{signal:t.signal})
  assert.deepEqual(replies,["ask","follow","another-peer","pronoun"]); assert.equal(found.length,3); assert.deepEqual(reads.map(r=>r.id),["ask","ask","follow","ask","another-peer","ask","pronoun","ask"]); assert.ok(reads.filter((_,i)=>i%2===1).every(r=>r===ask))
})

test("bounded semantic hook handles an arbitrary native reaction and rejects unsupported identity claims", {timeout: 5000}, async () => {
  for (const unsupported of [false, true]) {
    const root = { ...ask, text:fx.ask("3", "Who sent the most messages?", {top:10,topics:false}) }, done = latch(), sent:string[] = [], operations:string[] = [], inputs:string[] = []
    let push:(m:ChatMessage)=>void = () => {}
    const provider = makeModelProvider(() => Effect.die("default five-operation hook must not run"), { generateFollowUpText: request => Effect.sync(() => {
      operations.push(request.operation); inputs.push(request.input)
      if (request.operation === "planFollowUp") {
        assert.match(request.instructions, /ISO language tag: en/, "terse reactions inherit the report language")
        const schema = request.schema as { type?: string; required?: readonly string[]; additionalProperties?: boolean }
        assert.equal(schema.type, "object", "planner uses a strict object root")
        assert.deepEqual(schema.required, ["decision"])
        assert.equal(schema.additionalProperties, false)
        return JSON.stringify({ decision: { kind:"context", answer: unsupported
          ? "You are Robin and sent the most messages." : "This report shows the displayed participation counts.", focus:1, question:null, top:null, topics:null } })
      }
      const check = JSON.parse(request.input) as { focus?: number }
      assert.equal(check.focus, 1, "the proposed focus reaches independent verification")
      return JSON.stringify({ supported: unsupported === false })
    }) })
    const originals = [
      { ...ask, id:"source-a", timestamp:10, speaker:"Reader", speakerName:"Reader", speakerKey:"member-a", text:"synthetic one" },
      { ...ask, id:"source-b", timestamp:20, speaker:"Robin", speakerName:"Robin", speakerKey:"member-b", text:"synthetic two" },
      { ...ask, id:"source-c", timestamp:30, speaker:"Robin", speakerName:"Robin", speakerKey:"member-b", text:"synthetic three" }
    ]
    const driver:ChatDriver = {
      run:(emit) => Effect.promise(async()=>{ push=emit; emit(root); await done.promise }),
      history:() => Effect.succeed({ complete:true, messages:originals }),
      reply:(message, text, register) => Effect.sync(()=>{
        sent.push(text)
        if (message === root) { register!("native-report"); push(quote("reaction", { speaker:"Reader", speakerKey:"member-a", text:"🪐", replyToId:"native-report" })) }
        else done.resolve()
      })
    }
    await Effect.runPromise(fx.run(driver, { ...provider, windowReasoner: chooseReport }), { signal:AbortSignal.timeout(3500) })
    assert.deepEqual(operations, ["planFollowUp", "verifyFollowUp"])
    assert.ok(inputs.every(input => input.length <= 60_000), "planner/verifier JSON stays within maxTranscriptChars")
    assert.ok(inputs.every(input => !/speakerKey|source-a|source-b|source-c|native-report|chatId|threadId/.test(input)))
    if (unsupported) assert.doesNotMatch(sent[1]!, /Robin|sent the most/)
    else assert.match(sent[1]!, /displayed participation counts/)
  }
})

test("delivered notices accept a current task without old evidence or operation authority; member replies stay inert", { timeout: 5000 }, async t => {
  const miss = { found: false, language: "en", answer: "", evidence: [] }
  const row = { ...ask, id: "ordinary-member", timestamp: 500, text: "Friday was chosen." }
  const greeting = "Hi"
  fx.chat(greeting) // Register the new unaddressed utterance's ordinary semantic plan.
  const cases: { name: string; command?: string; service?: Partial<SummaryProvider>; messages?: ChatMessage[]; budget?: number }[] = [
    { name: "unsupported" }, { name: "provider error", service: { answer: () => Effect.fail(new Error("synthetic")) } },
    { name: "refusal", service: { answer: () => Effect.succeed({ ...miss, refused: true }) } },
    { name: "unconfirmed", service: { answer: () => Effect.succeed({ ...miss, found: true, answer: "a guess" }) } },
    { name: "not found", service: { answer: () => Effect.succeed(miss) } },
    { name: "smaller window", service: { answer: () => Effect.die("oversized record") }, budget: 20 },
    { name: "empty ranking", command: fx.ask("2", "Who sent the most messages?", {top:10,topics:false}), messages: [] },
    { name: "help", command: "@Gokai" }, { name: "usage", command: fx.ask("0", "why?") },
    { name: "empty summary", command: fx.summary("2") }
  ]
  for (const { name, command, service, messages, budget } of cases) {
    const root = { ...ask, text: command ?? fx.ask("2", "What happened?") }, done = latch()
    const sent: string[] = [], freshQuestions: string[] = [], history: string[] = []
    let push: (m: ChatMessage) => void = () => {}
    const driver: ChatDriver = {
      run: emit => Effect.promise(async () => { push = emit; emit(root); await done.promise }),
      history: request => Effect.sync(() => { history.push(request.id); return { complete: true, messages: messages ?? [row] } }),
      reply: (request, _text, register) => Effect.sync(() => {
        sent.push(request.id); register?.(request === root ? "outbound" : "fresh-output")
        if (request === root) setImmediate(() => {
          push(quote("member-quote", { replyToId: row.id, text: greeting }))
          push(quote("current-task", { text: greeting }))
        })
        else done.resolve()
      })
    }
    const provider: SummaryProvider = {
      summarize: () => Effect.succeed({ participants: [], events: [], discussions: [] }), ...service,
      planFollowUp: () => Effect.die("A notice must not become an evidence/draft branch"),
      answerGeneral: question => Effect.sync(() => { freshQuestions.push(question); return { status: "answered", answer: "A fresh conversational response." } })
    }
    await Effect.runPromise(fx.run(driver, provider, { maxTranscriptChars: budget }), { signal: t.signal })
    assert.deepEqual(sent, [root.id, "current-task"], name)
    assert.deepEqual(freshQuestions, [greeting], name)
    assert.ok(history.slice(history.indexOf("current-task")).every(id => id === "current-task"), name)
  }
})

test("a request to narrow the evidence *is* a follow-up question even without a question mark", async () => {
  const root = {...ask,text:fx.ask("8", "What happened?")}, messages = Array.from({length:8},(_,i)=>({...ask,id:String(i),timestamp:i,text:"x".repeat(130)}))
  let eligible=false, reply=""
  const driver:ChatDriver = {run:emit=>Effect.sync(()=>emit(root)),history:()=>Effect.succeed({complete:true,messages}),
    reply:(_,text,register)=>Effect.sync(()=>{reply=text; eligible=!!register;register?.("narrow")})}
  await Effect.runPromise(fx.run(driver,{summarize:()=>Effect.die("unexpected"),answer:()=>Effect.die("too many candidates"),
    selectEvidence:x=>Effect.succeed({refused:false,messages:x.messages.map((_,i)=>i+1)})},{maxTranscriptChars:600}))
  assert.match(reply,/Ask about a more specific/);assert.equal(eligible,true)
})

test("a remembered branch expires with its native target and is never inherited by a new run", async t => {
  t.mock.timers.enable({ apis:["Date"], now:1000 })
  const active = new AskReplies(), fresh = new AskReplies()
  const driver: ChatDriver = { run:() => Effect.void, history:() => Effect.die("unused"),
    reply:(_, __, register) => Effect.sync(() => register!("outbound")) }
  await Effect.runPromise(active.send(driver, ask, "answer", {kind:"grounded", root:ask, question:"Q", window:{kind:"count",count:2}, language:"tr", turns:[]}))
  const target = active.lookup("room", "room", "outbound")!
  assert.ok(active.confirmed(target)); assert.equal(fresh.lookup("room", "room", "outbound"), undefined)
  t.mock.timers.tick(30 * 60_000); assert.equal(active.confirmed(target), false); assert.equal(active.lookup("room", "room", "outbound"), undefined)
})

test("a synchronous native reply queued before a failed send is revoked; independently addressed requests still run", {timeout:3500}, async t => {
  const done = latch(), replies: string[] = [], reads: ChatMessage[] = []
  let push: (m: ChatMessage) => void = () => {}
  const driver: ChatDriver = {
    run: emit => Effect.promise(async()=>{push=emit;emit(ask);await done.promise}),
    history: req => Effect.sync(()=>{reads.push(req);return {complete:true,messages:[{...ask,id:"src",timestamp:500,text:"It was Friday."}]}}),
    reply: (req, _, register) => Effect.gen(function*(){
      replies.push(req.id)
      if(req !== ask) return
      register!("outbound");push(quote("before-failure"));push(quote("help",{text:"@Gokai"}));done.resolve()
      return yield* Effect.fail(new Error("synthetic acknowledgement failure"))
    })
  }
  await Effect.runPromise(fx.run(driver,{summarize:()=>Effect.die("unused"),answer:()=>Effect.succeed({found:true,language:"en",answer:"It was Friday.",evidence:[{message:1,quote:"It was Friday."}]})}),{signal:t.signal})
  assert.deepEqual(reads,[ask,ask]);assert.deepEqual(replies,["ask","help"])
})
