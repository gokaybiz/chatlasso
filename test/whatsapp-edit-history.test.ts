import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { HistoryStore } from "../src/adapters/msgplatforms/whatsapp/history.js"
import { makeWhatsAppParser } from "../src/adapters/msgplatforms/whatsapp/messages.js"
import type { ChatMessage } from "../src/core/message.js"
import { WhatsAppLiveEdits } from "../src/adapters/msgplatforms/whatsapp/live-edits.js"
import { routeMessage } from "../src/core/routing.js"
import { proto } from "@whiskeysockets/baileys"

const peer = "8888@lid"
const parse = makeWhatsAppParser({ id: "1111@s.whatsapp.net", lid: "9999@lid" }, false, peer)
const message = (id: string, text: string, seconds = 100): ChatMessage => ({ ...parse({
  key: { remoteJid: peer, id, fromMe: false }, messageTimestamp: seconds, message: { conversation: text }
})!, threadId: peer })

test("quoted original lookup is exact, account-local, cutoff-bound, and cannot revive a withdrawn row", async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-quoted-original-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new HistoryStore(root, "9999@lid", text => text.startsWith("Gokai"))
  try {
    const source = message("source", "actual human question", 100), sourceSequence = store.remember(source)!
    const request = { ...message("request", "answer", 101), replyToId: source.id, sequence: store.remember(message("request", "answer", 101))! }
    assert.equal(store.quotedOriginal(request)?.text, source.text)
    assert.equal(store.quotedOriginal({ ...request, chatId: "7777@lid", threadId: "7777@lid" }), undefined)
    assert.equal(store.quotedOriginal({ ...request, timestamp: 99 }), undefined)
    const control = message("control", "Gokai do something", 100)
    store.remember(control)
    assert.equal(store.quotedOriginal({ ...request, replyToId: control.id }), undefined)
    store.reserveId(peer, "sent-or-control-receipt", 100)
    assert.equal(store.quotedOriginal({ ...request, replyToId: "sent-or-control-receipt" }), undefined)
    const pending = message("pending", "not yet approved as conversation", 100)
    const pendingSequence = store.reserveDirect(pending)!
    assert.equal(store.quotedOriginal({ ...request, replyToId: pending.id }), undefined)
    assert.equal(store.confirmDirect({ ...pending, sequence: pendingSequence }), true)
    assert.equal(store.quotedOriginal({ ...request, replyToId: pending.id })?.text, pending.text)
    const unknownAuthor = { ...message("unknown-author", "no verified author", 100), speakerKey: null }
    store.remember(unknownAuthor)
    assert.equal(store.quotedOriginal({ ...request, replyToId: unknownAuthor.id }), undefined)
    const future = message("future", "not yet in the request window", 102)
    store.remember(future)
    assert.equal(store.quotedOriginal({ ...request, replyToId: future.id }), undefined)
    assert.equal(store.quotedOriginal(request)?.text, source.text, "ineligible targets cannot damage the genuine source")
    store.invalidateOriginal({ ...source, sequence: sourceSequence })
    assert.equal(store.quotedOriginal(request), undefined)
    assert.equal(store.remember(source), undefined, "replayed source cannot restore withdrawn text")
  } finally { store.close() }
})

test("only matching provisional author rows promote; invalidated and ordinary ID receipts never repopulate", async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-provisional-roles-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new HistoryStore(root, "9999@lid")
  try {
    const visible = message("visible", "still visible")
    const confirmed = { ...visible, sequence: store.reserveDirect(visible)! }
    assert.equal(store.confirmDirect(confirmed), true)
    const withdrawn = message("withdrawn", "must stay withdrawn")
    const stale = { ...withdrawn, sequence: store.reserveDirect(withdrawn)! }
    assert.equal(store.confirmDirect({ ...stale, speakerKey: "f".repeat(64) }), false)
    store.invalidateOriginal(stale)
    assert.equal(store.confirmDirect(stale), false, "an empty tombstone is not a provisional conversation")
    assert.equal(store.remember(stale), undefined, "a late original replay cannot overwrite the tombstone")
    const control = message("control", "never conversation evidence")
    assert.equal(store.confirmDirect({ ...control, sequence: store.reserveId(peer, control.id, control.timestamp)! }), false)
    const request = message("request", "Gokai summarize", 200)
    const anchor = { ...request, sequence: store.reserveId(peer, request.id, request.timestamp)! }
    assert.equal(store.count(anchor, { limit: 20 }), 1)
    assert.deepEqual(store.select(anchor, { limit: 1 }).map(row => [row.id, row.text, row.speakerKey]),
      [[confirmed.id, confirmed.text, confirmed.speakerKey]])
  } finally { store.close() }
})

test("an authenticated mention-only edit retains its empty cleaned body instead of exposing a native ID as a question", async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-empty-edit-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new HistoryStore(root, "9999@lid"), edits = new WhatsAppLiveEdits()
  try {
    const original = message("source", "Gokai hello")
    const request = { ...original, sequence: store.reserveDirect(original)! }
    const key = { remoteJid: peer, fromMe: false, id: request.id }
    edits.remember(request, peer, key)
    const accepted = edits.edit({ key: { ...key, id: "edit" }, message: { protocolMessage: {
      key, type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, timestampMs: 100001,
      editedMessage: { extendedTextMessage: { text: "@9999", contextInfo: { mentionedJid: ["9999@lid"] } } }
    } } }, { id: "1111@s.whatsapp.net", lid: "9999@lid" }, store)
    assert.ok(accepted)
    assert.equal(accepted.message.mentionsSelf, true)
    assert.equal(accepted.message.textWithoutSelfMention, "")
    assert.equal(routeMessage(accepted.message, "Gokai", undefined, new Set([peer])), undefined)
    assert.equal(edits.isCurrent(request), false)
  } finally { edits.clear(); store.close() }
})
