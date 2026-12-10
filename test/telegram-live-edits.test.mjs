import assert from "node:assert/strict"
import { test } from "node:test"

const { TelegramLiveEdits } = await import("../src/adapters/msgplatforms/telegram/live-edits.ts")
const original = { chatId: "supergroup:6100", threadId: "topic:7", id: "51", sequence: 51, timestamp: 100000,
  replyToId: "7", speaker: "Ari", speakerKey: "author", text: "original", fromSelf: false, isDirect: false, mentionsSelf: false, historical: false }
const update = { className: "UpdateEditChannelMessage", missed: false, pts: 11, message: { id: 51, date: 100,
  editDate: 100, peerId: { className: "PeerChannel", channelId: 6100n }, replyTo: { className: "MessageReplyHeader",
    forumTopic: true, replyToMsgId: 7 }, message: "edited" } }

test("source replay does not refresh its monotonic expiry and close revokes issued versions", () => {
  let now = 0, calls = 0
  const edits = new TelegramLiveEdits(() => now)
  assert.equal(edits.remember(original, "711", 10), true)
  assert.equal(edits.beginReply(original), true)
  const cached = [...edits.sources.values()][0]
  assert.equal(Object.hasOwn(cached, "message"), false)
  assert.equal(Object.hasOwn(cached.metadata, "text"), false)
  assert.equal(JSON.stringify(cached).includes("original"), false)
  now = 29 * 60_000
  assert.equal(edits.remember(original, "711", 10), true)
  assert.equal(edits.edit({ ...update, message: { ...update.message, out: true } }, "711", () => { calls++; throw new Error("untrusted body read") }), undefined)
  assert.equal(calls, 0)
  assert.equal(edits.isCurrent(original), true)
  const revised = edits.edit(update, "711", value => { calls++; return { authorized: true, message: { ...original, text: value.message.message } } })
  assert.equal(revised?.text, "edited")
  assert.ok(revised)
  assert.equal(edits.beginReply(revised), false, "a revised generation cannot fresh-send after its earlier response token was started")
  now = 31 * 60_000
  assert.equal(edits.isCurrent(original), false)
  assert.equal(edits.edit({ ...update, pts: 12 }, "711", () => { calls++; return { authorized: true, message: original } }), undefined)
  assert.equal(calls, 1)
  edits.close()
  assert.equal(edits.isCurrent(original), false)
})

test("metadata-only cache has a fixed insertion-based expiry and bounded insertion-order capacity", () => {
  let now = 0
  const edits = new TelegramLiveEdits(() => now)
  const source = (id, text = `body-${id}`) => ({ ...original, id: String(id), text })
  const first = source(1)
  edits.remember(first, "711", 1)
  now = 29 * 60_000
  assert.equal(edits.remember(first, "711", 1), true)
  assert.equal(edits.sources.size, 1)
  let newest
  for (let id = 2; id <= 4_097; id++) {
    newest = source(id)
    assert.equal(edits.remember(newest, "711", id), true)
  }
  assert.equal(edits.sources.size, 4_096)
  assert.equal(edits.sources.has(edits.key(first.chatId, first.id)), false)
  assert.equal(edits.isCurrent(first), false)
  const metadata = [...edits.sources.values()]
  assert(metadata.every(item => !Object.hasOwn(item, "message") && !Object.hasOwn(item.metadata, "text")));
  assert.equal(JSON.stringify(metadata).includes("body-"), false)
  now = 59 * 60_000 + 1
  assert.equal(edits.isCurrent(newest), false)
  assert.equal(edits.edit({ ...update, message: { ...update.message, id: 4_097 } }, "711", () => {
    assert.fail("expired cached source must not open the edit body")
  }), undefined)
  edits.close()
  assert.equal(edits.sources.size, 0, "teardown releases cached source metadata")
})
