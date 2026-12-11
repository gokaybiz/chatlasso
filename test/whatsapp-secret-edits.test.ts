import assert from "node:assert/strict"
import { createCipheriv, hkdfSync } from "node:crypto"
import test from "node:test"
import { proto, type Contact, type WAMessage } from "@whiskeysockets/baileys"
import { WhatsAppLiveEdits } from "../src/adapters/msgplatforms/whatsapp/live-edits.js"
import type { ChatMessage } from "../src/core/bot.js"
import type { HistoryStore } from "../src/adapters/msgplatforms/whatsapp/history.js"

const me = { id: "9999@lid", lid: "9999@lid", phoneNumber: "15550000000" } as Contact
const room = "123456@g.us", peer = "2222@lid", peerPn = "15551111111@s.whatsapp.net"
const ownPn = "15550000000@s.whatsapp.net"

function fixture(own = true, direct = false) {
  const chat = direct ? peer : room, author = own ? me.lid! : peer
  const key = { remoteJid: direct ? peerPn : room, ...(direct ? { remoteJidAlt: peer } : {}), id: "original", fromMe: own,
    ...(!own && !direct ? { participant: peerPn, participantAlt: peer } : {}) }
  const original = { chatId: chat, threadId: chat, id: key.id, timestamp: 100000, sequence: 1,
    fromSelf: own, isDirect: direct, historical: false, text: "Gokai old", speaker: "Fixture", speakerKey: "fixture-author" } as ChatMessage
  const secret = Buffer.alloc(32, 0x37), iv = Buffer.alloc(12, 0x29)
  const edits = new WhatsAppLiveEdits(() => 10)
  edits.remember(original, author, key, secret)
  let invalidations = 0
  const store = { invalidateOriginal: () => { invalidations++ } } as unknown as HistoryStore
  function encode(options: { secret?: Buffer; creator?: string; editor?: string; id?: string; type?: number; timestamp?: number } = {}) {
    const creator = options.creator ?? (own ? ownPn : peerPn), editor = options.editor ?? creator
    const clear = proto.Message.encode({ protocolMessage: { key: { id: options.id ?? key.id },
      type: options.type ?? proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      timestampMs: options.timestamp ?? 100001, editedMessage: { conversation: "Gokai new" } } }).finish()
    const derived = Buffer.from(hkdfSync("sha256", options.secret ?? secret, Buffer.alloc(32), Buffer.from(`${key.id}${creator}${editor}Message Edit`), 32))
    const cipher = createCipheriv("aes-256-gcm", derived, iv)
    const encPayload = Buffer.concat([cipher.update(clear), cipher.final(), cipher.getAuthTag()])
    derived.fill(0)
    return { key: { ...key, id: "notification" }, message: { messageContextInfo: { messageSecret: Buffer.alloc(32, 0x7d) },
      secretEncryptedMessage: { targetMessageKey: { id: key.id, remoteJid: chat, fromMe: true },
        secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT, encIv: iv, encPayload } } } as WAMessage
  }
  return { edits, encode, original, author, key, secret, store, invalidations: () => invalidations }
}

for (const [own, direct] of [[true, false], [false, false], [false, true]] as const) {
  test(`secret edit accepts verified PN/LID aliases (own=${own}, direct=${direct}) and metadata sibling`, () => {
    const f = fixture(own, direct)
    try {
      assert.equal(f.edits.edit(f.encode(), me, f.store)?.message.text, "Gokai new")
      const lid = own ? me.lid! : peer
      assert.equal(f.edits.edit(f.encode({ creator: lid, editor: lid, timestamp: 100002 }), me, f.store)?.message.revision?.editedAt, 100002)
    } finally { f.edits.clear() }
  })
}

test("encrypted rejection matrix leaves the issued original current and never opens forbidden ciphertext", () => {
  const f = fixture()
  try {
    for (const options of [{ secret: Buffer.alloc(32, 0x11) }, { id: "foreign" }, { type: proto.Message.ProtocolMessage.Type.REVOKE },
      { timestamp: 99999 }, { timestamp: 0 }, { timestamp: Number.MAX_SAFE_INTEGER }]) {
      assert.equal(f.edits.edit(f.encode(options), me, f.store), undefined)
      assert.equal(f.edits.isCurrent(f.original), true)
    }
    let reads = 0
    for (const boundary of ["view-once", "actor", "room", "unknown"] as const) {
      const raw = f.encode()
      Object.defineProperty(raw.message!.secretEncryptedMessage!, "encPayload", { get() { reads++; throw Error("forbidden ciphertext") } })
      if (boundary === "view-once") raw.key.isViewOnce = true
      if (boundary === "actor") { raw.key.fromMe = false; raw.key.participant = peerPn; raw.key.participantAlt = peer }
      if (boundary === "room") raw.key.remoteJid = "654321@g.us"
      if (boundary === "unknown") raw.message!.secretEncryptedMessage!.targetMessageKey!.id = "unknown"
      assert.equal(f.edits.edit(raw, me, f.store), undefined)
    }
    assert.equal(reads, 0)
    assert.equal(f.invalidations(), 0)
    assert.equal(f.edits.isCurrent(f.original), true)
  } finally { f.edits.clear() }
})

test("replayed originals cannot replace or renew the cached secret and clear wipes its owned copy", () => {
  const f = fixture()
  const records = (f.edits as unknown as { originals: Map<string, { messageSecret: Buffer; version: { expires: number } }> }).originals
  const record = records.get(`${room}\0original`)!, copy = record.messageSecret, expires = record.version.expires
  assert.notEqual(copy, f.secret)
  assert.equal(f.edits.remember(f.original, f.author, f.key, Buffer.alloc(32, 0x99)), true)
  assert.equal(record.messageSecret, copy)
  assert.deepEqual(copy, f.secret)
  assert.equal(record.version.expires, expires)
  f.edits.clear()
  assert.ok(copy.every(byte => byte === 0))
  assert.ok(f.secret.every(byte => byte === 0x37), "caller-owned key is not wiped")
})
