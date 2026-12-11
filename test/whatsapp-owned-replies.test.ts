import assert from "node:assert/strict"
import test from "node:test"
import { EventEmitter } from "node:events"
import { Effect } from "effect"
import { proto, type WAMessage } from "@whiskeysockets/baileys"
import type { ChatMessage } from "../src/core/message.js"
import { makeReplyReceipt, type ReplyReceipt } from "../src/core/ports/capabilities.js"
import { makeWhatsAppReply } from "../src/adapters/msgplatforms/whatsapp/delivery.js"
import { WhatsAppAttribution } from "../src/adapters/msgplatforms/whatsapp/attribution.js"
import type { Socket } from "../src/adapters/msgplatforms/whatsapp/transport.js"

const source = (sequence: number, revision?: number): ChatMessage => ({ chatId:"room@g.us", threadId:"room@g.us", id:"source", timestamp:1,
  sequence, speaker:"peer", speakerKey:"speaker-key", speakerName:"peer", text:"question", fromSelf:false, isDirect:false, mentionsSelf:false,
  historical:false, ...(revision === undefined ? {} : { revision:{ sequence:revision, editedAt:revision } }) })
const nativeRaw: WAMessage = { key:{ remoteJid:"room@g.us", participant:"2222@lid", id:"source", fromMe:false }, message:{conversation:"question"} }
const run = (effect: Effect.Effect<void, Error>) => Effect.runPromise(effect)
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  const epoch = {}, controller = new AbortController(), ids = new Set<string>()
  const calls: { kind:string; id:string; body:unknown }[] = []
  let current = true, now = 0
  let send: () => Promise<void> = async () => {}, edit: () => Promise<void> = async () => {}
  const socket: Socket = { user:{ id:"9999:1@s.whatsapp.net" }, ev: new EventEmitter(),
    groupFetchAllParticipating: async () => ({}), requestPairingCode: async () => { throw Error("No pairing") },
    fetchMessageHistory: async () => { throw Error("No history") }, end: async () => {},
    sendMessage: async (_chat, body, options) => { calls.push({kind:"send",id:options.messageId,body}); await send() },
    editMessage: async (_chat, body, options) => { calls.push({kind:"edit",id:options.messageId,body}); await edit() } }
  const live = { socket, store:{ reserveId:(_chat:string,id:string) => ids.has(id) ? undefined : (ids.add(id),1) }, accountId:"9999@lid", epoch, signal:controller.signal }
  let active: ChatMessage = source(10), author: string | undefined = "2222@lid"
  const resolve = (_request:ChatMessage) => ({ raw:nativeRaw, get author() { return author }, current:() => current, beginReply:() => true, live })
  const driver = makeWhatsAppReply(resolve, new WhatsAppAttribution(), () => now)
  return { driver, calls, ids, controller, live, setAuthor:(v:string | undefined) => { author=v }, setSource:(m:ChatMessage) => { active=m },
    setCurrent:(v:boolean) => {current=v}, setSend:(fn:() => Promise<void>) => {send=fn}, setEdit:(fn:() => Promise<void>) => {edit=fn},
    advance:(n:number) => {now+=n}, active:() => active }
}
const protocol = (f: ReturnType<typeof fixture>, index: number) => proto.Message.fromObject(f.calls.filter(call => call.kind === "edit")[index]!.body as object).protocolMessage!
async function issue(f: ReturnType<typeof fixture>, request = f.active(), text = "answer") {
  let token: ReplyReceipt | undefined
  await run(f.driver.reply(request, text, undefined, value => { token = value }))
  assert.ok(token)
  return token
}

test("initial send and owned native edit render balanced Markdown bold once", async () => {
  const f = fixture(), token = await issue(f, f.active(), "This is **important**")
  assert.deepEqual((f.calls[0]!.body as { text: string }).text, "🤖 This is *important*")
  f.setSource(source(10, 100))
  await run(f.driver.editReply!(f.active(), "This is **important**", token))
  const edited = protocol(f, 0).editedMessage?.extendedTextMessage?.text
  assert.equal(edited, "🤖 This is *important*")
  assert.equal(protocol(f, 0).key?.id, f.calls[0]!.id)
  assert.equal(f.calls.filter(call => call.kind === "send").length, 1)
})

test("original and first edited trigger both issue ownership; later edits replace same native message", async () => {
  for (const firstRevision of [undefined, 100]) {
    const f = fixture(); f.setSource(source(10, firstRevision))
    const token = await issue(f)
    for (const stamp of [101, 102]) {
      f.setSource(source(10, stamp)); await run(f.driver.editReply!(f.active(), "replacement", token))
    }
    assert.equal(f.calls.filter(call => call.kind === "send").length, 1)
    assert.equal(protocol(f, 0).key?.id, f.calls[0]!.id)
    assert.equal(protocol(f, 1).key?.id, f.calls[0]!.id)
    assert.equal(protocol(f, 0).type, proto.Message.ProtocolMessage.Type.MESSAGE_EDIT)
  }
})

test("uncertain ACKs keep ownership and only the acquired edit invocation releases busy", { timeout: 5000 }, async t => {
  const f = fixture(); let token: ReplyReceipt | undefined
  f.setSend(async () => { throw Error("uncertain initial ACK") })
  await assert.rejects(run(f.driver.reply(f.active(), "answer", undefined, value => { token = value })))
  assert.ok(token)
  const entered = deferred(), gate = deferred()
  f.setEdit(async () => { entered.resolve(); await gate.promise })
  f.setSource(source(10, 100))
  const first = run(f.driver.editReply!(f.active(), "one", token))
  t.after(() => { gate.resolve() })
  await entered.promise
  f.setSource(source(10, 101))
  await assert.rejects(run(f.driver.editReply!(f.active(), "two", token)))
  await assert.rejects(run(f.driver.editReply!(f.active(), "three", token)))
  assert.equal(f.calls.filter(call => call.kind === "edit").length, 1)
  gate.resolve(); await first
  f.setEdit(async () => { throw Error("uncertain update ACK") }); f.setSource(source(10, 102))
  await assert.rejects(run(f.driver.editReply!(f.active(), "uncertain", token)))
  f.setEdit(async () => {}); f.setSource(source(10, 103))
  await run(f.driver.editReply!(f.active(), "newer", token))
  assert.equal(f.calls.filter(call => call.kind === "edit").length, 3)
  assert.equal(f.calls.filter(call => call.kind === "send").length, 1)
})

test("active initial sends and active edits survive more than 128 other completed responses", { timeout: 5000 }, async t => {
  for (const phase of ["send", "edit"] as const) {
    const f = fixture(), entered = deferred(), gate = deferred()
    let token: ReplyReceipt | undefined
    let pending: Promise<void>
    t.after(() => { gate.resolve() })
    if (phase === "send") {
      f.setSend(async () => { entered.resolve(); await gate.promise })
      pending = run(f.driver.reply(f.active(), "pending", undefined, value => { token = value }))
    } else {
      token = await issue(f)
      f.setSource(source(10, 1)); f.setEdit(async () => { entered.resolve(); await gate.promise })
      pending = run(f.driver.editReply!(f.active(), "pending", token))
    }
    await entered.promise; assert.ok(token)
    f.setSend(async () => {})
    for (let i = 0; i < 140; i++) await issue(f, { ...source(i + 20), id: `other-${i}` })
    gate.resolve(); await pending
    f.setEdit(async () => {}); f.setSource(source(10, 2))
    await run(f.driver.editReply!(f.active(), "survived", token))
    assert.equal(protocol(f, phase === "send" ? 0 : 1).key?.id, f.calls[0]!.id)
  }
})

test("completed LRU also bounds failed deliveries, and neither edits nor completion refresh expiry", async () => {
  for (const failed of [false, true]) {
    const f = fixture(); let token: ReplyReceipt | undefined
    if (failed) f.setSend(async () => { throw Error("uncertain ACK") })
    const operation = run(f.driver.reply(f.active(), "answer", undefined, value => { token = value }))
    if (failed) await assert.rejects(operation); else await operation
    assert.ok(token)
    f.setSend(async () => {})
    for (let i = 0; i < 129; i++) await issue(f, { ...source(i + 20), id: `other-${i}` })
    f.setSource(source(10, 1)); await assert.rejects(run(f.driver.editReply!(f.active(), "evicted", token)))
    assert.equal(f.calls.filter(call => call.kind === "edit").length, 0)
  }
  const f = fixture(), token = await issue(f)
  f.advance(29 * 60_000); f.setSource(source(10, 1)); await run(f.driver.editReply!(f.active(), "still valid", token))
  f.advance(60_001); f.setSource(source(10, 2)); await assert.rejects(run(f.driver.editReply!(f.active(), "expired", token)))
})

test("epoch loss during active I/O cannot revive ownership when the operation settles", { timeout: 5000 }, async t => {
  const f = fixture(), entered = deferred(), gate = deferred()
  let token: ReplyReceipt | undefined
  f.setSend(async () => { entered.resolve(); await gate.promise })
  const pending = run(f.driver.reply(f.active(), "answer", undefined, value => { token = value }))
  t.after(() => { gate.resolve() })
  await entered.promise; assert.ok(token)
  f.controller.abort(); gate.resolve(); await pending // The factory resolver is intentionally weaker than the native adapter's account guard.
  f.setSource(source(10, 1)); await assert.rejects(run(f.driver.editReply!(f.active(), "closed", token)))
  assert.equal(f.calls.filter(call => call.kind === "edit").length, 0)
})

test("forged, cloned, foreign, manual, stale and altered source capabilities reject before native I/O", async () => {
  const f = fixture(), token = await issue(f)
  f.setSource(source(10, 1))
  await assert.rejects(run(f.driver.editReply!(f.active(), "forged", makeReplyReceipt())))
  await assert.rejects(run(f.driver.editReply!(f.active(), "clone", Object.freeze({ ...token }))))
  const foreign = fixture(); foreign.setSource(source(10, 1))
  await assert.rejects(run(foreign.driver.editReply!(foreign.active(), "foreign", token)))
  f.setSource(source(10)); await assert.rejects(run(f.driver.editReply!(f.active(), "not a revision", token)))
  for (const changed of [{ id:"manual-copy" }, { chatId:"other@g.us" }, { sequence:11 }, { threadId:"other-thread" },
    { timestamp:2 }, { replyToId:"parent" }, { isDirect:true }, { fromSelf:true }]) {
    await assert.rejects(run(f.driver.editReply!({ ...source(10, 2), ...changed }, "changed scope", token)))
  }
  f.setSource(source(10, 2)); f.setAuthor("3333@lid"); await assert.rejects(run(f.driver.editReply!(f.active(), "wrong author", token)))
  f.setAuthor("2222@lid"); f.live.accountId="other-account"; await assert.rejects(run(f.driver.editReply!(f.active(), "wrong account", token)))
  f.live.accountId="9999@lid"; f.live.epoch={}; await assert.rejects(run(f.driver.editReply!(f.active(), "wrong epoch", token)))
  f.live.epoch = token // An arbitrary object is not the original epoch either.
  await assert.rejects(run(f.driver.editReply!(f.active(), "invented epoch", token)))
  assert.equal(f.calls.filter(call => call.kind === "edit").length, 0)
  const positive = fixture(), valid = await issue(positive)
  positive.setSource(source(10, 2)); await run(positive.driver.editReply!(positive.active(), "positive", valid))
  await assert.rejects(run(positive.driver.editReply!(positive.active(), "replay", valid)))
  assert.equal(positive.calls.filter(call => call.kind === "edit").length, 1)
})
