import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { createRequire } from "node:module"
import { Effect, Exit, Fiber } from "effect"
import { makeTeleprotoTransport, loginTelegramAccount } from "../src/adapters/msgplatforms/telegram/transport.ts"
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
  const calls = { starts: [], connects: 0, sends: [], destroyed: 0 }
  client.start = async params => { calls.starts.push(params) }
  client.connect = async () => { calls.connects++; return true }
  client.isUserAuthorized = async () => true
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
    receive: (raw, send) => { received = { raw, send } }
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
  await Effect.runPromise(Fiber.interrupt(fiber))
  await waitFor(() => calls.destroyed === 1)
  await assert.rejects(received.send(peer, params), /session is closed/)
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
