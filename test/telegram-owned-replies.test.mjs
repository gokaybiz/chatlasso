import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const compiled = process.env.CHAT_TEST_TELEGRAM_DIST
const base = compiled ? new URL(compiled) : new URL("../src/", import.meta.url)
const require = createRequire(base)
const { Effect } = await import(pathToFileURL(require.resolve("effect")))
const { TelegramOwnedReplies } = await import(new URL(`adapters/msgplatforms/telegram/owned-replies.${compiled ? "js" : "ts"}`, base))
const account = "801", author = "711", sessionSignal = new AbortController().signal
let nextId = 1000
const message = (id, body = "source", revision) => ({
  chatId: "chat:6100", threadId: "chat:6100", id: String(id), timestamp: 1_000_000, sequence: id,
  speaker: "Human", speakerKey: "stable-human-key", text: body, fromSelf: false, historical: false, isDirect: false,
  ...(revision ? { revision: { sequence: revision, editedAt: 1_000_001 } } : {})
})
function context(id, body = "source", revision, ops = {}) {
  const peer = { className: "PeerChat", chatId: 6100n }
  const native = { className: "Message", id, date: 1000, message: body, peerId: peer }
  const source = message(id, body, revision)
  const { lifetime, send: customSend, ...nativeOps } = ops
  const epoch = lifetime ?? sessionSignal
  return { native, message: source, author, account, ops: { lifetime: epoch, edit: async (...args) => ({ unchanged: true }), remove: async () => {}, ...nativeOps },
    send: customSend ?? (async (target, params) => ({ className: "Message", id: ++nextId, date: 1000, message: params.message, peerId: target, out: true })),
    current: () => !epoch.aborted, snapshot: () => !epoch.aborted, beginReply: () => true, markSent: () => {} }
}
const deferred = () => Promise.withResolvers()

test("Telegram ownership LRU protects active IO, enforces busy single-writer, and has fixed TTL", { timeout: 5000 }, async t => {
  const owned = new TelegramOwnedReplies(), held = deferred(), entered = deferred(), active = context(1, "source", undefined, {
    send: async (peer, params) => { entered.resolve(); await held.promise; return { className: "Message", id: ++nextId, date: 1000, message: params.message, peerId: peer, out: true } }
  })
  t.after(() => held.resolve())
  let activeReceipt
  const activeReply = Effect.runPromise(owned.reply(active, "active", undefined, receipt => { activeReceipt = receipt }))
  await entered.promise
  const tokens = []
  for (let id = 2; id <= 132; id++) {
    let receipt
    await Effect.runPromise(owned.reply(context(id), "complete", undefined, token => { receipt = token }))
    tokens.push({ id, receipt })
  }
  held.resolve(); await activeReply
  let activeEdits = 0
  const activeEdit = context(1, "new source", 1, { edit: async () => { activeEdits++; return { unchanged: true } } })
  await Effect.runPromise(owned.edit(activeEdit, "updated active", activeReceipt))
  assert.equal(activeEdits, 1, "active ownership is not evicted while other replies complete")
  const retained = tokens.at(-1), invalidContext = context(retained.id, "new source", 1)
  let invalidOps = 0
  const guarded = { ...invalidContext, ops: { ...invalidContext.ops, edit: async () => { invalidOps++; return { unchanged: true } } } }
  for (const invalid of [
    { ...guarded, author: "712" }, { ...guarded, account: "802" },
    { ...guarded, message: { ...guarded.message, id: "999" } },
    { ...guarded, message: { ...guarded.message, threadId: "topic:8" } },
    { ...guarded, ops: { ...guarded.ops, lifetime: new AbortController().signal } }
  ]) await assert.rejects(Effect.runPromise(owned.edit(invalid, "must fail", retained.receipt)))
  assert.equal(invalidOps, 0, "full author/account/source/topic/epoch bindings reject before RPC")
  let evictedOps = 0
  await assert.rejects(Effect.runPromise(owned.edit(context(tokens[0].id, "new", 1, { edit: async () => { evictedOps++ } }), "must fail", tokens[0].receipt)))
  assert.equal(evictedOps, 0, "completed LRU eviction revokes its exact opaque token before RPC")
  assert.equal(tokens.length, 131)
  owned.close()

  let now = 100
  const fixed = new TelegramOwnedReplies(() => now)
  let receipt
  await Effect.runPromise(fixed.reply(context(500), "original", undefined, token => { receipt = token }))
  now += 29 * 60_000
  await Effect.runPromise(fixed.edit(context(500, "edited", 10), "one edit", receipt))
  now += 60_000
  let expiredOps = 0
  await assert.rejects(Effect.runPromise(fixed.edit(context(500, "later", 11, { edit: async () => { expiredOps++ } }), "expired", receipt)))
  assert.equal(expiredOps, 0, "successful edits do not refresh the original fixed expiry")
  fixed.close()

  const busyOwner = new TelegramOwnedReplies()
  let busyToken
  await Effect.runPromise(busyOwner.reply(context(700), "first", undefined, token => { busyToken = token }))
  const opGate = deferred(), opEntered = deferred()
  t.after(() => opGate.resolve())
  const firstEditContext = context(700, "revision one", 11, { edit: async () => { opEntered.resolve(); await opGate.promise; return { unchanged: true } } })
  const firstEdit = Effect.runPromise(busyOwner.edit(firstEditContext, "first edit", busyToken))
  await opEntered.promise
  let rejectedCalls = 0
  await assert.rejects(Effect.runPromise(busyOwner.edit(context(700, "revision two", 12, { edit: async () => { rejectedCalls++ } }), "concurrent", busyToken)))
  opGate.resolve(); await firstEdit
  await Effect.runPromise(busyOwner.edit(context(700, "revision three", 13), "later edit", busyToken))
  assert.equal(rejectedCalls, 0, "a rejected concurrent edit neither reaches RPC nor unlocks the active operation")
  busyOwner.close()
})

const issue = async (owned, ctx) => {
  let token
  await Effect.runPromise(owned.reply(ctx, "Original answer", undefined, value => { token = value }))
  assert.ok(token)
  return token
}

test("whole-response capabilities reject clones, foreign issuers and immutable scope changes before RPC", async () => {
  const owned = new TelegramOwnedReplies(), original = context(800), token = await issue(owned, original)
  let calls = 0
  const revised = context(800, "revised source", 1, { edit: async () => { calls++; return { unchanged: true } } })
  const { makeReplyReceipt } = await import(new URL(`core/ports/capabilities.${compiled ? "js" : "ts"}`, base))
  for (const foreign of [makeReplyReceipt(), Object.freeze({ ...token })]) await assert.rejects(Effect.runPromise(owned.edit(revised, "No", foreign)))
  const other = new TelegramOwnedReplies()
  await assert.rejects(Effect.runPromise(other.edit(revised, "No", token)))
  for (const change of [{ id: "manual-copy" }, { timestamp: 2 }, { sequence: 999 }, { replyToId: "foreign-parent" },
    { isDirect: true }, { fromSelf: true }, { chatId: "chat:6200" }, { threadId: "topic:8" }]) {
    await assert.rejects(Effect.runPromise(owned.edit({ ...revised, message: { ...revised.message, ...change } }, "No", token)))
  }
  await assert.rejects(Effect.runPromise(owned.edit({ ...revised, current: () => false }, "No", token)))
  assert.equal(calls, 0)
  await Effect.runPromise(owned.edit(revised, "Positive", token))
  await assert.rejects(Effect.runPromise(owned.edit(revised, "Replay", token)))
  assert.equal(calls, 1)
  owned.close(); other.close()
})

test("uncertain appended IDs fail closed while known-part edit failure permits only a newer explicit revision", async () => {
  const owned = new TelegramOwnedReplies(), token = await issue(owned, context(801))
  let edits = 0, sends = 0
  const first = context(801, "first edit", 1, { edit: async () => { edits++; throw Error("uncertain known edit") } })
  await assert.rejects(Effect.runPromise(owned.edit(first, "First", token)))
  await assert.rejects(Effect.runPromise(owned.edit(first, "Same-version retry", token)))
  assert.equal(edits, 1)
  const next = context(801, "newer", 2, { edit: async () => { edits++; return { unchanged: true } }, send: async () => { sends++; throw Error("unknown append ID") } })
  await assert.rejects(Effect.runPromise(owned.edit(next, "B".repeat(9000), token)))
  assert.equal(edits, 2); assert.equal(sends, 1)
  await assert.rejects(Effect.runPromise(owned.edit(context(801, "later", 3, { edit: async () => { edits++ } }), "No blind recovery", token)))
  assert.equal(edits, 2); assert.equal(sends, 1)
  owned.close()
})

test("shutdown and epoch abort during active native I/O cannot publish or revive ownership", { timeout: 5000 }, async t => {
  for (const close of ["owner", "epoch"]) {
    const owned = new TelegramOwnedReplies(), controller = new AbortController(), gate = deferred(), entered = deferred()
    t.after(() => gate.resolve())
    let token, published = 0
    const ctx = context(802, "source", undefined, { lifetime: controller.signal, send: async (peer, params) => {
      entered.resolve(); await gate.promise
      return { className: "Message", id: ++nextId, date: 1000, peerId: peer, message: params.message, out: true }
    } })
    const result = Effect.runPromise(owned.reply(ctx, "Pending", () => { published++ }, value => { token = value }))
    const settled = result.catch(() => {})
    await entered.promise
    if (close === "owner") owned.close(); else controller.abort()
    gate.resolve(); await settled
    assert.equal(published, 0)
    let calls = 0
    await assert.rejects(Effect.runPromise(owned.edit(context(802, "new", 1, { lifetime: controller.signal, edit: async () => { calls++ } }), "No revival", token)))
    assert.equal(calls, 0)
    assert.equal(owned.completed.size, 0)
  }
})

test("send-only legacy contexts retain ordinary delivery without issuing an editable receipt", async () => {
  const owned = new TelegramOwnedReplies(), ctx = { ...context(803), ops: undefined }
  let receipts = 0, ids = 0
  await Effect.runPromise(owned.reply(ctx, "Ordinary reply", () => { ids++ }, () => { receipts++ }))
  assert.equal(receipts, 0); assert.equal(ids, 1)
  owned.close()
})
