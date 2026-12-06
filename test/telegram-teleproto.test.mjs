import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { Effect, Exit, Fiber } from "effect"
import { makeTeleprotoTransport } from "../src/adapters/msgplatforms/telegram/teleproto.ts"

const require = createRequire(import.meta.url)
const sdk = require("teleproto")
const auth = { apiId: 12345, apiHash: "a".repeat(32), token: "987654:fake-test-token-not-a-real-credential", botId: "987654" }

function clientFor(getMe = async () => new sdk.Api.User({ id: 987654, bot: true })) {
  const client = new sdk.TelegramClient(new sdk.sessions.StringSession(""), auth.apiId, auth.apiHash, {
    baseLogger: new sdk.Logger("none"), catchUp: false, channelGapBackfill: 0,
    connectionRetries: 0, requestRetries: 0, autoReconnect: false
  })
  const calls = { starts: [], sends: [], destroyed: 0 }
  client.start = async params => { calls.starts.push(params) }
  client.getMe = getMe
  client.sendMessage = async (peer, params) => {
    calls.sends.push({ peer, params })
    return new sdk.Api.Message({ id: 77, peerId: peer, date: 1, message: params.message, out: true })
  }
  client.destroy = async () => { calls.destroyed++ }
  return { client, calls }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const waitFor = async predicate => {
  for (let i = 0; i < 50; i++) { if (predicate()) return; await tick() }
  assert.fail("condition did not become true")
}
const update = () => new sdk.Api.UpdateNewMessage({
  message: new sdk.Api.Message({ id: 51, peerId: new sdk.Api.PeerChat({ chatId: 123456 }), fromId: new sdk.Api.PeerUser({ userId: 111 }), date: 1, message: "offline test message" }),
  pts: 1, ptsCount: 1
})

test("verified bot receives real SDK updates and uses session-bound native send; interruption cleans up", async () => {
  const { client, calls } = clientFor()
  let received, ready
  const transport = makeTeleprotoTransport(() => client)
  const fiber = Effect.runFork(transport(auth, {
    ready: account => { ready = account },
    receive: (raw, send) => { received = { raw, send } }
  }))
  await waitFor(() => ready !== undefined)
  assert.equal(ready, auth.botId)
  assert.deepEqual(calls.starts, [{ botAuthToken: auth.token }])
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
  await Effect.runPromise(Fiber.interrupt(fiber))
  await waitFor(() => calls.destroyed === 1)
  await assert.rejects(received.send(peer, params), /session is closed/)
})

test("passive listener authenticates but registers no message subscription", async () => {
  const { client, calls } = clientFor()
  const names = [], on = client.updates.on.bind(client.updates)
  client.updates.on = (target, handler) => { names.push(target); return on(target, handler) }
  let ready
  const fiber = Effect.runFork(makeTeleprotoTransport(() => client)(auth, { ready: account => { ready = account } }))
  await waitFor(() => ready !== undefined)
  await client.updates.dispatch(update())
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.equal(ready, auth.botId)
  assert.deepEqual(names, ["connectionState"])
  assert.equal(calls.destroyed, 1)
})

test("failed authentication and mismatched account are sanitized and destroy the client", async t => {
  for (const [label, getMe] of [
    ["login failure", async () => { throw new Error("secret details and user data") }],
    ["non-bot", async () => new sdk.Api.User({ id: 987654, bot: false })],
    ["wrong bot", async () => new sdk.Api.User({ id: 987655, bot: true })]
  ]) await t.test(label, async () => {
    const { client, calls } = clientFor(getMe)
    let ready = false
    const exit = await Effect.runPromiseExit(makeTeleprotoTransport(() => client)(auth, {
      ready: () => { ready = true }, receive: () => assert.fail("must not register before auth")
    }))
    assert.equal(Exit.isFailure(exit), true)
    assert.equal(ready, false)
    assert.equal(calls.destroyed, 1)
    assert.equal(String(exit.cause).includes("secret details"), false)
  })
})

test("interrupted login cannot start a second RPC after the client is destroyed", async () => {
  const started = Promise.withResolvers(), proceed = Promise.withResolvers()
  let identities = 0
  const { client, calls } = clientFor(async () => { identities++; return new sdk.Api.User({ id: 987654, bot: true }) })
  client.start = async () => { started.resolve(); await proceed.promise }
  const task = Effect.runFork(makeTeleprotoTransport(() => client)(auth, { ready: () => assert.fail("not connected") }))
  await started.promise; await Effect.runPromise(Fiber.interrupt(task)); proceed.resolve(); await tick()
  assert.equal(identities, 0); assert.equal(calls.destroyed, 1)
})

test("send failures and disconnects surface sanitized errors and clean up", async () => {
  const { client, calls } = clientFor()
  client.sendMessage = async () => { throw new Error("private message metadata") }
  let ready, received
  const fiber = Effect.runFork(makeTeleprotoTransport(() => client)(auth, {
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
