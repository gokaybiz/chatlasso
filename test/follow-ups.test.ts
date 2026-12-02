import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core.js"

const latch = () => {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}
const ask: ChatMessage = { chatId:"room", threadId:"room", id:"ask", timestamp:1000, speaker:"Peer", text:"/ask 2 Ayşe neden ayrıldı?", fromSelf:false, isDirect:false, mentionsSelf:false, historical:false }
const quote = (id: string, changes: Partial<ChatMessage> = {}): ChatMessage => ({ ...ask, id, replyToId:"outbound", timestamp:2000, text:"Ayşe Demir", ...changes })

test("a real clarification uses the original anchor, clarified speaker, previous prompt as context and new delivery target", {timeout: 3500}, async t => {
  const done = latch(), replies: string[] = [], reads: ChatMessage[] = [], found: string[] = []
  let push: (m: ChatMessage) => void = () => {}, known: (chat: string, thread: string, id: string) => boolean = () => false
  const driver: ChatDriver = {
    run: (emit, tracked) => Effect.promise(async () => { push = emit; known = tracked!; emit(ask); await done.promise }),
    history: req => Effect.sync(() => { reads.push(req); return {complete:false,messages:[
      { ...ask, id:"d", timestamp:500, speaker:"Ayşe Demir", text:"Tatil için ayrıldım." },
      { ...ask, id:"y", timestamp:600, speaker:"Ayşe Yılmaz", text:"Yarın yola çıkacağım." },
      { ...ask, id:"later", timestamp:1500, text:"Too late for original ask" }
    ]} }),
    reply: (req, text, register) => Effect.sync(() => {
      replies.push(req.id)
      if (req !== ask) { assert.match(text, /Tatil/); return }
      assert.match(text, /Ayşe Demir/); assert.match(text, /Ayşe Yılmaz/)
      register!("outbound"); assert.equal(known("room","room","outbound"),true)
      for (const bad of [quote("pasted",{replyToId:undefined,text}),quote("fake",{replyToId:"other"}),quote("other",{chatId:"else"}),quote("thread",{threadId:"else"}),quote("replay",{historical:true}),quote("dm",{isDirect:true}),quote("echo",{fromSelf:true,selfOrigin:"bot"}),quote("blank",{text:"  "}),quote("oversize",{text:"z".repeat(2001)})]) push(bad)
      push(quote("follow"));push(quote("follow"));push(quote("another-peer",{speaker:"Another peer"}));done.resolve()
    })
  }
  const provider: SummaryProvider = {summarize:()=>Effect.die("unexpected"),answer:x=>Effect.sync(()=>{
    assert.deepEqual(x.messages.map(m=>m.text),["Tatil için ayrıldım.","Yarın yola çıkacağım."])
    assert.match(x.question,/Ayşe neden ayrıldı\?/); assert.match(x.question,/Follow-up: Ayşe Demir/)
    assert.match(x.previousReply!,/Ayşe Yılmaz/); assert.deepEqual(x.participantHints?.map(h=>h.speaker),["Ayşe Demir"])
    found.push(x.question); return {found:true,language:"tr",answer:"Tatil için ayrıldım.",evidence:[{message:1,quote:"Tatil için ayrıldım."}]}
  }),verifyAnswer: x=>Effect.succeed(!!x.previousReply && x.evidence.length===1 && x.evidence[0]!.speaker==="Ayşe Demir")}
  await Effect.runPromise(runBot(driver,provider),{signal:t.signal})
  assert.deepEqual(replies,["ask","follow","another-peer"]); assert.equal(found.length,2); assert.equal(reads.length,3); assert.ok(reads.every(r=>r===ask))
})

test("a synchronous native reply queued before a failed send is revoked; explicit commands still win", {timeout:3500}, async t => {
  const done = latch(), replies: string[] = [], reads: ChatMessage[] = []
  let push: (m: ChatMessage) => void = () => {}
  const driver: ChatDriver = {
    run: emit => Effect.promise(async()=>{push=emit;emit(ask);await done.promise}),
    history: req => Effect.sync(()=>{reads.push(req);return {complete:false,messages:[]}}),
    reply: (req, _, register) => Effect.gen(function*(){
      replies.push(req.id)
      if(req !== ask) return
      register!("outbound");push(quote("before-failure"));push(quote("help",{text:"/help"}));done.resolve()
      return yield* Effect.fail(new Error("synthetic acknowledgement failure"))
    })
  }
  await Effect.runPromise(runBot(driver,{summarize:()=>Effect.die("unused"),answer:()=>Effect.die("no originals")}),{signal:t.signal})
  assert.deepEqual(reads,[ask]);assert.deepEqual(replies,["ask","help"])
})
