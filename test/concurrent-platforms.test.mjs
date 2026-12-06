// Three production listener loops, real Teleproto dispatch and native-shaped Baileys events; no messaging or model network.
import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"

const dist = process.env.CHAT_TEST_TELEGRAM_DIST, base = dist ?? new URL("../src/", import.meta.url)
const require = createRequire(base), { Effect } = await import(pathToFileURL(require.resolve("effect")))
const { Api, TelegramClient, sessions, Logger } = require("teleproto")
const load = name => import(new URL(name + (dist ? ".js" : ".ts"), base))
const { makeTelegramDriver } = await load("adapters/msgplatforms/telegram/index")
const { makeWhatsAppDriver } = await load("adapters/msgplatforms/whatsapp/index")
const { makeChatDriver } = await load("core/driver")
const { activeListeners, prepareListeners } = await load("operator/listeners")
const { liveNoteStores } = await load("operator/sqlite-note-store-layer")

test("concurrent WhatsApp DM + Telegram DM + plugin: same request ID, separate evidence, native destinations and cleanup", { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "chat-parallel-native-")); t.after(() => rm(root, { force: true, recursive: true }))
  const waDM = "881@lid", waPN = "881@s.whatsapp.net", pluginRoom = "plugin-native-room@g.us", tgPeer = new Api.PeerUser({ userId: 881n }), me = { id: "337:4@s.whatsapp.net", lid: "338:4@lid" }
  const sent = [], transcripts = [], plans = [], ready = Array.from({ length: 3 }, () => Promise.withResolvers()), delivered = Promise.withResolvers()
  let running = false, waEvents, tgClient, plugEmit
  const ended = new Set()
  const record = (key, chat, parent, body, original) => {
    sent.push({ key, chat, parent, body, original })
    if (sent.filter(item => item.parent === "10").length === 3) delivered.resolve()
  }
  const wa = makeWhatsAppDriver({ stateDir: root }, {
    auth: async () => ({ state: { creds: { me } }, saveCreds: async () => {} }),
    connect() {
      const ev = new EventEmitter()
      waEvents = ev
      setImmediate(() => { ev.emit("connection.update", { connection: "open" }); if (running) ready[0].resolve() })
      return { user: me, ev, end: async () => { if (running) ended.add("wa") }, groupFetchAllParticipating: async () => ({}),
        fetchMessageHistory: async () => { throw Error("unexpected backfill") },
        sendMessage: async (chat, payload, options) => { record("wa", chat, options.quoted.key.id, payload.text, options.quoted.message.conversation) } }
    }, historyWaitMs: 1
  })
  const profile = join(root, "telegram-account-default")
  await mkdir(profile, { mode: 0o700 }); await writeFile(join(profile, "session.json"), JSON.stringify({ accountId: "337", session: "test-session" }), { mode: 0o600 })
  const tg = makeTelegramDriver({ CHAT_SUMMARIZER_STATE_DIR: root, TELEGRAM_API_ID: "44", TELEGRAM_API_HASH: "f".repeat(32),
    TELEGRAM_ALLOWED_GROUPS: '{"chat:774":["881"]}' }, undefined, (_auth, saved) => {
    assert.equal(saved, "test-session")
    const client = new TelegramClient(new sessions.StringSession(""), 44, "f".repeat(32), { baseLogger: new Logger("none") })
    tgClient = client
    client.connect = async () => true
    client.isUserAuthorized = async () => true
    client.getMe = async () => new Api.User({ id: 337n, self: true })
    client.iterDialogs = async function*() { yield { entity: new Api.User({ id: 881n, firstName: "Same" }), get message() { assert.fail("read dialog body") } } }
    client.destroy = async () => { if (running) ended.add("tg") }
    const on = client.updates.on.bind(client.updates)
    client.updates.on = (names, cb) => { const off = on(names, cb); if (Array.isArray(names)) ready[1].resolve(); return off }
    client.sendMessage = async (target, params) => {
      record("tg", target.userId.toString(), String(params.replyTo), params.message, params.quoteText)
      return new Api.Message({ id: 600 + params.replyTo, out: true, peerId: target, message: params.message, date: 101 })
    }
    return client
  })
  const portable = makeChatDriver({ allowedChats: [pluginRoom], history: { kind: "observed" }, normalize: m => m,
    subscribe: emit => Effect.callback(() => { plugEmit = emit; ready[2].resolve(); return Effect.sync(() => ended.add("plugin")) }),
    delivery: { kind: "native", reply: (original, body) => Effect.sync(() => record("plugin", original.chatId, original.id, body, original.text)) } })
  const plugin = { ...portable, withSelection: s => {
    assert.deepEqual(s.chats, [{ kind: "group", id: pluginRoom }]); return portable
  } }
  const entries = new Map([["whatsapp", wa], ["telegram", tg], ["plugin:example", plugin]])
  const [inventoryWA, inventoryTG] = await Promise.all([wa, tg].map(d => Effect.runPromise(d.discoverChats)))
  const listeners = await prepareListeners({ get: key => ({ key, label: key, load: async () => entries.get(key) }) }, { version: 1, listeners: [
    { driver: "whatsapp", account: inventoryWA.account, chats: [{ kind: "direct", id: waDM }] },
    { driver: "telegram", account: inventoryTG.account, chats: [{ kind: "direct", id: inventoryTG.chats.find(c => c.kind === "direct").id }] },
    { driver: "plugin:example", chats: [{ kind: "group", id: pluginRoom }] }
  ] })
  running = true
  const stop = new AbortController(), provider = {
    planIntent: q => Effect.sync(() => { plans.push(q); return q === "recap" ? { kind: "summary", window: "1", text: null } : {kind:"chat",window:null,text:null} }),
    answerGeneral: () => Effect.succeed({status:"answered",answer:"Noted."}),
    summarize: input => Effect.sync(() => { const rows = JSON.parse(input); transcripts.push(rows.map(r => r.text)); return { events: [rows[0].text], participants: [], discussions: [] } })
  }
  const program = activeListeners(listeners, provider, { botName: "Fixture", defaultLanguage: "en" }, join(root, "memory")).pipe(Effect.provide(liveNoteStores))
  const done = Effect.runPromise(program, { signal: stop.signal })
  const until = async event => {
    let timer
    try {
      return await Promise.race([event, done.then(() => { throw Error("listeners ended unexpectedly") }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`Fixture timed out after ${plans.length} plans, ${transcripts.length} reads, ${sent.length} sends`)), 4000) })])
    } finally { clearTimeout(timer) }
  }
  const utterance = "@Fixture recap", markers = ["The kettle arrived.", "The lantern arrived.", "The hammock arrived."]
  try {
    await until(Promise.all(ready.map(r => r.promise)))
    const raw = (id, conversation, remoteJid = waPN) => ({ key: { remoteJid, remoteJidAlt: remoteJid === waPN ? waDM : undefined, id, fromMe: false }, pushName: "Same",
      messageTimestamp: Number(id), message: { conversation } })
    waEvents.emit("messages.upsert", { type: "notify", messages: [raw("7", utterance, "774@g.us"), raw("8", utterance, "882@s.whatsapp.net"), raw("9", markers[0]), raw("10", utterance)] })
    const tgSend = async (id, text, other = false) => {
      const peer = other ? new Api.PeerUser({ userId: 882n }) : tgPeer, user = new Api.User({ id: peer.userId, firstName: "Same" })
      return tgClient.updates.dispatch(new Api.UpdateNewMessage({ message: new Api.Message({ id, peerId: peer, message: text, date: id }), pts: id, ptsCount: 1 }),
        new Map([[peer.userId.toString(), user]]))
    }
    await tgSend(8, utterance, true); await tgSend(9, markers[1]); await tgSend(10, utterance)
    for (const [id, text] of [["9", markers[2]], ["10", utterance]])
      plugEmit({ id, chatId: pluginRoom, threadId: pluginRoom, timestamp: Number(id)*1000, speaker: "Same", text, historical: false, fromSelf: false, isDirect: false, mentionsSelf: false })
    await until(delivered.promise)
  } finally { stop.abort(); await done.catch(() => {}) }
  assert.deepEqual(plans.sort(), ["recap", "recap", "recap", markers[0], markers[1]].sort())
  assert.deepEqual(transcripts.sort(), markers.map(s => [s]).sort())
  for (const [i, key] of ["wa", "tg", "plugin"].entries()) {
    const m = sent.find(s => s.key === key && s.parent === "10")
    assert.equal(m.parent, "10"); assert.equal(m.original, utterance); assert.equal(m.chat, key === "tg" ? "881" : key === "wa" ? waDM : pluginRoom)
    assert.ok(m.body.includes(markers[i])); if (key !== "plugin") assert.ok(m.body.startsWith("🤖 "))
  }
  assert.deepEqual([...ended].sort(), ["plugin", "tg", "wa"])
})
