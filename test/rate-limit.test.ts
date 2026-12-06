import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { ListenerRateLimit, MAX_RATE_LIMIT, quotaNotice, quotaSubject, RATE_WINDOW_MS } from "../src/core/rate-limit.js"
import type { ChatDriver, ChatMessage, SummaryProvider } from "../src/core/bot.js"

const never = () => Effect.die("unexpected capability")
const event: ChatMessage = { id:"x",chatId:"one", threadId:"room",timestamp:1, text:"@Gokai hello", speaker:"Name", historical:false, isDirect:false, fromSelf:false, mentionsSelf:false }
const driver: ChatDriver = { run:never, history:never, reply:never }

test("only account/author receipts distinguish users; labels, rooms, timestamps and missing identities cannot buy another allowance", () => {
  const other = { ...event, chatId:"two", threadId:"other", timestamp:10**14, speaker:"New name", speakerKey:"public", senderHash:"12345678" }
  const who = (author:string):ChatDriver => ({ ...driver, memoryIdentity:()=>({ namespace:"account",author }) })
  assert.equal(quotaSubject(who("a"),event), quotaSubject(who("a"),other))
  assert.notEqual(quotaSubject(who("a"),event), quotaSubject(who("b"),event))
  const unknown = quotaSubject(driver,event)
  assert.equal(quotaSubject(driver,other), unknown)
  assert.equal(quotaSubject(who(" "),event), unknown)
  assert.equal(quotaSubject({ ...driver, memoryIdentity:()=>{throw new Error()} },event), unknown)
})

test("rolling request expiry is inclusive at the boundary, denials don't refresh it or allocate a fresh sender bucket", () => {
  let now=100
  const limit = new ListenerRateLimit({userRequests:2,totalCalls:3},()=>now)
  assert.deepEqual(limit.admit("a"),{kind:"allowed",subject:"a"})
  now+=200
  assert.equal(limit.admit("a")?.kind,"allowed")
  assert.deepEqual(limit.admit("a"),{kind:"limited",retryAt:100+RATE_WINDOW_MS})
  assert.equal(limit.admit("a"),undefined)
  assert.equal(limit.admit("b")?.kind,"allowed")
  assert.deepEqual(limit.admit("c"),{kind:"limited",retryAt:100+RATE_WINDOW_MS})
  for(let i=0;i<1000;i++) assert.equal(limit.admit("new"+i),undefined)
  now=99+RATE_WINDOW_MS
  assert.equal(limit.admit("d"),undefined)
  now++
  assert.equal(limit.admit("a")?.kind,"allowed")
  // The second original charge is still in the rolling window, not forgiven by a wall-clock boundary.
  assert.deepEqual(limit.admit("a"),{kind:"limited",retryAt:300+RATE_WINDOW_MS})
})

test("each provider attempt is charged lazily, failures cost quota, no partial result or retry after exhaustion", async () => {
  let now = 0, actual = 0, fallback = 0, done = false
  const quota = new ListenerRateLimit({userCalls:2,totalCalls:4},()=>now)
  const p:SummaryProvider = { summarize(){ actual++; return Effect.fail(new Error("provider failed")) }, merge(){ actual++; return Effect.succeed({events:["done"],participants:[],discussions:[]}) } }
  const result = await Effect.runPromise(quota.run("a",p,q=>Effect.gen(function*(){
    const a = q.summarize("[]")
    assert.equal(actual,0,"merely constructing an effect is free")
    yield* a.pipe(Effect.catch(()=>Effect.void))
    yield* q.merge!([])
    yield* q.merge!([]).pipe(Effect.catch(()=>Effect.sync(()=>{fallback++})))
    done=true
  })))
  assert.deepEqual([result,actual,fallback,done],[RATE_WINDOW_MS,2,0,false])
  assert.equal(await Effect.runPromise(quota.run("b",p,q=>Effect.asVoid(q.merge!([])))),undefined)
  now=RATE_WINDOW_MS
  assert.equal(await Effect.runPromise(quota.run("a",p,q=>Effect.asVoid(q.merge!([])))),undefined)
  assert.equal(actual,4)
})

test("across concurrent jobs only the global number of actual invocations start; every model port is covered", async () => {
  let calls=0
  // A class-based plugin can use its receiver; the same is true of its separately owned window reasoner.
  const reasoner = { name:"window", plan(){ assert.equal(this.name,"window");calls++;return Effect.succeed("passages" as const) },
    write:never, check:never }
  class Plugin {
    summarize = never; windowReasoner = reasoner
    planIntent(){ assert.equal(this.windowReasoner,reasoner);calls++;return Effect.succeed({ kind:"chat" as const,window:null,text:null }) }
  }
  const p = new Plugin(), quota = new ListenerRateLimit({totalCalls:3},()=>10)
  const frame = {question:"?",scope:{window:{kind:"count" as const,count:1},end:"2025-01-01",available:1,complete:true}}
  const outcomes = await Effect.runPromise(Effect.all(Array.from({length:16},(_,i)=>quota.run(String(i),p,q=>Effect.gen(function*(){
    assert.equal(q.verifyFollowUp,undefined)
    yield* q.planIntent!("test")
    yield* q.windowReasoner!.plan(frame)
  }))),{concurrency:"unbounded"}))
  assert.equal(calls,3)
  assert(outcomes.some(until=>until===10+RATE_WINDOW_MS))
})

test("invalid limits fail closed, notices are local", () => {
  for(const n of [0,-1,1.5,NaN,Infinity,MAX_RATE_LIMIT+1]) assert.throws(()=>new ListenerRateLimit({userRequests:n},()=>0))
  assert.match(quotaNotice("tr",60),/60 saniye/)
})
