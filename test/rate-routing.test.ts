import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"

const row = (id: string, text: string, extra?: Partial<ChatMessage>): ChatMessage => ({
  chatId:"g",threadId:"g",id,text,speaker:"Shared label",timestamp:1800000000000,isDirect:false,fromSelf:false,historical:false,mentionsSelf:false,...extra
})
const no = () => Effect.die("unexpected effect")

test("intake rejects a cross-room sender burst before planning; retries, spoofed names and timestamps do not buy a turn", async () => {
  const root = row("one","@Gokai hello")
  const rows = [root, root, row("ambient","hello"), row("replay","@Gokai hi",{historical:true}),
    row("two","@Gokai hello",{chatId:"elsewhere",threadId:"other",speaker:"Renamed",timestamp:1}),
    row("three","@Gokai what did we decide?",{senderHash:"aaaaaaaa"}),row("four","@Gokai hello"),
    row("fresh","@Gokai hello"),row("local","@Gokai")]
  let plans = 0, answers = 0, reads = 0
  const sent = new Map<string,string>()
  const driver: ChatDriver = {
    run:emit=>Effect.sync(()=>rows.forEach(emit)), memoryIdentity:r=>({namespace:"account",author:r.id==="fresh"?"second":"first"}),
    history:()=>{reads++;return no()},reply:(r,text)=>Effect.sync(()=>{sent.set(r.id,text)})
  }
  await Effect.runPromise(runBot(driver,{summarize:no,
    planIntent:()=>{plans++;return Effect.succeed({kind:"chat",window:null,text:null})},
    answerGeneral:()=>{answers++;return Effect.succeed({status:"answered",answer:"hello"})}
  },{botName:"Gokai",rateLimit:{userRequests:2}}))
  assert.deepEqual([plans,answers,reads],[3,3,3]) // Only admitted answers read ambient context; denied burst entries do not.
  for(const id of ["one","two","fresh"]) assert.equal(sent.get(id),"hello")
  assert.equal(sent.size,5)
  assert.match(sent.get("three")!,/limit|sınır/i)
  assert.match(sent.get("local")!,/@Gokai/)
  assert.equal(sent.has("four"),false,"coalesced, not another auto-reply")
})

test("one accepted request finishes all summary batches and merge; model steps are not charged as new messages", async () => {
  let plans=0, reads=0, writes=0, merges=0
  const sent: string[]=[]
  await Effect.runPromise(runBot({
    run:emit=>Effect.sync(()=>emit(row("root","@Gokai summarize the last three messages"))),
    history:()=>Effect.sync(()=>{reads++;return {complete:true,messages:[1,2,3].map(i=>row(String(i),"a".repeat(90),{timestamp:1700000000000+i}))}}),
    reply:(_,s,cb)=>Effect.sync(()=>{assert.equal(typeof cb,"function");sent.push(s)})
  },{
    planIntent:()=>{plans++;return Effect.succeed({kind:"summary",window:"3",text:null})},
    summarize:()=>{writes++;return Effect.succeed({events:["draft"],participants:[],discussions:[]})},
    merge:()=>{merges++;return Effect.succeed({events:["Final recap."],participants:[],discussions:[]})}
  },{botName:"Gokai",rateLimit:{userRequests:1},maxTranscriptChars:230}))
  assert.deepEqual([plans,reads,writes,merges,sent.length],[1,1,3,1,1])
  assert.match(sent[0]!,/Final recap/);assert.doesNotMatch(sent[0]!,/draft|limit/i)
})

test("a rate-limited native scope reply does not read or consume the prompt; another authenticated author may answer it", async () => {
  let emit!: (r:ChatMessage)=>void, finish!:()=>void, reads=0, plans=0
  const root=row("root","@Gokai summarize the chat"), sent=new Map<string,string>()
  const scopeReply=(id:string)=>row(id,"1",{replyToId:"prompt"})
  const driver:ChatDriver={
    run:push=>Effect.callback<void,Error>(resume=>{emit=push;finish=()=>resume(Effect.void);push(root)}),
    memoryIdentity:r=>({namespace:"test",author:r.id==="b"?"B":"A"}),
    history:r=>Effect.sync(()=>{assert.equal(r,root);reads++;return {complete:true,messages:[row("original","Apples were delivered.",{timestamp:1700000000000})]}}),
    reply:(r,text,id)=>Effect.sync(()=>{sent.set(r.id,text)
      if(r===root){assert(id);id("prompt");emit(scopeReply("a"));emit(scopeReply("b"))}
      if(r.id==="b")finish()
    })
  }
  const p:SummaryProvider={planIntent:()=>{plans++;return Effect.succeed({kind:"summary",window:null,text:null})},
    summarize:()=>Effect.succeed({events:["Apples arrived."],participants:[],discussions:[]})}
  await Effect.runPromise(runBot(driver,p,{botName:"Gokai",rateLimit:{userRequests:1}}),{signal:AbortSignal.timeout(3000)})
  assert.deepEqual([plans,reads,sent.size],[1,1,3])
  assert.match(sent.get("a")!,/limit/i);assert.match(sent.get("b")!,/Apples arrived/)
})

test("a consumed scope ID stays excluded from history but a later addressed request is fresh and bare replies spend no quota", async () => {
  let emit!: (r:ChatMessage)=>void, finish!:()=>void, plans=0, answers=0, tracked!: (chat:string,thread:string,id:string)=>boolean
  const sent=new Map<string,string>()
  const root=row("root","@Gokai summarize the chat")
  const driver:ChatDriver={
    run:(push,isTracked)=>Effect.callback<void,Error>(resume=>{emit=push;tracked=isTracked ?? (()=>false);finish=()=>resume(Effect.void);push(root)}),
    history:()=>Effect.succeed({complete:true,messages:[row("original","Earlier message.",{timestamp:1700000000000})]}),
    reply:(r,text,register)=>Effect.sync(()=>{
      sent.set(r.id,text)
      if(r===root){assert(register);register("prompt");emit(row("first","2",{replyToId:"prompt"}))}
      if(r.id==="first"){assert.equal(tracked("g","g","prompt"),true);emit(row("bare","2",{replyToId:"prompt"}));emit(row("fresh","@Gokai hello",{replyToId:"prompt"}))}
      if(r.id==="fresh")finish()
    })
  }
  await Effect.runPromise(runBot(driver,{
    planIntent:()=>{plans++;return Effect.succeed(plans===1?{kind:"summary",window:null,text:null}:{kind:"chat",window:null,text:null})},
    summarize:()=>Effect.succeed({events:["A recap."],participants:[],discussions:[]}),
    answerGeneral:()=>{answers++;return Effect.succeed({status:"answered",answer:"hello"})}
  },{botName:"Gokai",rateLimit:{userRequests:3}}),{signal:AbortSignal.timeout(3000)})
  assert.deepEqual([plans,answers],[2,1])
  assert.equal(sent.has("bare"),false)
  assert.equal(sent.get("fresh"),"hello")
})

test("a wait notice overtaken by a slow reply expires silently in the lane", async () => {
  const sent: string[] = []
  let plans = 0
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => [row("first", "@Gokai hello"), row("excess", "@Gokai hello"), row("help", "@Gokai")].forEach(emit)),
    history: no,
    reply: r => Effect.gen(function*() {
      if (r.id === "first") yield* TestClock.adjust("5 minutes")
      sent.push(r.id)
    })
  }
  await Effect.runPromise(runBot(driver, { summarize: no,
    planIntent: () => { plans++; return Effect.succeed({ kind: "help", window: null, text: null }) }
  }, { botName: "Gokai", rateLimit: { userRequests: 1 } }).pipe(Effect.provide(TestClock.layer())), { signal: AbortSignal.timeout(3000) })
  assert.deepEqual(sent, ["first", "help"])
  assert.equal(plans, 1)
})

test("a malformed budget fails before listener subscription", async () => {
  let subscribed=false
  const p: SummaryProvider={summarize:no,planIntent:no}
  await assert.rejects(Effect.runPromise(runBot({run:()=>{subscribed=true;return Effect.void},history:no,reply:no},p,
    {botName:"Gokai",rateLimit:{userRequests:0}})),/rate limit/i)
  assert.equal(subscribed,false)
})
