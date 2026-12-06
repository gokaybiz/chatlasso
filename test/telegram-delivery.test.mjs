import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { Effect } from "effect"
import { sendReply } from "../src/adapters/msgplatforms/telegram/delivery.ts"

const { Api, Logger, TelegramClient, sessions, utils } = createRequire(import.meta.url)("teleproto")
const peer = new Api.PeerChannel({ channelId: 51n })
const header = () => new Api.MessageReplyHeader({ forumTopic: true, replyToTopId: 7, replyToMsgId: 8, quoteText: "forged preview" })
const message = (text, entities = [], id = 12) => new Api.Message({ id, date: 1, peerId: peer, replyTo: header(), message: text, entities })
const target = m => ({ id: String(m.id), chatId: "supergroup:51", threadId: "topic:7", text: m.message })

// Exercise Teleproto's real sendMessage → messages.SendMessage → InputReplyToMessage serialization.
async function send(m, body) {
  const calls = [], receipts = []
  const client = new TelegramClient(new sessions.StringSession(""), 123, "a".repeat(32), { baseLogger: new Logger("none") })
  client.getInputEntity = async original => {
    assert.equal(original, peer)
    return new Api.InputPeerChannel({ channelId: 51n, accessHash: 3n })
  }
  client.getPeerId = async p => utils.getPeerId(p)
  client.invoke = async req => {
    assert(req instanceof Api.messages.SendMessage)
    assert(req.replyTo instanceof Api.InputReplyToMessage)
    assert(req.replyTo.getBytes().length > 0) // needs real TL entities, not JSON-shaped imitations
    calls.push(req)
    return new Api.UpdateShortSentMessage({ id: 700 + calls.length, pts: 1, ptsCount: 1, date: 2, out: true })
  }
  try {
    await Effect.runPromise(sendReply(m, client.sendMessage.bind(client), body, target(m), id => receipts.push(id)))
    assert.deepEqual(receipts, [String(700 + calls.length)])
    return calls
  } finally { await client.destroy() }
}

test("Telegram serializes a quote from the original, preserving native formatting, not the incoming quote preview", { timeout: 5000 }, async () => {
  const original = "  café 🧶?"
  const bold = new Api.MessageEntityBold({ offset: 2, length: 4 })
  const emoji = new Api.MessageEntityCustomEmoji({ offset: 7, length: 2, documentId: 3n })
  const [req] = await send(message(original, [bold, emoji]), "Fine.")
  assert.equal(req.message, "🤖 Fine.")
  assert.equal(req.noWebpage, true)
  assert.deepEqual(req.entities, [])
  const h = req.replyTo
  assert.deepEqual([h.replyToMsgId, h.topMsgId, h.quoteText, h.quoteOffset], [12, 7, original, 0])
  assert.deepEqual(h.quoteEntities, [bold, emoji])
  assert.equal(h.replyToPeerId, undefined)
})

test("Telegram bounds UTF-8 quote bytes and each marked UTF-16 message; topic-root replies omit redundant topMsgId", { timeout: 5000 }, async () => {
  const original = "a".repeat(1022) + "🧶 beyond", body = "a".repeat(4092) + "🧶" + "b".repeat(70)
  const calls = await send(message(original, [], 7), body)
  assert.equal(calls.length, 2)
  for (const { message: part, replyTo } of calls) {
    assert(part.startsWith("🤖 ") && part.length <= 4096 && part.isWellFormed())
    assert.equal(replyTo.replyToMsgId, 7)
    assert.equal(replyTo.topMsgId, undefined)
    assert.equal(replyTo.quoteText, "a".repeat(1022))
  }
  assert.equal(calls.map(c => c.message.slice("🤖 ".length)).join(""), body)
})

test("Telegram never sends a mismatched clipped formatting range or quotes a changed receipt", { timeout: 5000 }, async () => {
  const text = "p" + "a".repeat(1024)
  const [partial] = await send(message(text, [new Api.MessageEntityItalic({ offset: 1, length: 1024 })]), "ok")
  assert.equal(partial.replyTo.quoteText, "p")
  const [full] = await send(message(text, [new Api.MessageEntityBold({ offset: 0, length: text.length })]), "ok")
  assert.equal(full.replyTo.replyToMsgId, 12) // still a native reply if no complete styled prefix fits
  assert.equal(full.replyTo.quoteText, undefined)
  const original = message("original"), gone = () => assert.fail("must not send")
  for (const forged of [{ ...target(original), threadId: "topic:9" }, { ...target(original), text: "replacement" }])
    await assert.rejects(Effect.runPromise(sendReply(original, gone, "ok", forged)), /Invalid Telegram reply target/)
})
