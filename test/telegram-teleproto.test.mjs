import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { createRequire } from "node:module"
import { Effect, Exit, Fiber } from "effect"
import { makeTeleprotoTransport, loginTelegramAccount, typingSender } from "../src/adapters/msgplatforms/telegram/transport.ts"
import { privateAuthPrompts } from "../src/adapters/msgplatforms/telegram/auth.ts"

const require = createRequire(import.meta.url)
const sdk = require("teleproto")
const auth = { apiId: 12345, apiHash: "a".repeat(32) }
const profile = { accountId: "987654", session: "fixture-session" }

function clientFor(getMe = async () => new sdk.Api.User({ id: 987654, bot: false })) {
  const client = new sdk.TelegramClient(new sdk.sessions.StringSession(""), auth.apiId, auth.apiHash, {
    baseLogger: new sdk.Logger("none"), catchUp: false, channelGapBackfill: 0,
    connectionRetries: 0, requestRetries: 0, autoReconnect: false
  })
  const calls = { starts: [], connects: 0, sends: [], typings: [], destroyed: 0 }
  client.start = async params => { calls.starts.push(params) }
  client.connect = async () => { calls.connects++; return true }
  client.isUserAuthorized = async () => true
  client.getMe = getMe
  client.sendMessage = async (peer, params) => {
    calls.sends.push({ peer, params })
    return new sdk.Api.Message({ id: 77, peerId: peer, date: 1, message: params.message, out: true })
  }
  client.setTyping = typingSender(sdk.Api, async request => {
    assert.ok(request instanceof sdk.Api.messages.SetTyping)
    assert.ok(request.action instanceof sdk.Api.SendMessageTypingAction)
    calls.typings.push({ peer: request.peer, topMsgId: request.topMsgId })
  })
  client.destroy = async () => { calls.destroyed++ }
  return { client, calls }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const waitFor = async predicate => {
  for (let i = 0; i < 50; i++) { if (predicate()) return; await tick() }
  assert.fail("condition did not become true")
}

test("hidden Telegram login preserves split UTF-8, codepoint erase, and restores terminal on cancel", async () => {
  class Input extends EventEmitter {
    isTTY = true; isRaw = false; paused = true; modes = []
    isPaused() { return this.paused }
    setRawMode(value) { this.isRaw = value; this.modes.push(value); return this }
    pause() { this.paused = true; return this }
    resume() { this.paused = false; return this }
  }
  class Output { isTTY = true; text = ""; write(value) { this.text += value; return true } }
  const input = new Input(), output = new Output(), prompts = privateAuthPrompts(undefined, input, output)
  const read = prompts.password()
  await tick()
  const bytes = Buffer.from("p🔐x")
  input.emit("data", bytes.subarray(0, 3)); input.emit("data", bytes.subarray(3))
  input.emit("data", Buffer.from([127])); input.emit("data", Buffer.from("\n"))
  assert.equal(await read, "p🔐"); assert(!output.text.includes("p🔐"))
  assert.equal(input.isRaw, false); assert.equal(input.isPaused(), true); assert.deepEqual(input.modes, [true, false])

  const eofInput = new Input(), eofOutput = new Output(), eof = privateAuthPrompts(undefined, eofInput, eofOutput).phoneCode()
  await tick(); eofInput.emit("data", Buffer.from([4])); await assert.rejects(eof, /cancelled/u)
  assert.equal(eofInput.isRaw, false); assert.equal(eofInput.isPaused(), true)
  const controller = new AbortController(), abortedInput = new Input()
  const aborted = privateAuthPrompts(controller.signal, abortedInput, new Output()).emailAddress()
  await tick(); controller.abort(); await assert.rejects(aborted, /cancelled/u)
  assert.equal(abortedInput.isRaw, false); assert.equal(abortedInput.isPaused(), true)
})
const update = () => new sdk.Api.UpdateNewMessage({
  message: new sdk.Api.Message({ id: 51, peerId: new sdk.Api.PeerChat({ chatId: 123456 }), fromId: new sdk.Api.PeerUser({ userId: 111 }), date: 1, message: "offline test message" }),
  pts: 1, ptsCount: 1
})

test("verified user receives actual TL events and session-bound native sends; interruption cleans up", async () => {
  const { client, calls } = clientFor()
  let received, ready
  const transport = makeTeleprotoTransport(() => client)
  const fiber = Effect.runFork(transport(auth, profile, {
    ready: account => { ready = account },
    receive: (raw, send, history, nativeEditOps, typing) => { received = { raw, send, typing } }
  }))
  await waitFor(() => ready !== undefined)
  assert.equal(ready, profile.accountId)
  assert.equal(calls.connects, 1); assert.deepEqual(calls.starts, [])
  await client.updates.dispatch(update())
  await waitFor(() => received !== undefined)
  assert.equal(received.raw.className, "UpdateNewMessage")
  assert.equal(received.raw.missed, false)
  assert.equal(received.raw.message instanceof sdk.Api.Message, true)
  assert.equal(received.raw.message.message, "offline test message")
  const peer = received.raw.message.peerId
  const params = { replyTo: 51, message: "offline response", formattingEntities: [], linkPreview: false }
  await assert.rejects(received.send(new sdk.Api.PeerChat({ chatId: 999 }), params), /invalid telegram reply target/i)
  await assert.rejects(received.send(peer, { ...params, replyTo: 123 }), /invalid telegram reply target/i)
  const sent = await received.send(peer, params)
  assert.equal(sent instanceof sdk.Api.Message, true)
  assert.equal(sent.id, 77)
  assert.equal(calls.sends[0].peer, peer)
  assert.deepEqual(calls.sends[0].params, params)
  await received.typing(peer)
  assert.deepEqual(calls.typings, [{ peer, topMsgId: undefined }])
  await received.typing(peer, 81)
  assert.deepEqual(calls.typings[1], { peer, topMsgId: 81 })
  await assert.rejects(received.typing(new sdk.Api.PeerChat({ chatId: 999 })), /Invalid Telegram typing target/)
  assert.equal(calls.typings.length, 2)
  await Effect.runPromise(Fiber.interrupt(fiber))
  await waitFor(() => calls.destroyed === 1)
  await assert.rejects(received.send(peer, params), /session is closed/)
})

test("native SDK edit and delete operations are exact-peer, account, and session bound", async () => {
  const { client, calls } = clientFor()
  let sourcePeer
  const localPeer = new sdk.Api.InputPeerChat({ chatId: 123456 })
  const wire = { edits: [], deletes: [] }
  const { BinaryReader } = require("teleproto/extensions/BinaryReader.js")
  const roundTrip = value => new BinaryReader(value.getBytes()).tgReadObject()
  let badAck
  const editResponse = message => roundTrip(new sdk.Api.Updates({ updates: [new sdk.Api.UpdateEditMessage({ message, pts: 2, ptsCount: 1 })], users: [], chats: [], date: 1, seq: 1 }))
  client.getInputEntity = async value => { assert.equal(value, sourcePeer); return localPeer }
  client.invoke = async request => {
    if (request.className === "messages.EditMessage") wire.edits.push(request)
    else if (request.className === "messages.DeleteMessages") wire.deletes.push(request)
    roundTrip(request)
    if (request.className === "messages.EditMessage") return editResponse(badAck ?? new sdk.Api.Message({ id: request.id,
      peerId: new sdk.Api.PeerChat({ chatId: 123456 }), fromId: new sdk.Api.PeerUser({ userId: 987654 }), date: 1, message: request.message, out: true }))
    return roundTrip(new sdk.Api.messages.AffectedMessages({ pts: 1, ptsCount: 1 }))
  }
  let received, ready
  const fiber = Effect.runFork(makeTeleprotoTransport(() => client)(auth, profile, {
    ready: account => { ready = account }, receive: (raw, send, history, nativeEditOps) => { received = { raw, send, history, nativeEditOps } }
  }))
  await waitFor(() => ready)
  await client.updates.dispatch(update())
  await waitFor(() => received)
  const ops = received.nativeEditOps
  assert.ok(ops)
  assert.equal(ops.lifetime.aborted, false)
  const source = sourcePeer = received.raw.message.peerId
  const ack = await ops.edit(source, { message: 401, text: "🤖 New", formattingEntities: [], linkPreview: false })
  assert.equal(ack.id, 401)
  assert.notEqual(ack.peerId, source, "the real SDK response parser returns an independently decoded peer")
  assert.equal(String(ack.peerId.chatId), String(source.chatId))
  assert.equal(wire.edits.length, 1)
  const request = wire.edits[0]
  assert.equal(request.className, "messages.EditMessage")
  assert.equal(request.peer, localPeer)
  assert.equal(request.id, 401); assert.equal(request.message, "🤖 New"); assert.deepEqual(request.entities, []); assert.equal(request.noWebpage, true)
  assert.equal(Object.hasOwn(request, "replyTo"), false); assert.equal(Object.hasOwn(request, "quoteText"), false)
  assert.ok(request.getBytes().byteLength > 0)
  for (const invalidAck of [
    new sdk.Api.Message({ id: 999, peerId: source, date: 1, message: "wrong ID", out: true }),
    new sdk.Api.Message({ id: 401, peerId: new sdk.Api.PeerChat({ chatId: 999999 }), date: 1, message: "foreign peer", out: true }),
    new sdk.Api.Message({ id: 401, peerId: source, date: 1, message: "incoming", out: false })
  ]) {
    badAck = invalidAck
    await assert.rejects(ops.edit(source, { message: 401, text: "not fabricated", formattingEntities: [], linkPreview: false }), /edit failed/)
  }
  badAck = undefined
  await ops.remove(source, [402, 403])
  assert.equal(wire.deletes.length, 1)
  assert.equal(wire.deletes[0].className, "messages.DeleteMessages")
  assert.deepEqual(wire.deletes[0].id, [402, 403])
  assert.equal(wire.deletes[0].revoke, true)
  assert.equal(wire.deletes[0].id.every(Number.isSafeInteger), true)
  const before = [wire.edits.length, wire.deletes.length]
  await assert.rejects(ops.edit(new sdk.Api.PeerChat({ chatId: 123456 }), { message: 401, text: "x", formattingEntities: [], linkPreview: false }))
  await assert.rejects(ops.edit(source, { message: 51, text: "x", formattingEntities: [], linkPreview: false }))
  await assert.rejects(ops.remove(source, [402, 0]))
  await assert.rejects(ops.remove(source, ["403"]))
  await assert.rejects(ops.remove(source, [402, , 403]))
  assert.deepEqual([wire.edits.length, wire.deletes.length], before)
  const started = Promise.withResolvers(), proceed = Promise.withResolvers()
  client.deleteMessages = async () => { started.resolve(); await proceed.promise }
  const pendingDelete = ops.remove(source, [404])
  await started.promise
  const stateModule = require("teleproto/network")
  await client.updates.dispatch(new stateModule.UpdateConnectionState(stateModule.UpdateConnectionState.disconnected))
  proceed.resolve()
  await assert.rejects(pendingDelete, /deletion failed/)
  const disconnectedExit = await Effect.runPromise(Fiber.await(fiber))
  assert.equal(Exit.isFailure(disconnectedExit), true)
  await waitFor(() => calls.destroyed === 1)
  assert.equal(ops.lifetime.aborted, true)
  await assert.rejects(ops.remove(source, [402]))
})

test("edit account replacement and only the typed SDK no-change error are handled safely", async () => {
  let current = 987654
  const { client, calls } = clientFor(async () => new sdk.Api.User({ id: current, bot: false }))
  let sourcePeer
  let invokeCount = 0
  client.getInputEntity = async () => new sdk.Api.InputPeerChat({ chatId: 123456 })
  client.invoke = async () => { invokeCount++; throw new (require("teleproto/errors/RPCErrorList.js").MessageNotModifiedError)({ request: {} }) }
  let received, ready
  const fiber = Effect.runFork(makeTeleprotoTransport(() => client)(auth, profile, {
    ready: account => { ready = account }, receive: (raw, send, history, nativeEditOps) => { received = { raw, nativeEditOps } }
  }))
  await waitFor(() => ready)
  await client.updates.dispatch(update())
  await waitFor(() => received)
  const ops = received.nativeEditOps
  sourcePeer = received.raw.message.peerId
  const input = { message: 401, text: "same", formattingEntities: [], linkPreview: false }
  assert.deepEqual(await ops.edit(sourcePeer, input), { unchanged: true })
  client.invoke = async () => { throw new Error("MESSAGE_NOT_MODIFIED") }
  await assert.rejects(ops.edit(sourcePeer, input), /edit failed/)
  client.invoke = async () => { invokeCount++; current = 987655; throw new Error("offline") }
  await assert.rejects(ops.edit(sourcePeer, input), /edit failed/)
  await assert.rejects(ops.remove(sourcePeer, [402]), /Invalid Telegram delete target/)
  assert.equal(invokeCount, 2)
  const exit = await Effect.runPromise(Fiber.await(fiber))
  assert.equal(Exit.isFailure(exit), true)
  await waitFor(() => calls.destroyed === 1)
})

// Keep the real SDK edit/delete methods AND response parser; only the network invoke is replaced.
async function rpcOps(t, channel = false) {
  let current = 987654, checks = 0, received, ready, mode = "valid", gate
  const { client, calls } = clientFor(async () => { checks++; return new sdk.Api.User({ id: current, bot: false }) })
  const { BinaryReader } = require("teleproto/extensions/BinaryReader.js")
  const roundTrip = value => new BinaryReader(value.getBytes()).tgReadObject()
  const requests = [], nativePeer = channel ? new sdk.Api.PeerChannel({ channelId: 6100n }) : new sdk.Api.PeerChat({ chatId: 123456n })
  const inputPeer = channel ? new sdk.Api.InputPeerChannel({ channelId: 6100n, accessHash: 1n }) : new sdk.Api.InputPeerChat({ chatId: 123456n })
  client.getInputEntity = async value => { assert.equal(value, received.raw.message.peerId); return inputPeer }
  client.invoke = async request => {
    requests.push(roundTrip(request))
    if (gate) { gate.entered.resolve(); await gate.release.promise }
    if (mode === "unchanged") throw new (require("teleproto/errors/RPCErrorList.js").MessageNotModifiedError)({ request })
    if (request.className === "messages.EditMessage") {
      const message = new sdk.Api.Message({ id: request.id, date: 1, out: true, peerId: nativePeer,
        fromId: new sdk.Api.PeerUser({ userId: 987654n }), message: request.message })
      const Type = channel ? sdk.Api.UpdateEditChannelMessage : sdk.Api.UpdateEditMessage
      return roundTrip(new sdk.Api.Updates({ updates: [new Type({ message, pts: 4, ptsCount: 1 })], users: [], chats: [], date: 1, seq: 1 }))
    }
    return roundTrip(new sdk.Api.messages.AffectedMessages({ pts: 5, ptsCount: 1 }))
  }
  const fiber = Effect.runFork(makeTeleprotoTransport(() => client)(auth, profile, {
    ready: account => { ready = account }, receive: (raw, send, history, ops) => { received = { raw, send, history, ops } }
  }))
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)))
  await waitFor(() => ready)
  const Type = channel ? sdk.Api.UpdateNewChannelMessage : sdk.Api.UpdateNewMessage
  await client.updates.dispatch(new Type({ message: new sdk.Api.Message({ id: 51, peerId: nativePeer,
    fromId: new sdk.Api.PeerUser({ userId: 111n }), date: 1, message: "source" }), pts: 2, ptsCount: 1 }))
  assert.ok(received.ops)
  return { client, calls, requests, fiber, peer: received.raw.message.peerId, ops: received.ops, checks: () => checks,
    setCurrent: value => { current = value }, setMode: value => { mode = value },
    gate: () => { gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() }; t.after(() => gate.release.resolve()); return gate } }
}

for (const channel of [false, true]) test(`real SDK ${channel ? "channel" : "basic group"} responses round-trip without peer object identity assumptions`, async t => {
  const f = await rpcOps(t, channel), params = { message: 401, text: "🤖 Native update", formattingEntities: [], linkPreview: false }
  const checked = f.checks(), count = f.requests.length
  const clone = channel ? new sdk.Api.PeerChannel({ channelId: 6100n }) : new sdk.Api.PeerChat({ chatId: 123456n })
  await assert.rejects(f.ops.edit(clone, params))
  await assert.rejects(f.ops.edit(f.peer, { ...params, message: 51 }))
  await assert.rejects(f.ops.remove(clone, [402]))
  await assert.rejects(f.ops.remove(f.peer, [402, -1]))
  assert.equal(f.checks(), checked, "invalid targets must fail even before authentication RPCs")
  assert.equal(f.requests.length, count)
  const ack = await f.ops.edit(f.peer, params)
  assert.equal(ack.id, 401); assert.equal(ack.peerId.className, f.peer.className); assert.notEqual(ack.peerId, f.peer)
  assert.equal(String(ack.peerId[channel ? "channelId" : "chatId"]), String(f.peer[channel ? "channelId" : "chatId"]))
  assert.equal(f.requests[0].className, "messages.EditMessage")
  assert.equal(f.requests[0].id, 401); assert.equal(f.requests[0].message, params.text)
  assert.equal(f.requests[0].noWebpage, true); assert.deepEqual(f.requests[0].entities, [])
  await f.ops.remove(f.peer, [402, 403])
  assert.equal(f.requests[1].className, channel ? "channels.DeleteMessages" : "messages.DeleteMessages")
  assert.deepEqual(f.requests[1].id, [402, 403])
  if (!channel) assert.equal(f.requests[1].revoke, true)
})

for (const operation of ["delete", "unchanged"]) test(`account replacement during real SDK ${operation} cannot acknowledge success`, async t => {
  const f = await rpcOps(t), gate = f.gate()
  if (operation === "unchanged") f.setMode("unchanged")
  const result = operation === "delete" ? f.ops.remove(f.peer, [402])
    : f.ops.edit(f.peer, { message: 401, text: "same", formattingEntities: [], linkPreview: false })
  const rejected = assert.rejects(result, /failed/)
  await gate.entered.promise
  f.setCurrent(987655); gate.release.resolve()
  await rejected
  const exit = await Effect.runPromise(Fiber.await(f.fiber))
  assert.equal(Exit.isFailure(exit), true); assert.equal(f.calls.destroyed, 1)
})

test("disconnect while the actual SDK delete RPC is gated revokes the capability", async t => {
  const f = await rpcOps(t, true), gate = f.gate()
  const rejected = assert.rejects(f.ops.remove(f.peer, [402]), /failed/)
  await gate.entered.promise
  const { UpdateConnectionState } = require("teleproto/network")
  await f.client.updates.dispatch(new UpdateConnectionState(UpdateConnectionState.disconnected))
  gate.release.resolve(); await rejected
  assert.equal(Exit.isFailure(await Effect.runPromise(Fiber.await(f.fiber))), true)
  assert.equal(f.ops.lifetime.aborted, true); assert.equal(f.calls.destroyed, 1)
  const before = f.requests.length
  await assert.rejects(f.ops.remove(f.peer, [402]))
  assert.equal(f.requests.length, before)
})

for (const missing of ["editMessage", "deleteMessages"]) test(`no native edit capability is exposed when ${missing} is absent`, async t => {
  const { client, calls } = clientFor(); client[missing] = undefined
  let received, ready
  const fiber = Effect.runFork(makeTeleprotoTransport(() => client)(auth, profile, {
    ready: () => { ready = true }, receive: (raw, send, history, ops) => { received = { raw, send, ops } }
  }))
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)))
  await waitFor(() => ready); await client.updates.dispatch(update())
  assert.equal(received.ops, undefined)
  await received.send(received.raw.message.peerId, { replyTo: 51, message: "ordinary send still works", formattingEntities: [], linkPreview: false })
  assert.equal(calls.sends.length, 1)
})

test("passive listener authenticates but registers no message subscription", async () => {
  const { client, calls } = clientFor()
  const names = [], on = client.updates.on.bind(client.updates)
  client.updates.on = (target, handler) => { names.push(target); return on(target, handler) }
  let ready
  const fiber = Effect.runFork(makeTeleprotoTransport(() => client)(auth, profile, { ready: account => { ready = account } }))
  await waitFor(() => ready !== undefined)
  await client.updates.dispatch(update())
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.equal(ready, profile.accountId)
  assert.deepEqual(names, ["connectionState"])
  assert.equal(calls.destroyed, 1)
})

test("bots, deleted users, mismatched identities and revoked sessions fail sanitized and destroy", async t => {
  for (const [label, getMe] of [
    ["login failure", async () => { throw new Error("secret details and user data") }],
    ["bot account", async () => new sdk.Api.User({ id: 987654, bot: true })],
    ["wrong human account", async () => new sdk.Api.User({ id: 987655, bot: false })],
    ["deleted user", async () => new sdk.Api.User({ id: 987654, bot: false, deleted: true })]
  ]) await t.test(label, async () => {
    const { client, calls } = clientFor(getMe)
    let ready = false
    const exit = await Effect.runPromiseExit(makeTeleprotoTransport(() => client)(auth, profile, {
      ready: () => { ready = true }, receive: () => assert.fail("must not register before auth")
    }))
    assert.equal(Exit.isFailure(exit), true)
    assert.equal(ready, false)
    assert.equal(calls.destroyed, 1)
    assert.equal(String(exit.cause).includes("secret details"), false)
  })
  const { client, calls } = clientFor()
  client.isUserAuthorized = async () => false
  await assert.rejects(Effect.runPromise(makeTeleprotoTransport(() => client)(auth, profile, { ready: () => assert.fail("revoked session") })))
  assert.equal(calls.destroyed, 1)
})

test("interrupting the interactive login destroys client and never publishes an unverified profile", async () => {
  const started = Promise.withResolvers(), proceed = Promise.withResolvers()
  const { client, calls } = clientFor()
  client.start = async () => { started.resolve(); await proceed.promise }
  client.session.save = () => "should-not-be-saved"
  const task = Effect.runFork(loginTelegramAccount(auth, () => ({ phoneNumber: async () => "+15550001111", phoneCode: async () => "12345", onError: async () => false }), () => client))
  await started.promise
  await Effect.runPromise(Fiber.interrupt(task)); proceed.resolve(); await tick()
  assert.equal(calls.destroyed, 1)
})

test("send failures and disconnects surface sanitized errors and clean up", async () => {
  const { client, calls } = clientFor()
  client.sendMessage = async () => { throw new Error("private message metadata") }
  let ready, received
  const fiber = Effect.runFork(makeTeleprotoTransport(() => client)(auth, profile, {
    ready: () => { ready = true }, receive: (raw, send) => { received = { raw, send } }
  }))
  await waitFor(() => ready)
  await client.updates.dispatch(update())
  await waitFor(() => received)
  await assert.rejects(received.send(received.raw.message.peerId, {
    replyTo: 51, message: "test", formattingEntities: [], linkPreview: false
  }), /delivery failed/)
  const stateModule = require("teleproto/network")
  await client.updates.dispatch(new stateModule.UpdateConnectionState(stateModule.UpdateConnectionState.disconnected))
  const exit = await Effect.runPromise(Fiber.await(fiber))
  assert.equal(Exit.isFailure(exit), true)
  assert.equal(String(exit.cause).includes("private message metadata"), false)
  await waitFor(() => calls.destroyed === 1)
})
