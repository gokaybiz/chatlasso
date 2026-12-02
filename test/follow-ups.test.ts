import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { AskReplies } from "../src/ask-replies.js"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core.js"

const latch = () => {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}
const ask: ChatMessage = { chatId:"room", threadId:"room", id:"ask", timestamp:1000, speaker:"Peer", speakerKey:"peer-a", text:"/ask 2 Ayşe neden ayrıldı?", fromSelf:false, isDirect:false, mentionsSelf:false, historical:false }
const quote = (id: string, changes: Partial<ChatMessage> = {}): ChatMessage => ({ ...ask, id, replyToId:"outbound", timestamp:2000, text:"Ayşe Demir", ...changes })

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
  const provider: SummaryProvider = {summarize:()=>Effect.die("unexpected"),answer:x=>Effect.sync(()=>{
    assert.deepEqual(x.participantHints?.map(h=>h.speaker), ["Ayşe Demir"])
    assert.ok(x.dialogue); assert.match(x.question, /Follow-up: Ayşe Demir/)
    if (x.dialogue.latestUtterance === "Peki bunu kim söyledi?") {
      assert.deepEqual(x.dialogue.turns.map(t => t.utterance), ["Ayşe neden ayrıldı?", "Ayşe Demir"])
      assert.deepEqual(x.messages.map(m => [m.text, m.citedInPreviousAnswer]), [["Tatil için ayrıldım.", true]])
      assert.match(x.previousReply!, /Tatil/)
    } else {
      assert.deepEqual(x.messages.map(m=>m.text), ["Tatil için ayrıldım.", "Yarın yola çıkacağım."])
      assert.match(x.previousReply!, /Ayşe Yılmaz/); assert.equal(x.dialogue.latestUtterance, "Ayşe Demir")
      assert.equal(x.dialogue.turns.length, 1, "both siblings quoted the original clarification")
      assert.match(x.dialogue.turns[0]!.reply, /Hangi katılımcı/)
      assert.equal(x.dialogue.turns[0]!.authorIsCurrent, x.dialogue.currentRequester === "Peer")
    }
    found.push(x.question); return {found:true,language:"tr",answer:"Tatil için ayrıldım.",evidence:[{message:1,quote:"Tatil için ayrıldım."}]}
  }),verifyAnswer: x=>Effect.succeed(!!x.previousReply && x.evidence.length===1 && x.evidence[0]!.speaker==="Ayşe Demir" && !!x.dialogue)}
  await Effect.runPromise(runBot(driver,provider),{signal:t.signal})
  assert.deepEqual(replies,["ask","follow","another-peer","pronoun"]); assert.equal(found.length,3); assert.equal(reads.length,4); assert.ok(reads.every(r=>r===ask))
})

test("quoting bot notices, non-grounded replies or another member never starts another job", {timeout: 5000}, async t => {
  const base: SummaryProvider = {summarize:()=>Effect.succeed({participants:[],events:[],discussions:[]})}
  const miss = {found:false, language:"en", answer:"", evidence:[]}, row = {...ask, id:"a-peer-message", timestamp:500, text:"Friday was chosen."}
  const cases: {name:string; command?:string; service?:Partial<SummaryProvider>; messages?:ChatMessage[]; budget?:number}[] = [
    {name:"unsupported"}, {name:"provider error",service:{answer:()=>Effect.fail(new Error("fixture"))}},
    {name:"refusal",service:{answer:()=>Effect.succeed({...miss,refused:true})}},
    {name:"unconfirmed",service:{answer:()=>Effect.succeed({...miss,found:true,answer:"a guess"})}},
    {name:"not found with a suggested new command",service:{answer:()=>Effect.succeed(miss)}},
    {name:"smaller window required",service:{answer:()=>Effect.die("oversized record")},budget:20},
    {name:"empty ranking",command:"/ask 2 Who sent the most messages?",messages:[]},
    {name:"help",command:"/help"}, {name:"usage",command:"/ask 0 why?"}, {name:"summary",command:"/summarize 2"},
    {name:"standalone answer",command:"/ask -1 5*5=?",service:{answerGeneral:()=>Effect.succeed({status:"answered",answer:"25"})}}
  ]
  for (const {name,command,service,messages,budget} of cases) {
    const root = {...ask, text:command ?? "/ask 2 What happened?"}, done = latch(), sent:string[]=[]
    let push:(m:ChatMessage)=>void = ()=>{}, tracked:((chat:string,thread:string,id:string)=>boolean)|undefined, extraReads=0
    const driver:ChatDriver = {
      run:(emit,lookup)=>Effect.promise(async()=>{push=emit;tracked=lookup;emit(root);await done.promise}),
      history:()=>Effect.sync(()=>{if(sent.length) extraReads++;return {complete:true,messages:messages ?? [row]}}),
      reply:(m,_text,register)=>Effect.sync(()=>{
        sent.push(m.id)
        if(m !== root) return
        assert.equal(register,undefined,name);assert.equal(tracked!(root.chatId,root.threadId,"outbound"),false,name)
        push(quote("native-reply-to-notice"));push(quote("native-reply-to-member",{replyToId:row.id}));done.resolve()
      })
    }
    await Effect.runPromise(runBot(driver,{...base,...service},{maxTranscriptChars:budget}),{signal:t.signal})
    assert.deepEqual(sent,[root.id],name);assert.equal(extraReads,0,name)
  }
})

test("a request to narrow the evidence *is* a follow-up question even without a question mark", async () => {
  const root = {...ask,text:"/ask 8 What happened?"}, messages = Array.from({length:8},(_,i)=>({...ask,id:String(i),timestamp:i,text:"x".repeat(130)}))
  let eligible=false, reply=""
  const driver:ChatDriver = {run:emit=>Effect.sync(()=>emit(root)),history:()=>Effect.succeed({complete:true,messages}),
    reply:(_,text,register)=>Effect.sync(()=>{reply=text; eligible=!!register;register?.("narrow")})}
  await Effect.runPromise(runBot(driver,{summarize:()=>Effect.die("unexpected"),answer:()=>Effect.die("too many candidates"),
    selectEvidence:x=>Effect.succeed({refused:false,messages:x.messages.map((_,i)=>i+1)})},{maxTranscriptChars:600}))
  assert.match(reply,/Ask about a more specific/);assert.equal(eligible,true)
})

test("a remembered branch expires with its native target and is never inherited by a new run", async t => {
  t.mock.timers.enable({ apis:["Date"], now:1000 })
  const active = new AskReplies(), fresh = new AskReplies()
  const driver: ChatDriver = { run:() => Effect.void, history:() => Effect.die("unused"),
    reply:(_, __, register) => Effect.sync(() => register!("outbound")) }
  await Effect.runPromise(active.send(driver, ask, "answer", {root:ask, question:"Q", window:{kind:"count",count:2}, turns:[]}))
  const target = active.lookup("room", "room", "outbound")!
  assert.ok(active.confirmed(target)); assert.equal(fresh.lookup("room", "room", "outbound"), undefined)
  t.mock.timers.tick(30 * 60_000); assert.equal(active.confirmed(target), false); assert.equal(active.lookup("room", "room", "outbound"), undefined)
})

test("a synchronous native reply queued before a failed send is revoked; explicit commands still win", {timeout:3500}, async t => {
  const done = latch(), replies: string[] = [], reads: ChatMessage[] = []
  let push: (m: ChatMessage) => void = () => {}
  const driver: ChatDriver = {
    run: emit => Effect.promise(async()=>{push=emit;emit(ask);await done.promise}),
    history: req => Effect.sync(()=>{reads.push(req);return {complete:true,messages:[{...ask,id:"src",timestamp:500,text:"It was Friday."}]}}),
    reply: (req, _, register) => Effect.gen(function*(){
      replies.push(req.id)
      if(req !== ask) return
      register!("outbound");push(quote("before-failure"));push(quote("help",{text:"/help"}));done.resolve()
      return yield* Effect.fail(new Error("synthetic acknowledgement failure"))
    })
  }
  await Effect.runPromise(runBot(driver,{summarize:()=>Effect.die("unused"),answer:()=>Effect.succeed({found:true,language:"en",answer:"It was Friday.",evidence:[{message:1,quote:"It was Friday."}]})}),{signal:t.signal})
  assert.deepEqual(reads,[ask]);assert.deepEqual(replies,["ask","help"])
})
