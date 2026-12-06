import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { ListenerRateLimit, MAX_RATE_LIMIT, quotaNotice, quotaSubject, RATE_WINDOW_MS } from "../src/core/runtime/rate-limit.js"
import type { ChatDriver, ChatMessage } from "../src/core/bot.js"

const never = () => Effect.die("unexpected capability")
const event: ChatMessage = { id:"x",chatId:"one", threadId:"room",timestamp:1, text:"@Gokai hello", speaker:"Name", historical:false, isDirect:false, fromSelf:false, mentionsSelf:false }
const driver: ChatDriver = { run:never, history:never, reply:never }

test("only authenticated receipts distinguish users; labels, rooms, timestamps and missing identities cannot buy another allowance", () => {
  const other = { ...event, chatId:"two", threadId:"other", timestamp:10**14, speaker:"New name", speakerKey:"public", senderHash:"12345678" }
  const who = (author:string):ChatDriver => ({ ...driver, memoryIdentity:()=>({ namespace:"account",author }) })
  assert.equal(quotaSubject(who("a"),event), quotaSubject(who("a"),other))
  assert.notEqual(quotaSubject(who("a"),event), quotaSubject(who("b"),event))
  const unknown = quotaSubject(driver,event)
  assert.equal(quotaSubject(driver,other), unknown)
  assert.equal(quotaSubject(who(" "),event), unknown)
  assert.equal(quotaSubject({ ...driver, memoryIdentity:()=>{throw new Error()} },event), unknown)
})

test("20 per five minutes by default, one local cooldown per burst; exact rolling expiry and no penalty extension", () => {
  let now=100
  const limit = new ListenerRateLimit(undefined,()=>now)
  assert.equal(RATE_WINDOW_MS,300_000)
  assert.equal(limit.admit("a").kind,"allowed")
  now+=200
  for(let i=1;i<20;i++) assert.equal(limit.admit("a").kind,"allowed")
  assert.deepEqual(limit.admit("a"),{kind:"limited",retryAt:300100})
  now=300099
  for(let i=0;i<100;i++) assert.equal(limit.admit("a").kind,"quiet")
  now++
  assert.equal(limit.admit("a").kind,"allowed")
  assert.equal(limit.admit("a").kind,"quiet","one reopened slot does not rearm the warning")
  now=300300
  for(let i=0;i<19;i++) assert.equal(limit.admit("a").kind,"allowed")
  now+=RATE_WINDOW_MS
  limit.prune()
  assert.equal(limit.admit("a").kind,"allowed")
})

test("continued denials mute only reminders; slots still open and a later independent burst may warn once", () => {
  let now=0
  const quota=new ListenerRateLimit({userRequests:1},()=>now)
  assert.equal(quota.admit("a").kind,"allowed")
  now=RATE_WINDOW_MS-1
  assert.deepEqual(quota.admit("a"),{kind:"limited",retryAt:RATE_WINDOW_MS})
  assert.equal(quota.admit("b").kind,"allowed")
  assert.equal(quota.admit("b").kind,"limited","another user's notice is independent")
  for(const window of [1,2]){
    now=window*RATE_WINDOW_MS
    quota.prune()
    assert.equal(quota.admit("a").kind,"allowed")
    now++
    assert.equal(quota.admit("a").kind,"quiet")
    if(window===1){ now=2*RATE_WINDOW_MS-1; assert.equal(quota.admit("a").kind,"quiet") }
  }
  now=3*RATE_WINDOW_MS
  assert.equal(quota.admit("a").kind,"allowed")
  now++ // exactly five minutes since A's last denied turn
  assert.deepEqual(quota.admit("a"),{kind:"limited",retryAt:4*RATE_WINDOW_MS})
  assert.equal(quota.admit("a").kind,"quiet")
})

test("one user's full window cannot consume another's: no global usage ceiling", () => {
  const limiter=new ListenerRateLimit({userRequests:2},()=>0)
  for(let i=0;i<150;i++){
    const user=String(i)
    assert.equal(limiter.admit(user).kind,"allowed")
    assert.equal(limiter.admit(user).kind,"allowed")
    assert.equal(limiter.admit(user).kind,"limited")
  }
  assert.equal(limiter.admit("fresh").kind,"allowed")
})

test("invalid settings fail before subscribing; cooldown notices need no model", () => {
  for(const n of [0,-1,1.5,NaN,Infinity,MAX_RATE_LIMIT+1]) assert.throws(()=>new ListenerRateLimit({userRequests:n},()=>0))
  assert.match(quotaNotice("tr",60)!,/60 saniye/)
  assert.equal(quotaNotice("tr",0),undefined)
})
