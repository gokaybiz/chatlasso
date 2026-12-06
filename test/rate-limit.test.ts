import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { ListenerRateLimit, MAX_RATE_LIMIT, quotaNotice, quotaSubject, RATE_WINDOW_MS } from "../src/core/rate-limit.js"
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
  assert.deepEqual(limit.admit("a"),{kind:"limited",retryAt:300300})
  now=300300
  for(let i=0;i<19;i++) assert.equal(limit.admit("a").kind,"allowed")
  now+=RATE_WINDOW_MS
  limit.prune()
  assert.equal(limit.admit("a").kind,"allowed")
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
  assert.match(quotaNotice("tr",60),/60 saniye/)
  assert.match(quotaNotice("tr",0),/Şimdi/)
})
