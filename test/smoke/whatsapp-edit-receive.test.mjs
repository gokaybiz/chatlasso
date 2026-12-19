import assert from "node:assert/strict"
import test from "node:test"
import { createCipheriv, createHash, hkdfSync } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import { makeInstalledBaileysUpsertProducer } from "./baileys-upsert-producer.mjs"
import { DEFAULT_CONNECTION_CONFIG, makeEventBuffer, proto, useMultiFileAuthState } from "@whiskeysockets/baileys"

const require = createRequire(import.meta.url)
const { default: processMessage } = await import(new URL("./Utils/process-message.js", pathToFileURL(require.resolve("@whiskeysockets/baileys"))).href)
const source = process.env.CHAT_TEST_EDIT_RECEIVE_SOURCE === "1"
const base = source ? "../../src" : "../../dist", extension = source ? "ts" : "js"
const app = path => import(new URL(`${base}/${path}.${extension}`, import.meta.url))
const { runBot } = await app("core/bot")
const { makeWhatsAppDriver } = await app("adapters/msgplatforms/whatsapp/index")
const { WhatsAppLiveEdits } = await app("adapters/msgplatforms/whatsapp/live-edits")
const { makeWhatsAppParser } = await app("adapters/msgplatforms/whatsapp/messages")
const { HistoryStore } = await app("adapters/msgplatforms/whatsapp/history")
const me = { id: "1111@s.whatsapp.net", lid: "9999@lid", name: "Fixture" }
const room = "123456@g.us", peer = "2222@lid"
const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
logger.level = "silent"
const codec = message => proto.Message.decode(proto.Message.encode(message).finish())
const wrap = (message, depth = 1) => {
  for (let i = 0; i < depth; i++) message = { editedMessage: { message } }
  return message
}

for (const own of [false, true]) for (const sameId of [false, true]) for (const encrypted of [false, true]) test(`SDK buffered ${encrypted ? "encrypted " : "wrapped "}${own ? "owner" : "peer"} edit ${sameId ? "coalesced on source ID" : "with a distinct ID"} newly addresses the bot once and then replaces its owned reply`, { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-sdk-edit-receive-"))
  const auth = await useMultiFileAuthState(join(root, "whatsapp-account-default", "auth"))
  auth.state.creds.me = me
  await auth.saveCreds()
  const stop = new AbortController(), ready = Promise.withResolvers(), planned = Promise.withResolvers()
  const sent = Promise.withResolvers(), changed = Promise.withResolvers(), restored = Promise.withResolvers()
  const ev = makeEventBuffer(logger), originalEmit = ev.emit, updates = [], upserts = [], upsertFlags = [], plans = [], sends = [], edits = [], requests = []
  // messages-recv.js cleanMessage(msg) then awaits chats.js upsertMessage(msg, type).
  // Execute that installed chats.js initializer; no positive raw upsert is emitted by this fixture.
  const sdkUpsert = makeInstalledBaileysUpsertProducer({ ev, creds: auth.state.creds, logger, processMessage })
  ev.on("messages.upsert", batch => {
    upserts.push(...batch.messages)
    upsertFlags.push({ type: batch.type, requestId: batch.requestId })
  })
  ev.on("messages.update", rows => updates.push(...rows.map(row => Object.keys(row.update.message ?? {}))))
  const key = { remoteJid: room, id: "test-original", fromMe: own,
    ...(own ? {} : { participant: "2222@s.whatsapp.net", participantAlt: peer }) }
  const sourceSecret = Buffer.alloc(32, own ? 0x41 : 0x42)
  const original = { key, messageTimestamp: 300, message: codec({ conversation: "test",
    ...(encrypted ? { messageContextInfo: { messageSecret: sourceSecret } } : {}) }) }
  const marker = { key: { remoteJid: room, id: "ready", fromMe: false, participant: peer }, messageTimestamp: 301, message: { conversation: "Readiness marker" } }
  const socket = { ev, user: me, groupFetchAllParticipating: async () => ({}), end: async () => {},
    requestPairingCode: async () => { throw Error("No pairing permitted") },
    fetchMessageHistory: async () => { throw Error("No native network permitted") },
    sendMessage: async (chat, content, options) => { sends.push({ chat, content, options }); sent.resolve() },
    editMessage: async (chat, message, options) => {
      edits.push({ chat, message, options })
      if (edits.length === 1) changed.resolve()
      if (edits.length === 2) restored.resolve()
    } }
  const account = "whatsapp:" + createHash("sha256").update("namespace\0" + me.lid).digest("hex")
  const driver = makeWhatsAppDriver({ stateDir: root }, { connect: () => {
    setImmediate(async () => {
      try {
        ev.emit("connection.update", { connection: "open" })
        await sdkUpsert(original, "notify")
        await sdkUpsert(marker, "notify")
      } catch (error) { ready.reject(error) }
    })
    return socket
  } }, { account, chats: [{ kind: "group", id: room }] })
  const observed = { ...driver, run: (emit, tracked, addressed) => driver.run(message => {
    requests.push(message)
    emit(message)
    if (message.id === marker.key.id) ready.resolve()
  }, tracked, addressed) }
  const provider = { summarize: () => Effect.die("No summary expected"),
    planIntent: text => Effect.sync(() => { plans.push(text); planned.resolve(); return { kind: "chat", window: null, text: null } }),
    answerGeneral: text => Effect.succeed({ status: "answered", answer: text === "@gokai naber" ? "İyiyim, sen nasılsın?" : "Yeniden selam!" }) }
  const running = Effect.runPromise(runBot(observed, provider, { botName: "Gokai", defaultLanguage: "tr" }), { signal: AbortSignal.any([stop.signal, t.signal]) })
  const settled = running.catch(() => {})
  t.after(async () => { stop.abort(); ev.flush(); await settled; await rm(root, { recursive: true, force: true }) })
  await ready.promise
  assert.deepEqual(plans, [], "the original plain test is not a request")
  const publish = async (id, text, editedAt, type = "notify") => {
    const editKey = { ...key, remoteJid: room }
    let message
    if (encrypted) {
      const clear = Buffer.from(proto.Message.encode({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        key: editKey, timestampMs: editedAt, editedMessage: { conversation: text } } }).finish())
      const iv = Buffer.alloc(12, editedAt & 0xff)
      const creator = own ? me.lid : peer
      const editor = own ? me.lid : peer
      const derived = Buffer.from(hkdfSync("sha256", sourceSecret, Buffer.alloc(32), Buffer.from(`${key.id}${creator}${editor}Message Edit`), 32))
      const cipher = createCipheriv("aes-256-gcm", derived, iv)
      message = { messageContextInfo: { messageSecret: Buffer.alloc(32, 0x7d) },
        secretEncryptedMessage: { targetMessageKey: { ...editKey, fromMe: true },
        secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT, encIv: iv,
        encPayload: Buffer.concat([cipher.update(clear), cipher.final(), cipher.getAuthTag()]) } }
      derived.fill(0)
    } else message = codec(wrap({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      key: editKey, timestampMs: editedAt, editedMessage: { conversation: text } } }))
    const raw = { key: { ...key, id: sameId ? key.id : id }, messageTimestamp: 300, message }
    ev.buffer()
    try {
      await sdkUpsert(raw, type)
    } finally { ev.flush() }
  }
  const editTimes = sameId ? [301123, 301234, 301456, 301567] : [300001, 300002, 300004, 300005]
  const hostileCoalesce = async text => {
    const attackerKey = { remoteJid: room, id: `foreign-${upserts.length}`, fromMe: false,
      participant: "3333@s.whatsapp.net", participantAlt: "3333@lid" }
    const attacker = { key: attackerKey, messageTimestamp: 301,
      message: codec({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        key, timestampMs: 301222, editedMessage: { conversation: text } } }) }
    ev.buffer()
    try {
      ev.emit("messages.upsert", { type: "notify", messages: [original, attacker] })
      await processMessage(attacker, { ev, creds: auth.state.creds, logger })
    } finally { ev.flush() }
    const absorbed = upserts.find(raw => raw.key.id === key.id && raw.message?.editedMessage?.message?.conversation === text)
    assert.equal(absorbed?.message.editedMessage.message.conversation, text,
      "SDK buffer reproduces participant-blind update absorption")
    await new Promise(resolve => setImmediate(resolve))
  }
  if (sameId && !own) {
    await hostileCoalesce("@gokai ATTACKER MUST NOT ROUTE BEFORE")
    assert.deepEqual(plans, [], "the unauthenticated absorbed text never triggers semantic work")
    assert.equal(sends.length, 0)
    assert.equal(edits.length, 0)
  }
  await publish("native-edit-1", "@gokai naber", editTimes[0])
  if (sameId) {
    if (!encrypted) {
      // Baileys 7.2 deduplicates processMessage by sender and ID; the raw upsert still carries the protocol edit.
      const carrier = upserts.filter(raw => raw.key.id === key.id).at(-1)
      assert.equal(carrier.messageTimestamp, 300)
      assert.deepEqual(carrier.message, codec(wrap({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        key: { ...key, remoteJid: room }, timestampMs: editTimes[0], editedMessage: { conversation: "@gokai naber" } } })))
    }
    await planned.promise
    assert.deepEqual(plans, ["naber"], "the SDK's same-ID edit carrier is a live addressed revision")
    if (!own) {
      await hostileCoalesce("@gokai ATTACKER MUST NOT ROUTE AFTER")
      assert.deepEqual(plans, ["naber"], "a later hostile coalesced body cannot replace the authenticated raw revision")
    }
  }
  // Planning can finish several event-loop turns before native dispatch.
  await sent.promise
  assert.equal(sends.length, 1)
  assert.equal(edits.length, 0)
  await new Promise(resolve => setImmediate(resolve))
  await publish("native-edit-2", "@gokai tekrar selam ver", editTimes[1])
  await changed.promise
  await new Promise(resolve => setImmediate(resolve))
  await publish("duplicate-edit", "@gokai tekrar selam ver", editTimes[1])
  await publish("historical-edit", "@gokai historical must not run", sameId ? 301345 : 300003, "append")
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plans, ["naber", "tekrar selam ver"])
  assert.equal(sends.length, 1)
  assert.equal(edits.length, 1)
  await publish("removed-addressing", "tekrar selam ver", editTimes[2])
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(plans, ["naber", "tekrar selam ver"], "removing the mention triggers no new semantic work")
  assert.equal(edits.length, 1, "the already delivered reply remains unchanged")
  await publish("restored-addressing", "@gokai tekrar selam ver", editTimes[3])
  await restored.promise
  assert.deepEqual(plans, ["naber", "tekrar selam ver", "tekrar selam ver"])
  assert.equal(sends.length, 1, "re-addressing reuses the retained owned reply")
  assert.equal(edits.length, 2)
  assert.deepEqual(updates.slice(0, 4), sameId || encrypted ? [] : Array.from({ length: 4 }, () => ["editedMessage"]), "buffer updates are not treated as fresh edits")
  for (const [id, message] of [
    [key.id, { editedMessage: { message: { conversation: "@gokai correlated must not run" } } }],
    [key.id, codec(wrap({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      key, timestampMs: 303123, editedMessage: { conversation: "@gokai correlated protocol must not run" } } }))],
    ["correlated-new", codec({ conversation: "@gokai correlated new request must not run" })]
  ]) {
    const correlated = { key: { ...key, id }, messageTimestamp: 303, message }
    ev.buffer()
    try { ev.emit("messages.upsert", { type: "notify", requestId: "fixture-request", messages: [correlated] }) }
    finally { ev.flush() }
    assert.deepEqual(upsertFlags.at(-1), { type: "notify", requestId: "fixture-request" }, "SDK buffer preserves request correlation")
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(plans, ["naber", "tekrar selam ver", "tekrar selam ver"], "correlated upserts never become fresh instructions")
    assert.equal(sends.length, 1)
    assert.equal(edits.length, 2)
  }
  ev.emit("messages.update", [{ key, update: { message: { editedMessage: { message: { conversation: "@gokai update event must not run" } } } } }])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plans, ["naber", "tekrar selam ver", "tekrar selam ver"], "correlated and standalone update events are inert")
  assert.equal(sends[0].chat, room)
  assert.equal(sends[0].content.text, "🤖 İyiyim, sen nasılsın?")
  assert.equal(sends[0].options.quoted.key.id, key.id)
  const outgoing = edits[0].message.protocolMessage
  assert.equal(outgoing.key.id, sends[0].options.messageId, "the second edit replaces the exact owned bot message")
   assert.equal(edits[1].message.protocolMessage.key.id, sends[0].options.messageId, "re-addressing replaces the same owned bot message")
  assert.equal(outgoing.editedMessage.extendedTextMessage.text, "🤖 Yeniden selam!")
  const revised = requests.filter(message => message.revision)
  assert.deepEqual(revised.map(message => [message.id, message.timestamp, message.revision.editedAt]), [
    [key.id, 300000, editTimes[0]], [key.id, 300000, editTimes[1]],
    [key.id, 300000, editTimes[2]], [key.id, 300000, editTimes[3]]
  ])
  assert.equal(revised[0].sequence, revised[1].sequence)
  stop.abort()
  await settled
  assert.equal(ev.emit, originalEmit, "session teardown restores the original SDK emitter method")
})

test("wrapped edit metadata rejects excessive depth, ambiguity, unknown actors and stale sources before replacement body access", async t => {
  const directory = await mkdtemp(join(tmpdir(), "wa-edit-envelope-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new HistoryStore(directory, me.lid)
  t.after(() => store.close())
  const key = { remoteJid: room, id: "source", fromMe: false, participant: "2222@s.whatsapp.net", participantAlt: peer }
  const raw = { key, messageTimestamp: 300, message: { conversation: "test" } }
  const parsed = makeWhatsAppParser(me, false)(raw)
  assert.ok(parsed)
  const original = { ...parsed, sequence: store.remember(parsed) }
  for (const kind of ["depth", "ambiguous", "unknown", "foreign", "stale", "expired", "protected"]) {
    let now = 0, bodyReads = 0, protectedReads = 0
    const live = new WhatsAppLiveEdits(() => now)
    assert.equal(live.remember(original, peer, key), true)
    const protocol = proto.Message.ProtocolMessage.create({ type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      key: { ...key, id: kind === "unknown" ? "unknown" : key.id }, timestampMs: kind === "stale" ? 299999 : 300001 })
    Object.defineProperty(protocol, "editedMessage", { get() { bodyReads++; throw Error("untrusted replacement opened") } })
    let message = wrap({ protocolMessage: protocol }, kind === "depth" ? 6 : 1)
    if (kind === "ambiguous") message = { protocolMessage: protocol, editedMessage: { message: { conversation: "not a protocol" } } }
    if (kind === "protected") Object.defineProperty(message, "viewOnceMessage", { enumerable: true, get() { protectedReads++; throw Error("protected content opened") } })
    if (kind === "expired") now = 30 * 60000
    const result = live.edit({ key: { ...key, id: "edit", ...(kind === "foreign" && { participantAlt: "3333@lid" }) }, messageTimestamp: 300, message }, me, store)
    if (kind === "protected") { assert.equal(result?.message.text, ""); assert.equal(live.isCurrent(original), false) }
    else assert.equal(result, undefined, kind)
    assert.equal(bodyReads, 0, kind)
    assert.equal(protectedReads, 0, kind)
    live.clear()
  }
  const deepest = new WhatsAppLiveEdits(() => 0)
  assert.equal(deepest.remember(original, peer, key), true)
  const valid = { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, key, timestampMs: 300002,
    editedMessage: { conversation: "@gokai naber" } }
  assert.equal(deepest.edit({ key: { ...key, id: "deep-valid" }, messageTimestamp: 300,
    message: wrap({ protocolMessage: valid }, 5) }, me, store)?.message.text, "@gokai naber")
  deepest.clear()
})
