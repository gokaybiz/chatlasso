import { intentClockContext } from "../src/core/conversation/windows.js"
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { Effect, Fiber } from "effect"
import { makeModelProvider, type ModelRequest } from "../src/core/model.js"
import {
  decodeMessageNode, DisconnectReason, generateWAMessageContent, generateWAMessageFromContent, proto, useMultiFileAuthState,
  type Contact, type WAMessage, type WAMessageKey
} from "@whiskeysockets/baileys"
import { runBot, type ChatDriver, type ChatMessage } from "../src/core/bot.js"
import { makeChatDriver } from "../src/core/driver.js"
import { prepareQuestion } from "../src/core/conversation/dialogue.js"
import { addressedText } from "../src/core/interaction/bot-name.js"
import { makeWhatsAppDriver } from "../src/adapters/msgplatforms/whatsapp/index.js"
import { prepareListeners } from "../src/operator/listeners.js"
import { WhatsAppAttribution } from "../src/adapters/msgplatforms/whatsapp/attribution.js"
import { activityReport } from "../src/core/evidence/activity.js"
import { makeWhatsAppParser, participantTag } from "../src/adapters/msgplatforms/whatsapp/messages.js"
import { HistoryStore, readHistory } from "../src/adapters/msgplatforms/whatsapp/history.js"
import { groupPublicNames, readGroupAliases } from "../src/adapters/msgplatforms/whatsapp/labels.js"
import { WhatsAppLiveEdits } from "../src/adapters/msgplatforms/whatsapp/live-edits.js"
import { makeSqliteMemory } from "../src/adapters/storage/sqlite-note-store.js"
import type { Socket } from "../src/adapters/msgplatforms/whatsapp/transport.js"

const me = { id: "1111:4@s.whatsapp.net", lid: "9999:4@lid", name: "Fixture bot" }
const parseLive = makeWhatsAppParser(me, false), parseHistorical = makeWhatsAppParser(me, true)
const room = "123456@g.us", pn = "2222@s.whatsapp.net", lid = "9999@lid"

// Programmatic equivalent of a previously saved exact group selection for these synthetic accounts.
function selectedGroups(options: NonNullable<Parameters<typeof makeWhatsAppDriver>[0]> & { owner?: string; groups?: readonly string[] }, runtime: Parameters<typeof makeWhatsAppDriver>[1]) {
  const { owner = lid, groups = [room], ...native } = options
  const account = "whatsapp:" + createHash("sha256").update("namespace\0" + owner).digest("hex")
  return makeWhatsAppDriver(native, runtime, { account, chats: groups.map(id => ({kind:"group", id})) })
}
const raw = (id: string, sec: number, text: string, chat = room): WAMessage => ({
  key: { remoteJid: chat, participant: pn, id, fromMe: false }, pushName: "Sample speaker",
  messageTimestamp: sec, message: { conversation: text }
})
const mention = (id = "command", sec = 300, command = "@Gokai recap the last three messages"): WAMessage => ({ ...raw(id,sec,""),
  message: { extendedTextMessage: { text: `@9999 ${command}`, contextInfo: { mentionedJid: [lid] } } }
})
function fakeSocket(user?: Contact) {
  const ev = new EventEmitter()
  const sock: { -readonly [K in keyof Socket]: Socket[K] } = { user, ev, groupFetchAllParticipating: async () => ({}), end: async () => {}, requestPairingCode: async () => "test-code",
    fetchMessageHistory: async () => { throw Error("No older history") }, sendMessage: async () => {} }
  return { sock, ev }
}
const close = (ev: EventEmitter, code: number) => ev.emit("connection.update", { connection: "close", lastDisconnect: { error: Object.assign(new Error("test"), { output: { statusCode: code } }), date: new Date() } })
const sync = (ev: EventEmitter, messages: WAMessage[], id?: string) => ev.emit("messaging-history.set", { messages, chats: [], contacts: [], peerDataRequestSessionId: id })
const notify = (ev: EventEmitter, messages: WAMessage[]) => ev.emit("messages.upsert", { messages, type: "notify" })
const sdkTextGeneration = { upload: async () => { throw new Error("Synthetic text edits must not upload media") } }
async function profile(t: TestContext, linked = false) {
  const root = await mkdtemp(join(tmpdir(), "wa-test-"))
  t.after(() => rm(root,{ recursive:true, force:true }))
  const authDir = join(root,"whatsapp-account-default","auth")
  if (linked) {
    await mkdir(authDir,{ recursive:true, mode:0o700 }); const { state, saveCreds } = await useMultiFileAuthState(authDir)
    state.creds.me = me; await saveCreds() // A saved QR identity need not have creds.registered=true.
  }
  return { root, authDir }
}

test("group roster labels require explicit unambiguous PN/LID links and public fields", () => {
  const paired = { id: lid, lid, phoneNumber: pn, notify: "Roster Public" }
  const metadata = { id: room, participants: [paired] } as Parameters<typeof groupPublicNames>[0]
  assert.equal(groupPublicNames(metadata, room, new Map()).get(participantTag(room, lid)), "Roster Public")
  assert.equal(groupPublicNames({ id: room, participants: [{ id: lid, lid, phoneNumber: pn }] } as Parameters<typeof groupPublicNames>[0], room, new Map([[pn, "Synced Public"]])).get(participantTag(room, lid)), "Synced Public")
  const ambiguous = { id: room, participants: [{ id: lid, lid, phoneNumber: pn }, { id: "4444@lid", lid: "4444@lid", phoneNumber: pn }] } as Parameters<typeof groupPublicNames>[0]
  assert.equal(groupPublicNames(ambiguous, room, new Map([[pn, "Synced Public"]])).has(participantTag(room, lid)), false)
  const conflicting = { id: room, participants: [{ id: lid, lid, phoneNumber: "4444@s.whatsapp.net" }] } as Parameters<typeof groupPublicNames>[0]
  assert.equal(groupPublicNames(conflicting, room, new Map([[pn, "Digits do not link"]])).size, 0)
})

test("chat listing waits for native groups but adds no discovery sleep after the response", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me)
  let groupsStarted!: () => void, finishGroups!: (groups: Record<string, { id: string; subject: string }>) => void
  const started = new Promise<void>(resolve => { groupsStarted = resolve })
  const groups = new Promise<Record<string, { id: string; subject: string }>>(resolve => { finishGroups = resolve })
  sock.groupFetchAllParticipating = () => { groupsStarted(); return groups }
  const stop = new AbortController()
  let completed = false
  const listed = Effect.runPromise(makeWhatsAppDriver({ stateDir: root }, { connect() {
    setImmediate(() => ev.emit("connection.update", { connection: "open" }))
    return sock
  } }).discoverChats, { signal: stop.signal }).then(result => { completed = true; return result })
  await started
  assert.equal(completed, false, "the native group response is required")
  const timeout = setTimeout(() => stop.abort(), 500)
  try {
    finishGroups({ [room]: { id: room, subject: "Native group" } })
    const result = await listed
    assert.equal(stop.signal.aborted, false, "return after the response, not after a one-second sleep")
    assert.deepEqual(result.chats, [{ kind: "group", id: room, name: "Native group" }])
    assert.equal(ev.listenerCount("connection.update"), 0)
  } finally { clearTimeout(timeout); stop.abort(); await listed.catch(() => {}) }
})

test("ordinary selection lists groups only without attaching DM metadata or history discovery listeners", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me)
  sock.groupFetchAllParticipating = async () => ({ [room]: { id: room, subject: "Native group" } })
  let purpose: string | undefined, historyReads = 0
  sock.fetchMessageHistory = async () => { historyReads++; throw new Error("selection must not fetch history") }
  const driver = makeWhatsAppDriver({ stateDir: root }, { connect(_auth, value) {
    purpose = value
    setImmediate(() => {
      ev.emit("connection.update", { connection: "open" })
      ev.emit("chats.upsert", [{ id: "8888@lid", name: "Private contact" }])
      ev.emit("contacts.upsert", [{ id: "7777@s.whatsapp.net", name: "Contact only" }])
      ev.emit("messaging-history.set", { chats: [{ id: "6666@lid" }], contacts: [], messages: [] })
    })
    return sock
  } })
  const inventory = await Effect.runPromise(driver.discoverChats)
  assert.equal(purpose, "passive")
  assert.deepEqual(inventory.chats, [{ kind: "group", id: room, name: "Native group" }])
  assert.equal(ev.listenerCount("chats.upsert"), 0)
  assert.equal(ev.listenerCount("contacts.upsert"), 0)
  assert.equal(ev.listenerCount("messaging-history.set"), 0)
  assert.equal(historyReads, 0)
})

test("live edit originals keep fixed expiry and only new insertions evict at the bounded cache cap", () => {
  let now = 100
  const edits = new WhatsAppLiveEdits(() => now)
  const source: ChatMessage = { ...cmdForHistory(), id: "fixed-expiry", sequence: 7, text: "original", speakerKey: participantTag(room, "2222@lid") }
  const nativeKey: WAMessageKey = { remoteJid: room, id: source.id, fromMe: false, participant: "2222@lid" }
  assert.equal(edits.remember(source, "2222@lid", nativeKey), true)
  now += 30 * 60_000 - 1
  assert.equal(edits.remember(source, "2222@lid", nativeKey), true, "duplicate original leaves metadata unchanged")
  now += 2
  let bodyReads = 0
  const pm = proto.Message.ProtocolMessage.decode(proto.Message.ProtocolMessage.encode({
    key: { remoteJid: room, id: source.id, fromMe: false }, timestampMs: now, type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
  }).finish())
  Object.defineProperty(pm, "editedMessage", { get() { bodyReads++; throw new Error("expired source body read") } })
  const rawEdit: WAMessage = { key: { remoteJid: room, participant: "2222@lid", id: "expired-edit", fromMe: false }, messageTimestamp: 300, message: { protocolMessage: pm } }
  assert.equal(edits.edit(rawEdit, me, {} as HistoryStore), undefined)
  assert.equal(bodyReads, 0, "duplicates do not extend the fixed source expiry")
  for (let i = 0; i < 4_095; i++) {
    const message = { ...source, id: `cache-${i}` }
    edits.remember(message, "2222@lid", { ...nativeKey, id: message.id })
  }
  assert.equal(edits.hasOriginal(room, "fixed-expiry"), true)
  assert.equal(edits.remember(source, "2222@lid", nativeKey), true)
  const newest = { ...source, id: "cache-overflow" }
  edits.remember(newest, "2222@lid", { ...nativeKey, id: newest.id })
  assert.equal(edits.hasOriginal(room, "fixed-expiry"), false, "only a genuinely new insertion crosses the bounded capacity")
  edits.clear()
  assert.equal(edits.hasOriginal(room, newest.id), false, "connection teardown releases cached source metadata")
  assert.equal(edits.isCurrent(source), false, "connection teardown revokes retained issued proofs too")
})

test("unsupported SQLite archive rejection preserves bytes, mode, journal and directory entries", async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-obsolete-schema-")); t.after(() => rm(root, { recursive: true, force: true }))
  const account = "9000@lid", filename = join(root, `history-${createHash("sha256").update(account).digest("hex")}.sqlite`)
  const legacy = new DatabaseSync(filename)
  legacy.exec("CREATE TABLE messages(chat TEXT NOT NULL,id TEXT NOT NULL,ts INTEGER NOT NULL,speaker TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(chat,id)); INSERT INTO messages VALUES('123456@g.us','old',10,'Participant [ab12cd34]','Aynen');")
  legacy.close()
  await chmod(filename, 0o640)
  const readArchive = () => {
    const db = new DatabaseSync(`${pathToFileURL(filename).href}?immutable=1`, { readOnly: true })
    try { return { journal: db.prepare("PRAGMA journal_mode").get()?.journal_mode, rows: db.prepare("SELECT * FROM messages").all() } }
    finally { db.close() }
  }
  const beforeBytes = await readFile(filename), beforeMode = (await stat(filename)).mode & 0o777, beforeEntries = (await readdir(root)).sort()
  const beforeJournalAndRows = readArchive()
  assert.throws(() => new HistoryStore(root, account), /unsupported schema/)
  assert.deepEqual(await readFile(filename), beforeBytes)
  assert.equal((await stat(filename)).mode & 0o777, beforeMode)
  assert.deepEqual(readArchive(), beforeJournalAndRows, "journal mode and persisted row data remain unchanged")
  assert.deepEqual(await readFile(filename), beforeBytes)
  assert.equal((await stat(filename)).mode & 0o777, beforeMode)
  assert.deepEqual((await readdir(root)).sort(), beforeEntries, "immutable rejection does not create WAL, SHM, or journal files")
})

const cmdForHistory = (): ChatMessage => ({ chatId: room, threadId: room, id: "request", timestamp: 100, speaker: "Alice", text: "/ask", fromSelf: false, isDirect: false, mentionsSelf: false, historical: false })

test("current native-LID archive schema reopens and rejects phone-keyed direct construction", async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-current-schema-")); t.after(() => rm(root, { recursive: true, force: true }))
  const message: ChatMessage = { ...cmdForHistory(), id: "durable", timestamp: 10, text: "archive ownership survives restart", speakerKey: "stable-author", speakerName: "Renamed label" }
  const first = new HistoryStore(root, me.lid)
  first.remember(message)
  first.close()
  const filename = join(root, `history-${createHash("sha256").update("9999@lid").digest("hex")}.sqlite`)
  const inheritedCurrent = new DatabaseSync(filename)
  inheritedCurrent.close()
  const second = new HistoryStore(root, me.lid)
  try {
    assert.deepEqual(second.select({ ...cmdForHistory(), timestamp: 20 }, { limit: 10 }).map(row => [row.id, row.text, row.speakerName, row.speakerKey]),
      [["durable", "archive ownership survives restart", "Renamed label", "stable-author"]])
    assert.throws(() => new HistoryStore(root, "1111@s.whatsapp.net"), /canonical native account LID/)
  } finally { second.close() }
})

test("WhatsApp memory identities bind an active receipt to account and full participant identities", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true)
  let corruptReceipt: (() => void) | undefined
  const trace: Array<{ stage: string; outcome: string; sourceId?: string }> = []
  const driver = selectedGroups({ stateDir: root, routingTrace: event => trace.push(event) }, {
    connect(auth) {
      const { sock, ev } = fakeSocket(auth.creds.me)
      setImmediate(() => {
        ev.emit("connection.update", { connection: "open" })
        const first = { ...raw("peer-one", 10, "hello"), key: { ...raw("peer-one", 10, "hello").key, participant: "90001:4@lid", participantAlt: pn }, pushName: "Same name" }
        const second = { ...raw("peer-two", 11, "hello"), key: { ...raw("peer-two", 11, "hello").key, participant: "90002@lid", participantAlt: "3333@s.whatsapp.net" }, pushName: "Same name" }
        const unknown = { ...raw("peer-unknown", 12, "hello"), key: { remoteJid: room, id: "peer-unknown", fromMe: false } }
        const alias = { ...raw("peer-alias", 13, "hello"), key: { remoteJid: room, id: "peer-alias", fromMe: false,
          participant: "90001:4@lid", participantAlt: "2223@s.whatsapp.net" } }
        corruptReceipt = () => { first.key.participantAlt = "90003@lid" }
        notify(ev, [first, second, unknown, alias])
        close(ev, DisconnectReason.connectionReplaced)
      })
      return sock
    }
  })
  const identities: ReturnType<NonNullable<typeof driver.memoryIdentity>>[] = []
  const emitted: ChatMessage[] = []
  await assert.rejects(Effect.runPromise(driver.run(message => {
    emitted.push(message)
    const identity = driver.memoryIdentity?.(message)
    if (identity) identities.push(identity)
    if (message.id === "peer-one") {
      corruptReceipt?.()
      assert.equal(driver.memoryIdentity?.(message), undefined, "receipt rechecks all current claims rather than trusting normalization")
    }
  })), /replaced/)
  const [first, second] = identities
  assert.ok(first && second, `expected verified speaker events; got ${JSON.stringify(emitted)}`)
  assert.ok(trace.some(event => event.stage === "native-connection" && event.outcome === "connected"))
  assert.ok(trace.some(event => event.stage === "native-ingress" && event.sourceId === "peer-one"))
  assert.ok(trace.some(event => event.stage === "normalized" && event.sourceId === "peer-one"))
  assert.equal(first.namespace, second.namespace)
  assert.notEqual(first.author, second.author)
  assert.deepEqual(identities[2], first, "matching native LID keeps ownership stable despite changed phone metadata")
  assert.equal(driver.memoryIdentity?.(emitted[2]!), undefined, "a missing native participant has no trusted author")
  assert.equal(driver.memoryIdentity?.(emitted[0]!), undefined, "a reused native object must not retarget note ownership")
  assert.match(first.namespace, /^whatsapp:[0-9a-f]{64}$/u)
  assert.match(first.author, /^[0-9a-f]{64}$/u)
  assert.equal(driver.memoryIdentity?.({ ...emitted[0]! }), undefined)

  const other = await profile(t)
  let otherIdentity: ReturnType<NonNullable<typeof driver.memoryIdentity>> | undefined
  const otherDriver = selectedGroups({ stateDir: other.root, owner: "3333@lid" }, {
    async auth(directory) {
      const state = await useMultiFileAuthState(directory)
      state.state.creds.me = { id: "3333@s.whatsapp.net", lid: "3333@lid" }
      return state
    },
    connect(auth) {
      const { sock, ev } = fakeSocket(auth.creds.me)
      setImmediate(() => {
        ev.emit("connection.update", { connection: "open" })
        notify(ev, [{ ...raw("other-account", 20, "hello"), key: { ...raw("other-account", 20, "hello").key, participant: "33331@lid" } }])
        close(ev, DisconnectReason.connectionReplaced)
      })
      return sock
    }
  })
  await assert.rejects(Effect.runPromise(otherDriver.run(message => { otherIdentity = otherDriver.memoryIdentity?.(message) })), /replaced/)
  assert.ok(otherIdentity)
  assert.notEqual(otherIdentity.namespace, first.namespace, "account changes produce a separate namespace")
})

test("WhatsApp note deletion requires a complete fresh native group roster", { timeout: 15000 }, async t => {
  const accountLid = "9999@lid", requester = "90001@lid", target = "5555@lid"
  const author = (lid: string) => createHash("sha256").update(["author", accountLid, lid].join("\0")).digest("hex")
  const cases: Array<{ name: string; roster?: unknown[]; attrs?: Record<string, string>; reject?: boolean; expected: boolean }> = [
    { name: "complete absent", roster: [{ jid: requester }, { jid: accountLid }], expected: true },
    { name: "bare group ID", attrs: { id: room.slice(0, -5), size: "2" }, roster: [{ jid: requester }, { jid: accountLid }], expected: true },
    { name: "present", roster: [{ jid: requester }, { jid: accountLid }, { jid: target }], expected: false },
    { name: "query error", reject: true, expected: false },
    { name: "query timeout", reject: true, expected: false },
    { name: "wrong group", attrs: { id: "654321@g.us", size: "2" }, roster: [{ jid: requester }, { jid: accountLid }], expected: false },
    { name: "missing size", attrs: { id: room }, roster: [{ jid: requester }, { jid: accountLid }], expected: false },
    { name: "partial roster", attrs: { id: room, size: "3" }, roster: [{ jid: requester }, { jid: accountLid }], expected: false },
    { name: "malformed participant", attrs: { id: room, size: "2" }, roster: [{ jid: requester }, { jid: "invalid" }], expected: false },
    { name: "unknown LID mapping", attrs: { id: room, size: "2" }, roster: [{ jid: requester }, { jid: "12345@s.whatsapp.net" }], expected: false },
    { name: "requester missing", attrs: { id: room, size: "2" }, roster: [{ jid: "1111@lid" }, { jid: accountLid }], expected: false },
    { name: "duplicate LID", attrs: { id: room, size: "2" }, roster: [{ jid: requester }, { jid: requester }], expected: false },
    { name: "duplicate PN", attrs: { id: room, size: "2" }, roster: [
      { jid: requester, phone_number: "2222@s.whatsapp.net" }, { jid: accountLid, phone_number: "2222@s.whatsapp.net" }
    ], expected: false },
    { name: "community roster", attrs: { id: room, size: "2" }, roster: [{ jid: requester }, { jid: accountLid }], expected: false }
  ]
  for (const fixture of cases) {
    const { root } = await profile(t, true)
    let result: Promise<boolean> | undefined, queryArgs: unknown[] = []
    const driver = selectedGroups({ stateDir: root }, { connect(auth) {
      const { sock, ev } = fakeSocket(auth.creds.me)
      sock.query = async (...args) => {
        queryArgs = args
        if (fixture.reject) throw new Error("synthetic query timeout")
        const attrs = fixture.attrs ?? { id: room, size: String(fixture.roster!.length) }
        return { tag: "iq", attrs: { type: "result" }, content: [{ tag: "group", attrs, content: [
          ...(fixture.name === "community roster" ? [{ tag: "parent", attrs: {} }] : []),
          ...fixture.roster!.map(row => ({ tag: "participant", attrs: row as Record<string, string> }))
        ] }] }
      }
      setImmediate(() => {
        ev.emit("connection.update", { connection: "open" })
        notify(ev, [{ ...raw("proof-" + fixture.name, 50, "hello"), key: { ...raw("proof", 50, "hello").key, participant: requester } }])
        setTimeout(() => close(ev, DisconnectReason.connectionReplaced), 20)
      })
      return sock
    } })
    await assert.rejects(Effect.runPromise(driver.run(message => {
      result = Effect.runPromise(driver.confirmNoteAuthorAbsent!(message, author(target)))
    })), /replaced/)
    assert.equal(await result, fixture.expected, fixture.name)
    assert.deepEqual(queryArgs[0], { tag: "iq", attrs: { type: "get", xmlns: "w:g2", to: room }, content: [{ tag: "query", attrs: { request: "interactive" } }] }, fixture.name)
    assert.equal(queryArgs[1], 2000, fixture.name)
  }
})

test("a native edited group message cannot trigger membership lookup", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me)
  const source = raw("note-edit-source", 50, "Original message")
  source.key = { ...source.key, participant: "90001@lid" }
  const generated = await generateWAMessageContent({ text: "Revised message", edit: { remoteJid: room, id: source.key.id!, fromMe: false } }, sdkTextGeneration)
  const protocol = proto.Message.decode(proto.Message.encode(generated).finish()).protocolMessage!
  const edit: WAMessage = { key: { remoteJid: room, participant: "90001@lid", id: "note-native-edit", fromMe: false },
    messageTimestamp: 51, message: { protocolMessage: protocol } }
  let queries = 0, proof: Promise<boolean> | undefined
  sock.query = async () => { queries++; throw new Error("edited request must not query") }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => { ev.emit("connection.update", { connection: "open" }); notify(ev, [source]) })
    return sock
  } })
  const observed: ChatDriver = { ...driver, run: (emit, tracked, addressed) => driver.run(message => {
    emit(message)
    if (message.id === source.key.id) notify(ev, [edit])
    if (message.revision) proof = Effect.runPromise(driver.confirmNoteAuthorAbsent!(message, "a".repeat(64)))
  }, tracked, addressed) }
  setTimeout(() => close(ev, DisconnectReason.connectionReplaced), 30)
  await assert.rejects(Effect.runPromise(observed.run(() => {})), /replaced/)
  assert.equal(await proof, false)
  assert.equal(queries, 0)
})

test("operator membership proof wrapper requires the exact admitted message", async () => {
  const request: ChatMessage = { id: "scoped-request", chatId: room, threadId: room, timestamp: 1, speaker: "Member", speakerKey: "member",
    text: "hello", fromSelf: false, isDirect: false, mentionsSelf: false, historical: false }
  let calls = 0
  let base!: ChatDriver
  base = { run: emit => Effect.sync(() => emit(request)), history: () => Effect.die("unused"), reply: () => Effect.void,
    withSelection: () => base, confirmNoteAuthorAbsent: () => Effect.sync(() => { calls++; return true }) }
  const [listener] = await prepareListeners({ get: () => ({ key: "fake", label: "fake", load: async () => base }) },
    { version: 1, listeners: [{ driver: "fake", chats: [{ kind: "group", id: room }] }] })
  const driver = listener!.driver
  let admitted!: ChatMessage
  await Effect.runPromise(driver.run(message => { admitted = message }))
  assert.equal(await Effect.runPromise(driver.confirmNoteAuthorAbsent!({ ...request }, "a".repeat(64))), false)
  assert.equal(calls, 0)
  assert.equal(await Effect.runPromise(driver.confirmNoteAuthorAbsent!(admitted, "a".repeat(64))), true)
  assert.equal(calls, 1)
  Object.assign(admitted, { text: "mutated" })
  assert.equal(await Effect.runPromise(driver.confirmNoteAuthorAbsent!(admitted, "a".repeat(64))), false)
  assert.equal(calls, 1)
})

test("WhatsApp archive and note ownership survive phone changes while recycled numbers cannot reuse grants", { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-stable-lid-restart-")); t.after(() => rm(root, { recursive: true, force: true }))
  const accountLid = "7000@lid"
  let authorLid = "9001@lid"
  let meNow: Contact = { id: "1111@s.whatsapp.net", lid: accountLid, name: "First label" }
  let connectCalls = 0, eventOrdinal = 0
  const runtime = {
    async auth(directory: string) {
      const state = await useMultiFileAuthState(directory)
      state.state.creds.me = meNow
      return state
    },
    connect(state: Parameters<NonNullable<NonNullable<Parameters<typeof makeWhatsAppDriver>[1]>["connect"]>>[0], purpose?: "live" | "passive") {
      connectCalls++
      const { sock, ev } = fakeSocket(state.creds.me)
      sock.groupFetchAllParticipating = async () => ({ [room]: { id: room, subject: "Stable room" } })
      setImmediate(() => {
        ev.emit("connection.update", { connection: "open" })
        if (purpose !== "live") return
        const ordinal = ++eventOrdinal
        const message = { ...raw(`restart-${ordinal}`, 100 + ordinal, `durable ${ordinal}`), pushName: ordinal === 1 ? "Old author label" : ordinal === 2 ? "New author label" : "Recycled author label",
          key: { ...raw(`restart-${ordinal}`, 100 + ordinal, "").key, participant: authorLid,
            participantAlt: ordinal === 1 ? "3333@s.whatsapp.net" : "1111@s.whatsapp.net" } }
        notify(ev, [message])
        close(ev, DisconnectReason.connectionReplaced)
      })
      return sock
    }
  }
  const driver = makeWhatsAppDriver({ stateDir: root }, runtime)
  const inventory = await Effect.runPromise(driver.discoverChats)
  const selection = { account: inventory.account!, chats: [{ kind: "group" as const, id: room }] }
  const selected = driver.withSelection!(selection)
  const identities: NonNullable<ReturnType<NonNullable<typeof selected.memoryIdentity>>>[] = []
  const runStart = async () => assert.rejects(Effect.runPromise(selected.run(message => {
    const identity = selected.memoryIdentity?.(message)
    if (identity) identities.push(identity)
  })), /replaced/)
  const memory = makeSqliteMemory(join(root, "actual-notes"))
  const scope = (identity: { namespace: string }) => ({ namespace: identity.namespace, chatId: room, threadId: room })
  await runStart()
  assert.equal(identities.length, 1)
  const savedIdentity = identities[0]!
  assert.equal(await Effect.runPromise(memory.add(scope(savedIdentity), savedIdentity.author, "persisted by native author")), "added")
  meNow = { id: "2222@s.whatsapp.net", lid: accountLid, name: "Changed account label" }
  await runStart()
  assert.equal(identities.length, 2)
  assert.deepEqual(identities[1], savedIdentity, "same native account/author LIDs preserve note ownership across phone and label changes")
  assert.deepEqual(await Effect.runPromise(memory.list(scope(identities[1]!))), [{ text: "persisted by native author" }], "actual SQLite notes reopen under the same LIDs")
  authorLid = "9002@lid"
  await runStart()
  assert.equal(identities.length, 3)
  assert.notEqual(identities[2]!.author, savedIdentity.author)
  assert.equal(await Effect.runPromise(memory.forget(scope(identities[2]!), identities[2]!.author, "persisted by native author")), false,
    "a recycled phone with a new native author cannot remove the prior author's note")
  assert.deepEqual(await Effect.runPromise(memory.list(scope(savedIdentity))), [{ text: "persisted by native author" }])
  const history = new HistoryStore(join(root, "whatsapp-account-default"), accountLid)
  try {
    assert.deepEqual(history.select({ ...cmdForHistory(), timestamp: 200_000 }, { limit: 10 }).map(message => [message.id, message.text, message.speakerName]), [
      ["restart-1", "durable 1", "Old author label"], ["restart-2", "durable 2", "New author label"], ["restart-3", "durable 3", "Recycled author label"]
    ])
  } finally { history.close() }
  meNow = { id: "2222@s.whatsapp.net", lid: "7001@lid", name: "Recycled phone" }
  let emitted = 0
  const recycled = driver.withSelection!(selection)
  const before = connectCalls
  await assert.rejects(Effect.runPromise(recycled.run(() => { emitted++ })), /does not match the selected conversations/)
  assert.equal(connectCalls, before, "a recycled phone is rejected before connecting or opening the selected archive")
  assert.equal(emitted, 0)
  const newAccount = new HistoryStore(join(root, "whatsapp-account-default"), "7001@lid")
  try { assert.deepEqual(newAccount.select({ ...cmdForHistory(), timestamp: 200_000 }, { limit: 10 }), []) }
  finally { newAccount.close() }
  const fresh = await Effect.runPromise(driver.discoverChats)
  const recycledAccount = driver.withSelection({account:fresh.account, chats:selection.chats})
  const freshIdentity: ReturnType<NonNullable<typeof recycledAccount.memoryIdentity>>[] = []
  await assert.rejects(Effect.runPromise(recycledAccount.run(message => {
    const identity = recycledAccount.memoryIdentity?.(message)
    if (identity) freshIdentity.push(identity)
  })), /replaced/)
  assert.equal(freshIdentity.length, 1)
  assert.notEqual(freshIdentity[0]!.namespace, savedIdentity.namespace)
  assert.deepEqual(await Effect.runPromise(memory.list(scope(freshIdentity[0]!))), [], "a fresh account on the recycled phone has no prior notes")
})

test("the native parser preserves owner and replay provenance without routing by text", () => {
  const command: WAMessage = { ...raw("operator", 10, "/help"), key: { remoteJid: room, id: "operator", fromMe: true } }
  const parsed = parseLive(command)!
  assert.equal(parsed.fromSelf, true)
  assert.equal(parsed.selfOrigin, undefined) // Normalization alone cannot distinguish the owner from a bot echo.
  assert.equal(parsed.text, "/help")
  assert.equal(parseHistorical({ ...command, key: { ...command.key, id: "old" } })?.historical, true)
  const nonCommand: WAMessage = { ...command, message: { conversation: "ordinary self text" } }
  assert.equal(parseLive(nonCommand)?.fromSelf, true)
  const ownerPing: WAMessage = { ...command, key: { ...command.key, id: "owner-ping" }, message: { conversation: "@Gokai 2+2?" } }
  assert.equal(parseLive(ownerPing)?.text, "@Gokai 2+2?")
  assert.equal(parseHistorical(ownerPing)?.historical, true)
  assert.equal(parseLive({ ...command, key: { ...command.key, remoteJid: pn } }), undefined, "outgoing DM is never a peer request")
})

test("an absent native WhatsApp group direction is not evidence of an incoming original", () => {
  const original = raw("direction", 10, "sample")
  delete original.key.fromMe
  const { key, ...rest } = proto.WebMessageInfo.decode(proto.WebMessageInfo.encode(original).finish())
  assert.equal(key?.fromMe, null, "installed Baileys distinguishes omitted from false")
  assert.equal(parseLive({ ...rest, key: key! }), undefined)
  assert.equal(parseHistorical({ ...rest, key: key! }), undefined)
  assert.equal(parseLive(raw("valid", 10, "sample"))?.fromSelf, false)
})

test("reply normalization keeps only native same-room stanza IDs and never quoted payloads", () => {
  const reply = (contextInfo: Record<string, unknown>) => {
    const encoded = proto.WebMessageInfo.encode({ ...raw("reply", 20, "Aynen"),
      message: { extendedTextMessage: { text: "Aynen", contextInfo: { ...contextInfo, quotedMessage: { conversation: "do not copy this" } } } }
    }).finish()
    const decoded = proto.WebMessageInfo.decode(encoded)
    assert.ok(decoded.key, "fixture decodes a WhatsApp key")
    return parseLive({ ...decoded, key: decoded.key })!
  }
  assert.equal(reply({ stanzaId: "parent" }).replyToId, "parent")
  assert.equal(reply({ stanzaId: "parent", remoteJid: room }).replyToId, "parent")
  for (const context of [{ stanzaId: "parent", remoteJid: pn }, { stanzaId: "" }, { stanzaId: "reply" }]) assert.equal(reply(context).replyToId, undefined)
  assert.equal(reply({ stanzaId: "parent" }).text, "Aynen")
})

test("synthetic WhatsApp native mention traverses parser and core driver into request-local assessment input", async () => {
  const targetJid = "7777@lid", targetKey = participantTag(room, targetJid)
  const labels = { speakerName: (_chat: string, key: string) => key === targetKey ? "Rana" : undefined,
    mentionedName: (_chat: string, jid: string) => jid === targetJid ? "Rana" : undefined }
  const parser = makeWhatsAppParser(me, false, undefined, labels)
  const target = { ...raw("target", 100, "We should delay launch until the retry tests pass."), pushName: undefined,
    key: { ...raw("target", 100, "").key, participant: targetJid } }
  const request = { ...raw("request", 200, ""), message: { extendedTextMessage: { text: "@7777 what do you think?",
    contextInfo: { mentionedJid: [targetJid] } } } }
  const driver = makeChatDriver<WAMessage>({ allowedChats: [room], subscribe: emit => Effect.sync(() => { emit(target); emit(request) }),
    normalize: parser, history: { kind: "observed" }, delivery: { kind: "text", send: () => Effect.void } })
  const received: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => received.push(message)))
  const current = received[1]!
  assert.deepEqual(current.mentionedSpeakerKeys, [targetKey])
  const page = await Effect.runPromise(driver.history(current, { limit: 10 }))
  const prepared = prepareQuestion(current.text, current, page.messages.map(row => ({ time: new Date(row.timestamp).toISOString(), speaker: row.speaker, text: row.text })), page.messages)
  assert.deepEqual(prepared.input.recentSpeaker, { name: "Rana", speaker: "Rana", senderHash: page.messages[0]?.senderHash, available: true })
  assert.equal(prepared.input.messages[0]?.isRecentSpeakerOriginal, true)
  assert.doesNotMatch(JSON.stringify(prepared.input), /7777@lid/)
  assert.equal(page.messages[0]?.mentionedSpeakerKeys, undefined, "archive rows do not retain request-local mention keys")
})

test("the parser strips only authenticated PN/LID mentions and handles caption text at either token position", () => {
  const candidate = (text: string, mentionedJid: string[]) => parseLive({ ...mention(),
    message: { documentWithCaptionMessage: { message: { documentMessage: { caption:text, contextInfo:{ mentionedJid } } } } }
  })!
  for (const [text, ids] of [["@1111 recap our last three messages",["1111@s.whatsapp.net"]], ["recap our last three messages @9999",[lid]], ["@1111 recap our last three messages",[lid]]] as const) {
    const m = candidate(text,[...ids]); assert.ok(m.mentionsSelf); assert.equal(m.textWithoutSelfMention,"recap our last three messages")
  }
  assert.equal(candidate("@1111 recap our last three messages",["1111@lid"]).mentionsSelf,false)
  assert.equal(candidate("@9999 /help",[]).mentionsSelf,false)
  assert.equal(candidate("@9999 Neden?\n  Ne zaman?", [lid]).textWithoutSelfMention, "Neden?\n  Ne zaman?")
  assert.equal(candidate("@99990 recap our last three messages",[lid]).textWithoutSelfMention,"@99990 recap our last three messages")
  assert.equal(candidate("@9999 recap our last three messages",[]).mentionsSelf,false)
  const labels = { speakerName: () => undefined, mentionedName: (_chat: string, jid: string) => jid === "2222@lid" ? "Rana" : jid === "7777@lid" ? "Gokai" : undefined }
  const withLabels = makeWhatsAppParser(me, false, undefined, labels)
  const nativeMention = (text: string, mentionedJid: string[]) => withLabels({ ...raw("native-mention", 10, ""),
    message: { extendedTextMessage: { text, contextInfo: { mentionedJid } } } })!
  assert.equal(nativeMention("Hi @2222 and @3333, number 42", ["2222@lid", "3333@lid"]).text, "Hi ＠Rana and 👤, number 42")
  const thirdParty = nativeMention("@7777 hello", ["7777@lid"])
  assert.deepEqual(thirdParty.mentionedSpeakerKeys, [participantTag(room, "7777@lid")], "only an exact native token carries an ephemeral stable target key")
  assert.deepEqual(nativeMention("@7777 and @7777", ["7777@lid"]).mentionedSpeakerKeys, [participantTag(room, "7777@lid")])
  assert.equal(nativeMention("@7777 and @2222", ["7777@lid", "2222@lid"]).mentionedSpeakerKeys, undefined, "multiple targets do not guess which one the assessment concerns")
  assert.equal(thirdParty.text, "＠Gokai hello")
  assert.equal(addressedText("Gokai", thirdParty.text), undefined)
  assert.equal(nativeMention("literal @2222", ["3333@lid"]).text, "literal @2222")
  for (const chat of ["status@broadcast","abc@newsletter","123@broadcast"]) assert.equal(parseLive(raw("x",10,"x",chat)),undefined)
  assert.equal(parseLive(raw("x",10,"x",pn)), undefined, "a PN-only direct envelope has no stable peer identity")
  const lidMessage = raw("lid-direct", 10, "x", "9876@lid")
  assert.equal(parseLive({ ...lidMessage, key: { ...lidMessage.key, participant: undefined } }), undefined, "direct parsers require an admitted canonical peer")
  assert.equal(parseLive({ ...lidMessage, key: { ...lidMessage.key, remoteJid: lid, participant: undefined } }), undefined, "own linked LID")
  assert.equal(parseLive({ ...mention(), message:{ viewOnceMessage:{ message:{ imageMessage:{caption:"private"} } } } }),undefined)
})

test("setup: display QR, persist creds, recreate socket after pre-open 515, exit on successful link", async t => {
  const { root, authDir } = await profile(t)
  const displays: string[] = []; let connections = 0, ended = 0
  const driver = makeWhatsAppDriver({ stateDir:root }, {
    display: (kind) => displays.push(kind),
    connect(auth) {
      const attempt = ++connections, { sock,ev } = fakeSocket(auth.creds.me)
      sock.end = async () => { ended++ }
      setImmediate(() => {
        if (attempt === 1) {
          ev.emit("connection.update",{ qr:"fake-qr" }); auth.creds.me=me; ev.emit("creds.update",{me}); close(ev,DisconnectReason.restartRequired)
        } else ev.emit("connection.update",{ connection:"open" })
      }); return sock
    }
  })
  await Effect.runPromise(driver.setup)
  assert.deepEqual(displays,["qr"]); assert.equal(connections,2); assert.equal(ended,2)
  const { state } = await useMultiFileAuthState(authDir); assert.equal(state.creds.me?.id,me.id); assert.equal(state.creds.registered,false)
  assert.deepEqual(await readdir(join(root,"whatsapp-account-default")),["auth"])
})

test("setup never saves an unconfirmed or changed account, even after an early creds.update", async t => {
  for (const mode of ["missing-live","missing-creds","conflict","replaced"] as const) {
    const {root,authDir} = await profile(t,mode === "replaced")
    const file = join(authDir,"creds.json")
    const before = mode === "replaced" ? await readFile(file) : undefined
    const next = {...me,lid:"81234@lid"}
    let saves = 0
    const driver = makeWhatsAppDriver({stateDir:root},{
      async auth(dir) {
        const {state,saveCreds} = await useMultiFileAuthState(dir)
        return {state,saveCreds:async()=>{ saves++; await saveCreds() }}
      },
      connect(auth) {
        const {sock,ev} = fakeSocket(mode === "missing-live" ? undefined : mode === "conflict" ? me : next)
        setImmediate(()=>{
          auth.creds.me = mode === "missing-creds" ? {id:me.id} : next
          ev.emit("creds.update",{me:auth.creds.me})
          setImmediate(()=>ev.emit("connection.update",{connection:"open"}))
        })
        return sock
      }
    })
    await assert.rejects(Effect.runPromise(driver.setup),/did not confirm the linked account LID/,mode)
    assert.equal(saves,0,mode)
    if (before) assert.deepEqual(await readFile(file),before)
    else await assert.rejects(readFile(file),{code:"ENOENT"})
  }
})

test("phone-code setup is optional; missing unattended auth fails without opening any socket", async t => {
  const { root } = await profile(t); let connects = 0
  const opts = { stateDir:root }
  await assert.rejects(Effect.runPromise(selectedGroups(opts,{connect(){ connects++; throw Error() }}).run(()=>{})),/setup/)
  assert.equal(connects,0)
  const seen: string[]=[]
  const driver = makeWhatsAppDriver({ ...opts, pairingPhone:"1234567890" }, {
    connect(auth) {
      const { sock, ev }=fakeSocket(me)
      sock.requestPairingCode = async phone => { assert.equal(phone,"1234567890"); auth.creds.me=me; setImmediate(()=>ev.emit("connection.update",{connection:"open"})); return "private-code" }
      setImmediate(()=>{ev.emit("connection.update",{qr:"unused"});ev.emit("connection.update",{qr:"rotated"})}); return sock
    }, display(kind,value){ seen.push(kind+":"+value) }
  })
  await Effect.runPromise(driver.setup); assert.deepEqual(seen,["code:private-code"])
})

test("active and passive listeners require explicit group IDs before opening a profile", async t => {
  const { root } = await profile(t)
  for (const opts of [{}, { allowedChats: [pn] }, { allowedChats: [room, lid] }, { allowedChats: [room], allowAllChats: true }]) {
    const driver = makeWhatsAppDriver({ stateDir: root, ...opts }, { connect() { throw Error("unexpected connection") } })
    for (const effect of [driver.run(() => {}), driver.listenOnly!(() => {})]) {
      await assert.rejects(Effect.runPromise(effect), /--list-chats/)
    }
  }
  assert.deepEqual(await readdir(root), [])
})

test("only allowlisted groups enter the live feed or archive, including synced history", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me)
  const stop = new AbortController(), seen: ChatMessage[] = []
  const foreign = "765432@g.us"
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => {
      ev.emit("connection.update", { connection: "open" })
      for (const chat of [room, pn, lid, foreign]) {
        sync(ev, [raw("old", 100, "older fixture", chat)])
        notify(ev, [raw("ask", 200, "/ask 50 neden ayse gruptan ayrildi", chat)])
      }
      stop.abort()
    })
    return sock
  } })
  await assert.rejects(Effect.runPromise(driver.run(m => seen.push(m)), { signal: stop.signal }))
  assert.deepEqual(seen.map(m => [m.chatId, m.id, m.mentionsSelf]), [[room, "ask", false]])
  const db = new HistoryStore(join(root, "whatsapp-account-default"), me.lid)
  try {
    const count = (chat: string) => db.count({ ...seen[0]!, id: "after", timestamp: 300_000, chatId: chat }, { limit: 50 })
    assert.deepEqual([room, pn, lid, foreign].map(count), [1, 0, 0, 0]) // peer ask is a replay receipt, not a second original
    assert.equal(db.reserveId(room, "ask", 200_000), undefined)
  } finally { db.close() }
})

test("native identity claims agree before body access and device-qualified direct JIDs normalize safely", () => {
  const a = "8123@lid"
  const native = { ...raw("claims", 10, "private body"), participant: "8123:7@lid",
    key: { ...raw("claims", 10, "").key, participant: "8123:2@lid", participantAlt: "8123:9@lid" } }
  assert.equal(parseLive(native)?.speakerKey, participantTag(room, a), "device-qualified aliases resolve to one native author")
  const conflict = { ...native, participant: "9123@lid" }
  let bodyRead = false
  Object.defineProperty(conflict, "message", { get() { bodyRead = true; return { conversation: "private body" } } })
  assert.equal(parseLive(conflict), undefined)
  assert.equal(bodyRead, false, "conflicting claims are rejected before message-body access")
  for (const malformed of ["0@lid", "12:device@lid", "12:3:4@lid", "12:3@lid:other"]) {
    assert.equal(parseLive({ ...raw("bad-claim", 10, "secret"), key: { ...raw("bad-claim", 10, "").key, participant: malformed } }), undefined, malformed)
  }
  const direct = { ...raw("device-direct", 10, "hello", "2222:4@s.whatsapp.net"), key: {
    ...raw("device-direct", 10, "", "2222:4@s.whatsapp.net").key, remoteJid: "2222:4@s.whatsapp.net", remoteJidAlt: "8888:6@lid",
    participant: "8888:2@lid", participantAlt: "8888:9@lid"
  } }
  assert.equal(makeWhatsAppParser(me, false, "8888@lid")(direct)?.chatId, "8888@lid")
  assert.equal(makeWhatsAppParser(me, false, "8888@lid")({ ...direct, participant: "9999@lid" }), undefined)
  const pnOnly = parseLive({ ...raw("pn-group", 10, "hello"), key: { ...raw("pn-group", 10, "").key, participant: pn } })
  assert.equal(pnOnly?.speakerKey, null, "phone-only group evidence remains unlinked")
})

test("the native parser binds a direct PN envelope only to its matching authenticated LID", () => {
  const peerLid = "8888@lid"
  const direct = (id: string, fromMe = false, participant?: string, alternate: string | null = peerLid): WAMessage => ({
    key: { remoteJid: pn, ...(alternate ? { remoteJidAlt: alternate } : {}), id, fromMe, ...(participant ? { participant } : {}) }, pushName: "Direct peer", messageTimestamp: 300,
    message: { conversation: "hello" }
  })
  const parseDirect = makeWhatsAppParser(me, false, peerLid)
  assert.equal(parseDirect(direct("direct"))?.chatId, peerLid)
  assert.equal(parseDirect(direct("conflict", false, "3333@s.whatsapp.net")), undefined)
  assert.equal(parseDirect(direct("from-me", true)), undefined)
  assert.equal(parseDirect(direct("missing-alt", false, undefined, null)), undefined)
  assert.equal(parseDirect(direct("foreign-alt", false, undefined, "7777@lid")), undefined)
  assert.equal(parseDirect(direct("normal"))?.speakerKey, participantTag(peerLid, peerLid))
  assert.equal(parseDirect({ ...direct("broadcast"), key: { ...direct("broadcast").key, remoteJid: "status@broadcast" } }), undefined)
})

test("WhatsApp phone resolution serializes a fresh LID protocol query and returns only the verified LID", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me)
  const phone = "15551234567", pnJid = `${phone}@s.whatsapp.net`
  let querySeen = false
  sock.onWhatsApp = async value => [{ jid: `${value}@s.whatsapp.net`, exists: true }]
  sock.executeUSyncQuery = async query => {
    querySeen = query.protocols.some(protocol => protocol.name === "lid") && query.users.length === 1 && query.users[0]?.id === pnJid
    return { list: [{ id: pnJid, lid: "8888@lid" }], sideList: [] }
  }
  const driver = makeWhatsAppDriver({ stateDir: root }, { connect() {
    setImmediate(() => ev.emit("connection.update", { connection: "open" }))
    return sock
  } })
  const inventory = await Effect.runPromise(driver.discoverChats!)
  const choice = await inventory.manualDirect!.resolve!("+" + phone)
  assert.equal(querySeen, true, "lookup must send a phone ID through the SDK LID protocol")
  assert.deepEqual(choice, { kind: "direct", id: "8888@lid", name: "Verified WhatsApp peer" })
})

test("manual phone formatting rejects malformed layouts before opening a lookup socket", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me)
  const phone = "15551234567", pnJid = `${phone}@s.whatsapp.net`
  let connections = 0, registrations = 0
  sock.onWhatsApp = async value => { registrations++; assert.equal(value, phone); return [{ jid: pnJid, exists: true }] }
  sock.executeUSyncQuery = async () => ({ list: [{ id: pnJid, lid: "8888@lid" }], sideList: [] })
  const driver = makeWhatsAppDriver({ stateDir: root }, { connect(_auth, purpose) {
    connections++; assert.equal(purpose, "passive")
    setImmediate(() => ev.emit("connection.update", { connection: "open" }))
    return sock
  } })
  const inventory = await Effect.runPromise(driver.discoverChats)
  for (const invalid of ["+1)555(1234567", "+1 ((555)) 1234567", "+1 ()5551234567", "+1 (55 5)1234567",
    "+1-555--1234567", "+1.555.123.4567", "+15551234567-", "+1\t5551234567", "+1\n5551234567",
    "+1 555 123 4567 ext 1", "+15551234567,+15551234567"]) {
    await assert.rejects(inventory.manualDirect!.resolve!(invalid), /international phone number/u, invalid)
  }
  assert.equal(connections, 1, "bad formatting never opens another native connection")
  assert.equal(registrations, 0, "bad formatting never queries WhatsApp")
  for (const valid of ["+1 (555) 123-4567", "1(555)1234567", "+1-555-123-4567", "+1 555 123 4567"]) {
    assert.equal((await inventory.manualDirect!.resolve!(valid)).id, "8888@lid")
  }
  assert.equal(registrations, 4)
})

test("WhatsApp lookup close aborts an in-flight native query and removes session listeners", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me)
  const phone = "15551234567"
  sock.onWhatsApp = async value => [{ jid: `${value}@s.whatsapp.net`, exists: true }]
  let queryStarted!: () => void, ended = 0
  const started = new Promise<void>(resolve => { queryStarted = resolve })
  sock.executeUSyncQuery = async () => { queryStarted(); return new Promise(() => {}) }
  sock.end = async () => { ended++ }
  const driver = makeWhatsAppDriver({ stateDir: root }, { connect() {
    setImmediate(() => ev.emit("connection.update", { connection: "open" }))
    return sock
  } })
  const inventory = await Effect.runPromise(driver.discoverChats!)
  const lookup = inventory.manualDirect!.resolve!(phone)
  await started
  close(ev, 408)
  await assert.rejects(lookup, /disconnected/u)
  assert.equal(ended, 2)
  assert.equal(ev.listenerCount("connection.update"), 0)
})

test("WhatsApp direct selection is exact and account-bound before native history or delivery", async t => {
  const { root } = await profile(t, true)
  const { sock, ev } = fakeSocket(me)
  const received: ChatMessage[] = [], sends: Parameters<Socket["sendMessage"]>[] = [], typingTargets: string[] = []
  sock.sendMessage = async (...args) => { sends.push(args) }
  sock.sendPresenceUpdate = async (state, jid) => { assert.equal(state, "composing"); typingTargets.push(jid ?? "") }
  sock.groupFetchAllParticipating = async () => ({ [room]: { id: room, subject: "Fixture group" } })
  let discoveryHistoryReads = 0
  sock.fetchMessageHistory = async () => { discoveryHistoryReads++; throw new Error("selection must not fetch message bodies") }
  const discovery = makeWhatsAppDriver({ stateDir: root }, { connect(_auth, purpose) {
    assert.equal(purpose, "passive")
    setImmediate(() => {
      ev.emit("connection.update", { connection: "open" })
      ev.emit("chats.upsert", [{ id: "7777@lid", name: "Private chat metadata" }])
      ev.emit("contacts.upsert", [{ id: "8888@lid", name: "Private contact" }])
      ev.emit("messaging-history.set", { chats: [{ id: "9999@lid" }], contacts: [], messages: [] })
    })
    return sock
  } })
  const inventory = await Effect.runPromise(discovery.discoverChats!)
  assert.equal(ev.listenerCount("contacts.upsert"), 0, "selection never subscribes to contacts")
  assert.equal(ev.listenerCount("chats.upsert"), 0)
  assert.equal(ev.listenerCount("messaging-history.set"), 0)
  assert.match(inventory.account!, /^whatsapp:/u)
  assert.deepEqual(inventory.chats, [{ id: room, name: "Fixture group", kind: "group" }])
  assert.equal(inventory.manualDirect?.accepts("7777@lid"), true)
  assert.equal(inventory.manualDirect?.accepts("1111@s.whatsapp.net"), false)
  assert.equal(discoveryHistoryReads, 0)
  assert.throws(() => discovery.withSelection!({ account: inventory.account!, chats: [{ kind: "group", id: room, authors: ["1"] }] }), /without author grants/)
  const empty = discovery.withSelection!({ account: inventory.account!, chats: [] })
  await assert.rejects(Effect.runPromise(empty.run(() => {})), /--list-chats/)
  assert.throws(() => discovery.withSelection!({ account: inventory.account!, chats: [{ kind: "group", id: pn }, { kind: "direct", id: pn }] }), /invalid conversation kind/)
  const mismatched = discovery.withSelection!({ account: "whatsapp:" + "0".repeat(64), chats: [{ kind: "direct", id: "8888@lid" }] })
  await assert.rejects(Effect.runPromise(mismatched.run(() => {})), /does not match the selected conversations/)
  const direct = (id: string, sec: number, text: string, peer = pn, fromMe = false): WAMessage => ({
    key: { remoteJid: peer, remoteJidAlt: peer === pn ? "8888@lid" : undefined, id, fromMe }, pushName: "Direct peer", messageTimestamp: sec, message: { conversation: text }
  })
  const old = direct("old-direct", 299, "private context")
  const command = direct("direct-command", 300, "@Gokai hello")
  const stale = direct("pre-open-direct", 298, "@Gokai stale event")
  const unselected = { ...direct("unselected", 301, "@Gokai do not retain", "3333@s.whatsapp.net"), key: { ...direct("unselected", 301, "@Gokai do not retain", "3333@s.whatsapp.net").key, remoteJidAlt: "3333@lid" } }
  const ownOutgoing = direct("own-outgoing", 301, "@Gokai do not retain", pn, true)
  const liveDriver = makeWhatsAppDriver({ stateDir: root }, { historyWaitMs: 1, connect() {
    setImmediate(() => { notify(ev, [stale]); ev.emit("connection.update", { connection: "open" }); notify(ev, [old, stale, unselected, ownOutgoing, command]) })
    return sock
  } })
  // Bind this listener to the account that supplied the inventory.
  const selected = liveDriver.withSelection!({ account: inventory.account!, chats: [{ kind: "direct", id: "8888@lid" }] })
  let finish!: () => void, handlingError: unknown
  const handled = new Promise<void>(resolve => { finish = resolve })
  const fiber = Effect.runFork(selected.run(message => {
    received.push(message)
    if (message.id !== command.key.id) return
    void Effect.runPromise(selected.typing!(message)).then(() => Effect.runPromise(selected.history(message, { limit: 1 }))).then(page => {
      assert.deepEqual(page.messages.map(row => row.id), ["old-direct"])
      return Effect.runPromise(selected.reply(message, "native direct reply"))
    }).catch(error => { handlingError = error }).finally(finish)
  }))
  await handled
  assert.equal(handlingError, undefined)
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.deepEqual(received.map(message => message.id), ["old-direct", "direct-command"], "PN-primary + native LID pre-open replay is suppressed")
  assert.equal(sends.length, 1)
  assert.equal(sends[0]![0], "8888@lid")
  assert.equal(sends[0]![2].quoted.key.id, "direct-command")
  assert.deepEqual(typingTargets, ["8888@lid"])
})

test("a changed live WhatsApp account is rejected before selected traffic is retained", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true)
  const discovery = makeWhatsAppDriver({ stateDir: root }, { connect() {
    const { sock, ev } = fakeSocket(me)
    setImmediate(() => ev.emit("connection.update", { connection: "open" }))
    return sock
  } })
  const { account } = await Effect.runPromise(discovery.discoverChats)
  for (const openedAs of [undefined, { id: "3333@s.whatsapp.net" }]) {
    const { sock, ev } = fakeSocket() // Cached credentials exist, but this socket has no identity yet.
    let bodyReads = 0, emitted = 0, plans = 0, sends = 0
    const early = (id: string, chat: string): WAMessage => ({ ...raw(id, 300, "", chat),
      get message() { bodyReads++; return { conversation: "@Gokai synthetic request" } } })
    sock.sendMessage = async () => { sends++ }
    const driver = makeWhatsAppDriver({ stateDir: root }, { connect() {
      setImmediate(() => {
        notify(ev, [early("pre-notify", pn)]); sync(ev, [early("pre-sync", room)])
        sock.user = openedAs; ev.emit("connection.update", { connection: "open" }); notify(ev, [early("after", pn)])
      })
      return sock
    } }).withSelection({ account, chats: [{ kind: "direct", id: "8888@lid" }, { kind: "group", id: room }] })
    const bot = runBot({ ...driver, run: (emit, ...rest) => driver.run(m => { emitted++; emit(m) }, ...rest) },
      { planIntent: () => { plans++; return Effect.die("unexpected intent") }, summarize: () => Effect.die("unexpected summary") },
      { botName: "Gokai", allowedDirectChats: ["8888@lid"] })
    await assert.rejects(Effect.runPromise(bot), /account identity changed/)
    assert.deepEqual({ bodyReads, emitted, plans, sends }, { bodyReads: 0, emitted: 0, plans: 0, sends: 0 })
    assert.deepEqual(await readdir(join(root, "whatsapp-account-default")), ["auth"], "not even an empty history database or receipt")
  }
})

test("WhatsApp re-verifies every socket before resuming the account archive", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true)
  let connections = 0, sends = 0
  const seen: ChatMessage[] = []
  const driver = selectedGroups({ stateDir: root }, { retryMs: 1, connect() {
    const { sock, ev } = fakeSocket(), first = ++connections === 1
    sock.sendMessage = async () => { sends++ }
    setImmediate(() => {
      const replay = raw("pre-open", 80, "@Gokai old request")
      notify(ev, [replay])
      if (!first) sync(ev, [raw("wrong-sync", 90, "wrong account fixture")])
      sock.user = first ? me : { id: "3333@s.whatsapp.net" }
      ev.emit("connection.update", { connection: "open" })
      if (first) {
        sync(ev, [raw("verified-sync", 100, "verified fixture")]); notify(ev, [replay, raw("verified-live", 110, "@Gokai help")])
        close(ev, DisconnectReason.connectionLost)
      }
    })
    return sock
  } })
  await assert.rejects(Effect.runPromise(driver.run(m => seen.push(m), undefined, text => text.startsWith("@Gokai"))), /account identity changed/)
  assert.equal(connections, 2); assert.deepEqual(seen.map(m => m.id), ["verified-live"])
  await assert.rejects(Effect.runPromise(driver.history(seen[0]!, { limit: 1 })), /history unavailable/)
  await assert.rejects(Effect.runPromise(driver.reply(seen[0]!, "not sent")), /reply unavailable/)
  assert.equal(sends, 0)
  const dir = join(root, "whatsapp-account-default"), files = (await readdir(dir)).filter(f => f.endsWith(".sqlite"))
  assert.equal(files.length, 1)
  const db = new DatabaseSync(join(dir, files[0]!), { readOnly: true })
  try { assert.deepEqual(db.prepare("SELECT id,body FROM messages ORDER BY ts").all().map(row => [row.id, row.body]),
    [["verified-sync", "verified fixture"], ["verified-live", ""]]) } finally { db.close() }
})

test("operator can discover group IDs after linking without opening a history database", async t => {
  const { root } = await profile(t, true)
  const { sock, ev } = fakeSocket(me)
  sock.groupFetchAllParticipating = async () => ({ [room]: { id: room, subject: "Fixture group" } })
  const driver = makeWhatsAppDriver({ stateDir: root }, { connect() {
    setImmediate(() => ev.emit("connection.update", { connection: "open" })); return sock
  } })
  assert.deepEqual(await Effect.runPromise(driver.listChats), [{ id: room, name: "Fixture group" }])
  assert.deepEqual(await readdir(join(root, "whatsapp-account-default")), ["auth"])
})

test("listen-only connects without ingesting, archiving, backfilling, or sending even an addressed command", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me)
  const stop = new AbortController()
  let reads = 0, sends = 0, ready = 0
  sock.sendMessage = async () => { sends++ }
  sock.fetchMessageHistory = async () => { reads++; return "unexpected" }
  const driver = selectedGroups({ stateDir: root, groups: [room, "second@g.us"] }, { connect(_auth, purpose) {
    assert.equal(purpose, "passive")
    setImmediate(() => ev.emit("connection.update", { connection: "open" }))
    return sock
  } })
  await assert.rejects(Effect.runPromise(driver.listenOnly!(() => {
    ready++
    notify(ev, [mention(), mention("help", 301, "/help"), raw("b", 20, "another room", "second@g.us")])
    sync(ev, [raw("a", 19, "history")])
    setImmediate(() => stop.abort())
  }), { signal: stop.signal }))
  assert.deepEqual({ ready, reads, sends }, { ready: 1, reads: 0, sends: 0 })
  assert.deepEqual(await readdir(join(root, "whatsapp-account-default")), ["auth"])
})

test("unattended saved QR auth retries transient pre-open close; replaced/revoked sessions stop", async t => {
  const { root }=await profile(t,true)
  for (const [terminal, expected] of [[DisconnectReason.connectionReplaced,/replaced/],[DisconnectReason.loggedOut,/revoked/],[DisconnectReason.badSession,/invalid/],[DisconnectReason.forbidden,/refused/]] as const) {
    let connections=0
    const driver=selectedGroups({stateDir:root}, {
      retryMs:1, connect(auth) {
        const { sock,ev }=fakeSocket(auth.creds.me), code=++connections===1?DisconnectReason.connectionLost:terminal
        setImmediate(()=>close(ev,code));return sock
      }
    }); await assert.rejects(Effect.runPromise(driver.run(()=>{})),expected);assert.equal(connections,2)
  }
})

test("an empty public mention uses the real adapter sendMessage with native quote and no history/provider calls", { timeout:5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController()
  const { sock, ev } = fakeSocket(me), request = mention("help", 300, "@Gokai")
  const sent: Parameters<Socket["sendMessage"]>[] = []
  let reads = 0, providerCalls = 0
  sock.fetchMessageHistory = async () => { reads++; throw Error("Help must not fetch history") }
  sock.sendMessage = async (...args) => { sent.push(args); setImmediate(() => stop.abort()) }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => { ev.emit("connection.update", { connection:"open" }); notify(ev, [request]) })
    return sock
  } })
  const bot = runBot(driver, { planIntent: () => Effect.die("help is local"), summarize: () => Effect.sync(() => { providerCalls++; return { participants:[], events:[], discussions:[] } }) }, {botName:"Gokai"})
  await assert.rejects(Effect.runPromise(bot, { signal: AbortSignal.any([stop.signal, t.signal]) }))
  assert.equal(reads, 0); assert.equal(providerCalls, 0); assert.equal(sent.length, 1)
  const [chat, content, options] = sent[0]!
  assert.equal(chat, room); assert.equal(options.quoted, request); assert.equal(content.linkPreview, null)
  assert.match(content.text, /@Gokai catch me up on the last week/)
  const envelope = generateWAMessageFromContent(chat, { extendedTextMessage: { text: content.text } }, { userJid: me.id, ...options })
  const ctx = envelope.message?.extendedTextMessage?.contextInfo
  assert.equal(ctx?.stanzaId, "help"); assert.equal(ctx?.participant, pn)
  assert.equal(ctx?.quotedMessage?.extendedTextMessage?.text, "@9999 @Gokai")
  assert.equal(ev.listenerCount("messages.upsert"), 0)
})

test("a bare configured-name alone uses local help without history or provider calls", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController()
  const { sock, ev } = fakeSocket(me), request = raw("bare-help", 300, "gOkAi")
  const sent: Parameters<Socket["sendMessage"]>[] = []
  let reads = 0, providerCalls = 0
  sock.fetchMessageHistory = async () => { reads++; throw Error("Help must not fetch history") }
  sock.sendMessage = async (...args) => { sent.push(args); setImmediate(() => stop.abort()) }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => { ev.emit("connection.update", { connection:"open" }); notify(ev, [request]) })
    return sock
  } })
  const bot = runBot(driver, { planIntent: () => Effect.die("help is local"), summarize: () => Effect.sync(() => {
    providerCalls++; return { participants:[], events:[], discussions:[] }
  }) }, {botName:"Gokai"})
  await assert.rejects(Effect.runPromise(bot, { signal: AbortSignal.any([stop.signal, t.signal]) }))
  assert.equal(reads, 0); assert.equal(providerCalls, 0); assert.equal(sent.length, 1)
  const [chat, content, options] = sent[0]!
  assert.equal(chat, room); assert.equal(options.quoted, request)
  const envelope = generateWAMessageFromContent(chat, { extendedTextMessage: { text: content.text } }, { userJid: me.id, ...options })
  const ctx = envelope.message?.extendedTextMessage?.contextInfo
  assert.equal(ctx?.stanzaId, "bare-help"); assert.equal(ctx?.participant, pn)
  assert.equal(ev.listenerCount("messages.upsert"), 0)
})

for (const own of [false, true]) for (const wrapped of [false, true]) test(`a serialized live ${wrapped ? "wrapped " : "flat "}WhatsApp edit of a known ${own ? "owner" : "peer"} original triggers the actual quoted host reply`, { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController()
  const { sock, ev } = fakeSocket(me), original = raw("edit-original", 300, "We discussed this ordinary speech")
  original.key = own ? { remoteJid: room, id: "edit-original", fromMe: true } : { ...original.key, participantAlt: "2222@lid" }
  const ready = raw("edit-ready", 301, "Listener readiness marker")
  const sent: Parameters<Socket["sendMessage"]>[] = []
  let plans = 0, answers = 0
  sock.fetchMessageHistory = async () => { throw Error("No history expected") }
  sock.sendMessage = async (...args) => { sent.push(args); setImmediate(() => stop.abort()) }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => { ev.emit("connection.update", { connection: "open" }); notify(ev, [original, ready]) })
    return sock
  } })
  const observed: ChatDriver = { ...driver, run: (emit, tracked, addressed) => driver.run(message => {
    emit(message)
    if (message.id === ready.key.id) { notify(ev, [foreign]); notify(ev, [edit]) }
  }, tracked, addressed) }
  const bot = runBot(observed, {
    planIntent: utterance => Effect.sync(() => { plans++; assert.equal(utterance, "selam"); return {kind:"chat",window:null,text:null} }),
    answerGeneral: () => Effect.sync(() => { answers++; return {status:"answered" as const, answer:"Selam!" } }),
    summarize: () => Effect.die("No summary expected")
  }, {botName:"Gokai"})
  const generated = await generateWAMessageContent({ text: "Gokai selam", edit: { remoteJid: room, id: original.key.id, fromMe: own } }, sdkTextGeneration)
  const editProto = proto.Message.decode(proto.Message.encode(generated).finish()).protocolMessage!
  const editedBody = editProto.editedMessage
  let validBodyReads = 0
  Object.defineProperty(editProto, "editedMessage", { get() { validBodyReads++; return editedBody } })
  const foreignProto = proto.Message.ProtocolMessage.decode(proto.Message.ProtocolMessage.encode({
    key: {remoteJid:room, id:original.key.id, fromMe:false, participant: own ? lid : "2222@lid"}, timestampMs:300001,
    type:proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
  }).finish())
  let foreignBodyReads = 0
  Object.defineProperty(foreignProto, "editedMessage", {get() { foreignBodyReads++; throw Error("foreign edit body read") }})
  const foreign: WAMessage = {key:{remoteJid:room, participant:"3333@lid", id:"foreign-edit", fromMe:false},
    messageTimestamp:300, message:{protocolMessage:foreignProto}}
  const edit: WAMessage = { key: own ? { remoteJid: room, id: "native-edit", fromMe: true } : {remoteJid:room, participant:"2222@lid", id:"native-edit", fromMe:false},
    messageTimestamp: 300, message: wrapped ? {editedMessage: {message: {protocolMessage: editProto}}} : {protocolMessage: editProto} }
  await assert.rejects(Effect.runPromise(bot, {signal:AbortSignal.any([stop.signal, t.signal])}))
  assert.deepEqual({plans, answers, sends:sent.length, foreignBodyReads, validBodyReads}, {plans:1, answers:1, sends:1, foreignBodyReads:0, validBodyReads:1})
  const [chat, content, options] = sent[0]!
  assert.equal(chat, room); assert.equal(content.text, "🤖 Selam!"); assert.equal(options.quoted.key.id, original.key.id)
  const envelope = generateWAMessageFromContent(chat, {extendedTextMessage:{text:content.text}}, {userJid:me.id, ...options})
  const context = envelope.message?.extendedTextMessage?.contextInfo
  assert.equal(context?.stanzaId, original.key.id); assert.equal(context?.participant, own ? "1111@s.whatsapp.net" : pn)
  assert.equal(context?.quotedMessage?.extendedTextMessage?.text, "Gokai selam", "the native quote preview reflects the SDK-generated edited source")
  assert.equal(options.quoted.message?.extendedTextMessage?.text, "Gokai selam")
  const filename = join(root, "whatsapp-account-default", `history-${createHash("sha256").update(lid).digest("hex")}.sqlite`)
  const db = new DatabaseSync(filename)
  try { assert.equal(db.prepare("SELECT body FROM messages WHERE chat=? AND id=?").get(room, original.key.id!)?.body, own ? undefined : "") }
  finally { db.close() }
  assert.equal(ev.listenerCount("messages.upsert"), 0)
})

test("superseded direct receipts cannot promote or dispatch, while an already-dispatched native send settles", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController()
  const { sock, ev } = fakeSocket(me), peer = "8888@lid"
  const account = "whatsapp:" + createHash("sha256").update(`namespace\0${lid}`).digest("hex")
  const direct = (id: string, text: string): WAMessage => ({
    key: { remoteJid: pn, remoteJidAlt: peer, id, fromMe: false }, pushName: "Direct peer", messageTimestamp: 300, message: { conversation: text }
  })
  const originals = [direct("dm-stale", "private original"), direct("dm-inflight", "in-flight original"), direct("dm-promoted", "unchanged original")]
  const driver = makeWhatsAppDriver({ stateDir: root }, { connect() {
    setImmediate(() => { ev.emit("connection.update", { connection: "open" }); notify(ev, originals) })
    return sock
  } }, { account, chats: [{ kind: "direct", id: peer }] })
  const emitted: ChatMessage[] = []
  let first!: () => void
  const admitted = new Promise<void>(resolve => { first = resolve })
  const running = Effect.runPromise(driver.run(message => { emitted.push(message); if (emitted.length === originals.length) first() }, undefined, () => false), { signal: AbortSignal.any([stop.signal, t.signal]) })
  const settled = running.catch(() => {})
  t.after(async () => { stop.abort(); await settled })
  sock.sendMessage = async () => { entered(); await blocked; completedSends++ }
  let entered!: () => void, release!: () => void, completedSends = 0
  const sending = new Promise<void>(resolve => { entered = resolve }), blocked = new Promise<void>(resolve => { release = resolve })
  try {
    await admitted
    const old = emitted.find(message => message.id === "dm-stale")!
    const promoted = emitted.find(message => message.id === "dm-promoted")!
    await Effect.runPromise(driver.recordDirectOriginal!(promoted))
    await Effect.runPromise(driver.recordDirectOriginal!(promoted)) // Confirmation remains idempotent.
    const edit = async (id: string, text: string) => {
      const generated = await generateWAMessageContent({ text, edit: { remoteJid: peer, id, fromMe: false } }, sdkTextGeneration)
      const protocolMessage = proto.Message.decode(proto.Message.encode(generated).finish())
      notify(ev, [{ key: { remoteJid: peer, id: `edit-${id}`, fromMe: false }, messageTimestamp: 300, message: protocolMessage }])
    }
    await edit("dm-stale", "revised private content")
    await assert.rejects(Effect.runPromise(driver.recordDirectOriginal!(old)), /expired/)
    await assert.rejects(Effect.runPromise(driver.reply(old, "must not send")), /unavailable/)
    const filename = join(root, "whatsapp-account-default", `history-${createHash("sha256").update(lid).digest("hex")}.sqlite`)
    const db = new DatabaseSync(filename)
    try {
      const row = db.prepare("SELECT body,speaker_key FROM messages WHERE chat=? AND id=?").get(peer, "dm-stale")
      assert.deepEqual(row && { body: row.body, speaker_key: row.speaker_key }, { body: "", speaker_key: null })
      const stored = db.prepare("SELECT body,speaker_key FROM messages WHERE chat=? AND id=?").get(peer, promoted.id)!
      assert.deepEqual({ body: stored.body, speakerKey: stored.speaker_key }, { body: promoted.text, speakerKey: promoted.speakerKey },
        "provisional confirmation preserves the same author key used by live and archived messages")
    } finally { db.close() }
    assert.equal(completedSends, 0)
    let historyAnchor: WAMessageKey | undefined, historyCalls = 0
    sock.fetchMessageHistory = async (_count, key) => { historyCalls++; historyAnchor = key; sync(ev, [], "history-page"); return "history-page" }
    await Effect.runPromise(driver.history(old, { limit: 2, since: 0 }))
    assert.equal(historyCalls, 1)
    assert.equal(historyAnchor?.id, old.id, "editing a source preserves its original frozen native history anchor")

    const inFlight = emitted.find(message => message.id === "dm-inflight")!
    const send = Effect.runPromise(driver.reply(inFlight, "already dispatched"))
    const sent = send.catch(() => {})
    t.after(async () => { release(); await sent })
    await sending
    await edit("dm-inflight", "edited while send was pending")
    release()
    await send
    assert.equal(completedSends, 1, "an edit after SDK dispatch does not revoke the in-flight acknowledgement")
    const later = { ...direct("dm-later", "later history anchor"), messageTimestamp: 301 }
    notify(ev, [later])
    const anchor = emitted.find(message => message.id === "dm-later")!
    const beforeReplay = await Effect.runPromise(driver.history(anchor, { limit: 2, since: 0 }))
    assert.deepEqual(beforeReplay.messages.map(message => message.id), [promoted.id])
    sync(ev, [originals[0]!])
    const afterReplay = await Effect.runPromise(driver.history(anchor, { limit: 2, since: 0 }))
    assert.deepEqual(afterReplay.messages.map(message => [message.id, message.text, message.speakerKey]), [[promoted.id, promoted.text, promoted.speakerKey]])
    const revised = emitted.find(message => message.id === old.id && message.revision)!
    let mutatedSends = 0
    sock.sendMessage = async (_chat, _content, options) => {
      mutatedSends++
      options.quoted.message!.extendedTextMessage!.text = "changed after request authentication"
    }
    await assert.rejects(Effect.runPromise(driver.reply(revised, "revision reply")), /unavailable/)
    assert.equal(mutatedSends, 1, "a changed native quote fails post-send validation without retrying")
    assert.equal(revised.text, "revised private content", "the issued normalized request stays immutable")
  } finally {
    release(); stop.abort(); await running.catch(() => {})
  }
})

test("owner original replay and equal edit cannot reset live edit version, cutoff, parent, or sequence", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController()
  const { sock, ev } = fakeSocket(me), revisions: ChatMessage[] = []
  const owner: WAMessage = { key: { remoteJid: room, id: "owner-original", fromMe: true }, messageTimestamp: 300,
    message: { extendedTextMessage: { text: "ordinary owner source", contextInfo: { stanzaId: "frozen-parent", remoteJid: room } } } }
  const unrelated = raw("sequence-bump", 301, "another archived message")
  let originalReady!: () => void, preopenBodyReads = 0
  const ready = new Promise<void>(resolve => { originalReady = resolve })
  const preopenProtocol = proto.Message.ProtocolMessage.decode(proto.Message.ProtocolMessage.encode({
    key: { remoteJid: room, id: owner.key.id, fromMe: true }, editedMessage: { conversation: "pre-open payload" },
    timestampMs: Date.now(), type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
  }).finish())
  Object.defineProperty(preopenProtocol, "editedMessage", { get() { preopenBodyReads++; throw new Error("pre-open edit body read") } })
  const preopenEdit: WAMessage = { key: { remoteJid: room, id: "preopen-edit", fromMe: true }, messageTimestamp: 300, message: { protocolMessage: preopenProtocol } }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => { notify(ev, [preopenEdit]); setImmediate(() => { ev.emit("connection.update", { connection: "open" }); notify(ev, [owner, unrelated]) }) })
    return sock
  } })
  const run = Effect.runPromise(driver.run(message => { if (message.id === unrelated.key.id) originalReady(); if (message.revision) revisions.push(message) }), { signal: AbortSignal.any([stop.signal, t.signal]) })
  const settled = run.catch(() => {})
  t.after(async () => { stop.abort(); await settled })
  try {
    await ready
    notify(ev, [preopenEdit])
    assert.equal(preopenBodyReads, 0, "pre-open edit and its replay are rejected before body access")
    const generateEdit = async (text: string) => {
      const content = await generateWAMessageContent({ text, edit: { remoteJid: room, id: owner.key.id, fromMe: true } }, sdkTextGeneration)
      return proto.Message.decode(proto.Message.encode(content).finish()).protocolMessage!
    }
    const firstProtocol = await generateEdit("first owner edit")
    const firstStamp = Number(firstProtocol.timestampMs)
    notify(ev, [{ key: { remoteJid: room, id: "owner-edit-1", fromMe: true }, messageTimestamp: 300, message: { protocolMessage: firstProtocol } }])
    assert.equal(revisions.length, 1)
    const first = revisions[0]!
    assert.equal(first.timestamp, Number(owner.messageTimestamp) * 1000)
    assert.equal(first.replyToId, "frozen-parent")
    const secondRow = raw("sequence-bump-2", 302, "another message after revision")
    notify(ev, [secondRow])
    notify(ev, [owner])
    let duplicateBodyReads = 0
    Object.defineProperty(firstProtocol, "editedMessage", { get() { duplicateBodyReads++; throw new Error("duplicate edit body read") } })
    notify(ev, [{ key: { remoteJid: room, id: "owner-edit-equal", fromMe: true }, messageTimestamp: 300, message: { protocolMessage: firstProtocol } }])
    const foreign = await generateEdit("foreign actor must not read")
    Object.defineProperty(foreign, "editedMessage", { get() { duplicateBodyReads++; throw new Error("foreign body read") } })
    notify(ev, [{ key: { remoteJid: room, participant: "3333@lid", id: "foreign-owner-edit", fromMe: true }, messageTimestamp: 300, message: { protocolMessage: foreign } }])
    const outOfOrder = await generateEdit("old edit must not read")
    outOfOrder.timestampMs = firstStamp - 1
    Object.defineProperty(outOfOrder, "editedMessage", { get() { duplicateBodyReads++; throw new Error("out-of-order body read") } })
    notify(ev, [{ key: { remoteJid: room, id: "owner-edit-old", fromMe: true }, messageTimestamp: 300, message: { protocolMessage: outOfOrder } }])
    const unknown = await generateWAMessageContent({ text: "unknown", edit: { remoteJid: room, id: "unknown-source", fromMe: true } }, sdkTextGeneration)
    const unknownProtocol = proto.Message.decode(proto.Message.encode(unknown).finish()).protocolMessage!
    Object.defineProperty(unknownProtocol, "editedMessage", { get() { duplicateBodyReads++; throw new Error("unknown body read") } })
    notify(ev, [{ key: { remoteJid: room, id: "unknown-edit", fromMe: true }, messageTimestamp: 300, message: { protocolMessage: unknownProtocol } }])
    const canaryEdit = async (target: string, id: string, editedAt: number, chat = room, participant?: string, fromMe = true) => {
      const content = await generateWAMessageContent({ text: "hostile", edit: { remoteJid: room, id: target, fromMe: true } }, sdkTextGeneration)
      const pm = proto.Message.decode(proto.Message.encode(content).finish()).protocolMessage!
      pm.timestampMs = editedAt
      Object.defineProperty(pm, "editedMessage", { get() { duplicateBodyReads++; throw new Error("untrusted body read") } })
      notify(ev, [{ key: { remoteJid: chat, ...(participant ? { participant } : {}), id, fromMe }, messageTimestamp: 300, message: { protocolMessage: pm } }])
    }
    await canaryEdit(owner.key.id!, "malformed-edit", 0)
    await canaryEdit(owner.key.id!, "out-of-UTC-range", 9_000_000_000_000_000)
    await canaryEdit(owner.key.id!, "alias-conflict", Date.now(), room, "3333@lid")
    await canaryEdit(owner.key.id!, "bot-echo", Date.now(), room, lid, false)
    await canaryEdit(owner.key.id!, "unselected-edit", Date.now(), "654321@g.us")
    await canaryEdit(owner.key.id!, "service-edit", Date.now(), "status@broadcast")
    const historicalContent = await generateWAMessageContent({ text: "historical", edit: { remoteJid: room, id: owner.key.id, fromMe: true } }, sdkTextGeneration)
    const historicalProtocol = proto.Message.decode(proto.Message.encode(historicalContent).finish()).protocolMessage!
    Object.defineProperty(historicalProtocol, "editedMessage", { get() { duplicateBodyReads++; throw new Error("historical body read") } })
    sync(ev, [{ key: { remoteJid: room, id: "historical-edit", fromMe: true }, messageTimestamp: 300, message: { protocolMessage: historicalProtocol } }])
    assert.equal(duplicateBodyReads, 0)
    assert.equal(revisions.length, 1)
    const newer = await generateEdit("newer valid owner edit")
    newer.timestampMs = Math.max(Date.now(), firstStamp + 1)
    notify(ev, [{ key: { remoteJid: room, id: "owner-edit-2", fromMe: true }, messageTimestamp: 300, message: { protocolMessage: newer } }])
    assert.equal(revisions.length, 2)
    assert.equal(revisions[1]!.sequence, first.sequence, "duplicate original did not resnapshot the newer archive sequence")
    assert.equal(revisions[1]!.timestamp, first.timestamp)
    assert.equal(revisions[1]!.replyToId, first.replyToId)
  } finally { stop.abort(); await run.catch(() => {}) }
})

test("disconnect/relink revokes old native edit receipts and cannot reactivate a prior source", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController()
  const sockets: ReturnType<typeof fakeSocket>[] = []
  let firstRequest!: (message: ChatMessage) => void, secondReady!: () => void, healthy!: (message: ChatMessage) => void
  const first = new Promise<ChatMessage>(resolve => { firstRequest = resolve })
  const reopened = new Promise<void>(resolve => { secondReady = resolve })
  const healthyEvent = new Promise<ChatMessage>(resolve => { healthy = resolve })
  let sends = 0, bodyReads = 0
  const driver = selectedGroups({ stateDir: root }, { retryMs: 1, connect() {
    const socket = fakeSocket(me); sockets.push(socket)
    if (sockets.length === 1) setImmediate(() => {
      socket.ev.emit("connection.update", { connection: "open" })
      const message = { ...mention("relink-source", 300, "@Gokai summarize"), key: { remoteJid: room, id: "relink-source", fromMe: true } }
      notify(socket.ev, [message])
    })
    else setImmediate(() => { socket.ev.emit("connection.update", { connection: "open" }); secondReady() })
    socket.sock.sendMessage = async () => { sends++ }
    return socket.sock
  } })
  const running = Effect.runPromise(driver.run(message => {
    if (message.id === "relink-source") firstRequest(message)
    if (message.id === "after-relink") healthy(message)
  }, undefined, text => text.includes("@Gokai")), { signal: AbortSignal.any([stop.signal, t.signal]) })
  const settled = running.catch(() => {})
  t.after(async () => { stop.abort(); await settled })
  try {
    const old = await first
    close(sockets[0]!.ev, DisconnectReason.connectionClosed)
    await reopened
    await assert.rejects(Effect.runPromise(driver.reply(old, "stale after relink")), /unavailable/)
    const protocolMessage = proto.Message.ProtocolMessage.decode(proto.Message.ProtocolMessage.encode({
      key: { remoteJid: room, id: old.id, fromMe: true }, editedMessage: { conversation: "old source replay" },
      timestampMs: Date.now(), type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
    }).finish())
    Object.defineProperty(protocolMessage, "editedMessage", { get() { bodyReads++; throw new Error("post-relink stale body read") } })
    notify(sockets[1]!.ev, [{ key: { remoteJid: room, id: "old-edit-after-relink", fromMe: true }, messageTimestamp: 300, message: { protocolMessage } }])
    notify(sockets[1]!.ev, [raw("after-relink", 301, "healthy listener")])
    const message = await healthyEvent
    assert.equal(message.id, "after-relink")
    assert.equal(bodyReads, 0)
    assert.equal(sends, 0)
  } finally { stop.abort(); await running.catch(() => {}) }
})

for (const kind of ["blank", "unsupported", "view-once", "ephemeral", "native-flag"] as const) for (const phase of ["plan", "answer"] as const) {
  test(`a native ${kind} edit cancels active ${phase} without protected content reads or sending`, { timeout: 5000 }, async t => {
    const { root } = await profile(t, true), stop = new AbortController()
    const { sock, ev } = fakeSocket(me), id = `cancel-${kind}-${phase}`
    const request: WAMessage = { ...mention(id, 300, "@Gokai prepare something"), key: { remoteJid: room, id, fromMe: true } }
    let modelStarted!: () => void, interrupted!: () => void, protectedReads = 0, sends = 0, cancellations = 0, revisions = 0
    const started = new Promise<void>(resolve => { modelStarted = resolve }), cancelled = new Promise<void>(resolve => { interrupted = resolve })
    const stalled = () => { modelStarted(); return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { cancellations++; interrupted() }))) }
    sock.sendMessage = async () => { sends++ }
    const driver = selectedGroups({ stateDir: root }, { connect() {
      setImmediate(() => { ev.emit("connection.update", { connection: "open" }); notify(ev, [request]) })
      return sock
    } })
    const observed: ChatDriver = { ...driver, run: (emit, tracked, addressed) => driver.run(message => {
      if (message.revision) revisions++
      emit(message)
    }, tracked, addressed) }
    const bot = runBot(observed, {
      planIntent: () => phase === "plan" ? stalled() : Effect.succeed({ kind: "chat", window: null, text: null }),
      answerGeneral: () => stalled(), summarize: () => Effect.die("cancelled generation must not summarize")
    }, { botName: "Gokai" })
    const running = Effect.runPromise(bot, { signal: AbortSignal.any([stop.signal, t.signal]) })
    const settled = running.catch(() => {})
    t.after(async () => { stop.abort(); await settled })
    await started
    const generated = await generateWAMessageContent({ text: "placeholder", edit: { remoteJid: room, id, fromMe: true } }, sdkTextGeneration)
    generated.protocolMessage!.editedMessage = kind === "blank" ? { conversation: "   " } :
      kind === "unsupported" ? { stickerMessage: {} } : kind === "view-once"
        ? { viewOnceMessageV2: { message: { conversation: "protected" } } }
        : { ephemeralMessage: { message: { conversation: "protected" } } }
    const protocolMessage = proto.Message.decode(proto.Message.encode(generated).finish()).protocolMessage!
    if (kind === "native-flag") Object.defineProperty(protocolMessage, "editedMessage", {
      get() { protectedReads++; throw new Error("native view-once body opened") }
    })
    if (kind === "view-once" || kind === "ephemeral") {
      Object.defineProperty(protocolMessage.editedMessage!, kind === "view-once" ? "viewOnceMessageV2" : "ephemeralMessage", {
        get() { protectedReads++; throw new Error("protected content container read") }
      })
    }
    notify(ev, [{ key: { remoteJid: room, id: `edit-${id}`, fromMe: true, isViewOnce: kind === "native-flag" }, messageTimestamp: 300, message: { protocolMessage } }])
    await cancelled
    assert.deepEqual({ protectedReads, revisions, cancellations, sends }, { protectedReads: 0, revisions: 1, cancellations: 1, sends: 0 })
    const filename = join(root, "whatsapp-account-default", `history-${createHash("sha256").update(lid).digest("hex")}.sqlite`)
    const db = new DatabaseSync(filename)
    try { assert.equal(db.prepare("SELECT body FROM messages WHERE chat=? AND id=?").get(room, id)?.body, "") }
    finally { db.close() }
  })
}

test("a bare configured-name greeting reaches the standalone answer and actual quoted WhatsApp reply", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController()
  const { sock, ev } = fakeSocket(me), request = raw("bare-chat", 300, "gOkAi selam")
  const sent: Parameters<Socket["sendMessage"]>[] = []
  let reads = 0, plans = 0, answers = 0
  sock.fetchMessageHistory = async () => { reads++; throw Error("Standalone chat must not fetch history") }
  sock.sendMessage = async (...args) => { sent.push(args); setImmediate(() => stop.abort()) }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => { ev.emit("connection.update", { connection:"open" }); notify(ev, [request]) })
    return sock
  } })
  const bot = runBot(driver, {
    planIntent: utterance => Effect.sync(() => { plans++; assert.equal(utterance, "selam"); return {kind:"chat",window:null,text:null} }),
    answerGeneral: utterance => Effect.sync(() => { answers++; assert.equal(utterance, "gOkAi selam"); return {status:"answered" as const,answer:"Selam!" } }),
    summarize: () => Effect.die("Standalone chat must not summarize")
  }, {botName:"Gokai"})
  await assert.rejects(Effect.runPromise(bot, { signal: AbortSignal.any([stop.signal, t.signal]) }))
  assert.deepEqual({reads, plans, answers, sent:sent.length}, {reads:1, plans:1, answers:1, sent:1})
  const [chat, content, options] = sent[0]!
  assert.equal(chat, room); assert.equal(content.text, "🤖 Selam!"); assert.equal(options.quoted, request)
  const envelope = generateWAMessageFromContent(chat, { extendedTextMessage: { text: content.text } }, { userJid: me.id, ...options })
  const ctx = envelope.message?.extendedTextMessage?.contextInfo
  assert.equal(ctx?.stanzaId, "bare-chat"); assert.equal(ctx?.participant, pn)
  assert.equal(ev.listenerCount("messages.upsert"), 0)
})

test("addressed owner requests work while synchronously echoed mentions are suppressed durably", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController()
  const { sock, ev } = fakeSocket(me)
  const owner = (id: string): WAMessage => ({ ...raw(id, 300, "@Gokai"), key: { remoteJid: room, id, fromMe: true } })
  const sent: Parameters<Socket["sendMessage"]>[] = [], echoes: WAMessage[] = []
  sock.sendMessage = async (...args) => {
    sent.push(args)
    if (sent.length > 2) { stop.abort(); return } // Make a regression fail promptly, not spin.
    const [chat, content, options] = args
    assert.equal(content.text, "🤖 @Gokai")
    // Even an executable, signature-stripped copy under the outgoing ID is still an echo.
    const echo = generateWAMessageFromContent(chat, { extendedTextMessage: { text: "@Gokai" } }, { userJid: me.id, ...options })
    echoes.push(echo)
    notify(ev, [echo, { ...echo, key: { ...echo.key, fromMe: false } }]) // Both arrive before send resolves.
    if (sent.length === 1) setImmediate(() => notify(ev, [owner("H2")]))
    else { setImmediate(() => stop.abort()); throw Error("synthetic acknowledgement lost") }
  }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => { ev.emit("connection.update", { connection: "open" }); notify(ev, [owner("H1"), owner("H1")]) })
    return sock
  } })
  // The production adapter marks even command-shaped output at native delivery.
  const echoing = { ...driver, reply: (request: ChatMessage) => driver.reply(request, "@Gokai") }
  await assert.rejects(Effect.runPromise(runBot(echoing, {planIntent: () => Effect.die("help is local"), summarize: () => Effect.die("unexpected summary") }, {botName:"Gokai"}),
    { signal: AbortSignal.any([stop.signal, t.signal]) }))
  assert.deepEqual(sent.map(([, content, opts]) => [content.text, opts.quoted.key.id]), [["🤖 @Gokai", "H1"], ["🤖 @Gokai", "H2"]])
  assert.deepEqual(echoes.map(m => m.key.id), sent.map(([, , opts]) => opts.messageId))
  assert.ok(sent.every(([, , opts]) => !!opts.messageId))
  assert.notEqual(sent[0]![2].messageId, sent[1]![2].messageId)

  const restart = selectedGroups({ stateDir: root }, { connect() {
    const { sock: reopened, ev: bus } = fakeSocket(me)
    setImmediate(() => {
      notify(bus, [owner("pre-open")]); bus.emit("connection.update", { connection: "open" })
      sync(bus, [owner("sync")]); bus.emit("messages.upsert", { type: "append", messages: [owner("append")] })
      notify(bus, [...echoes, ...echoes.map(m => ({ ...m, key: { ...m.key, fromMe: false } })),
        ...["pre-open", "sync", "append", "H1", "H2", "H3", "H3"].map(owner)])
      close(bus, DisconnectReason.connectionReplaced)
    })
    return reopened
  } })
  const delivered: ChatMessage[] = []
  await assert.rejects(Effect.runPromise(restart.run(m => delivered.push(m), undefined, text => text === "@Gokai")), /replaced/)
  assert.deepEqual(delivered.map(m => [m.id, m.fromSelf, m.selfOrigin]), [["H3", true, "operator"]])
})

test("a live linked owner may use the callsign, while a synchronous callsign echo is suppressed by its reserved ID", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), stop = new AbortController(), { sock, ev } = fakeSocket(me)
  const sent: Parameters<Socket["sendMessage"]>[] = []
  sock.sendMessage = async (...args) => { sent.push(args); notify(ev, [{ ...raw(args[2]!.messageId!, 301, "@Gokai 2+2?"), key: { remoteJid: room, id: args[2]!.messageId, fromMe: true } }]); setImmediate(() => stop.abort()) }
  const owner: WAMessage = { ...raw("owner-name", 300, "@Gokai 2+2?"), key: { remoteJid: room, id: "owner-name", fromMe: true } }
  const driver = selectedGroups({ stateDir: root, botName: "@Gokai" }, { connect() {
    setImmediate(() => {
      ev.emit("connection.update", { connection: "open" })
      const replay = { ...owner, key: { ...owner.key, id: "historical-owner-ping" } }
      ev.emit("messages.upsert", { messages: [replay], type: "append" })
      notify(ev, [replay, owner])
    })
    return sock
  } })
  let answers = 0
  await assert.rejects(Effect.runPromise(runBot(driver, {
    summarize: () => Effect.die("unexpected"),
    planIntent: () => Effect.succeed({kind:"chat",window:null,text:null}),
    answerGeneral: () => Effect.sync(() => { answers++; return { status: "answered" as const, answer: "2+2 is 4." } })
  }, { botName: "Gokai" }), { signal: AbortSignal.any([stop.signal, t.signal]) }))
  assert.equal(answers, 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]![0], room)
  assert.equal(sent[0]![2]!.quoted.key.id, owner.key.id)
  assert.equal(sent[0]![1].text, "🤖 2+2 is 4.")
})

test("history captures labels per row and binds authors only through native LIDs", async t => {
  const directory = await mkdtemp(join(tmpdir(), "chat-history-attribution-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new HistoryStore(directory, me.lid)
  t.after(() => store.close())
  const nativeAuthor = "90001@lid"
  const missing = parseHistorical({ ...raw("old", 10, "I am leaving because of my shift."), key: { ...raw("old", 10, "").key, participant: nativeAuthor }, pushName: undefined })!
  const named = parseHistorical({ ...raw("new", 20, "Ayşe Yılmaz"), key: { ...raw("new", 20, "").key, participant: nativeAuthor }, pushName: "Ayşe Yılmaz" })!
  assert.equal(missing.speaker, "Participant")
  assert.equal(named.speaker, "Ayşe Yılmaz")
  const noIdentityA = parseHistorical({ ...raw("anonymous-a", 30, "A"), key: { remoteJid: room, id: "anonymous-a", fromMe: false, participant: undefined }, pushName: undefined })!
  const noIdentityB = parseHistorical({ ...raw("anonymous-b", 31, "B"), key: { remoteJid: room, id: "anonymous-b", fromMe: false, participant: undefined }, pushName: undefined })!
  assert.equal(noIdentityA.speaker, noIdentityB.speaker, "unlinked group participants are not assigned transferable author identities")
  store.remember(missing); store.remember(named); store.remember(noIdentityA); store.remember(noIdentityB)
  const selected = store.select({ chatId: room, threadId: room, id: "anchor", timestamp: 100_000, speaker: "operator", text: "/ask", fromSelf: false, isDirect: false, mentionsSelf: false, historical: false }, { limit: 4 })
  assert.equal(selected[0]!.speaker, named.speaker, "a verified same-author public label backfills an older archive row")
  assert.equal(selected[1]!.speaker, named.speaker)
  assert.equal(selected[2]!.speaker, selected[3]!.speaker)
  assert.ok(selected[0]!.speakerKey); assert.equal(selected[0]!.speakerKey, selected[1]!.speakerKey)
  const nativeAuthorHash = createHash("sha256").update(participantTag(room,nativeAuthor)).digest("hex").slice(0, 8)
  assert.deepEqual(selected.map(m => m.senderHash), [nativeAuthorHash,nativeAuthorHash,undefined,undefined])
  assert.equal(selected[2]!.speakerKey, null); assert.equal(selected[3]!.speakerKey, null)
  store.remember({ ...named, id: "changed", speaker: "Different name" })
  const later = store.select({ ...missing, timestamp: 100_000, id: "later" }, { limit: 10 })
  assert.equal(later.find(m => m.id === "old")!.speaker, named.speaker)
  assert.equal(later.find(m => m.id === "changed")!.speaker, "Ayşe Yılmaz", "presentation text does not replace stored identity/name fields")
})

test("public attribution never prints archive tags and does not merge colliding or unnamed senders", () => {
  const attribution = new WhatsAppAttribution(), first = cmdForHistory()
  const person = (id: string, key: string, name: string | null, linked = true) => ({ ...first, id, speaker: name ?? "Participant", speakerName: name, speakerKey: linked ? key : null, ...(linked ? { senderHash: key } : {}) })
  const rows = [person("1","aaaaaaaa","Sam"), person("2","bbbbbbbb","Sam"), person("3","cccccccc","Sam (1)"),
    person("4","dddddddd",null), person("5","eeeeeeee",null,false), person("6","ffffffff",null,false), person("7","aaaaaaaa","Sam")]
  const visible = attribution.window(rows)
  assert.deepEqual(visible.map(m => m.speaker), ["Sam", "Sam", "Sam (1)", "👤", "👤", "👤", "Sam"])
  assert.deepEqual(visible.map(m => m.speakerKey), rows.map(m => m.speakerKey)); assert.equal(visible[3]!.speakerName, null)
  assert.equal(visible[0]!.senderHash, "aaaaaaaa"); assert.equal(visible[4]!.senderHash, undefined)
  assert.ok(visible.every(m => !m.speaker.includes("[aaaaaaaa]")))
  const ranked = Effect.runSync(activityReport({ top: 3, topics: false }, [visible[0]!, visible[1]!, visible[1]!, visible[2]!], "en"))
  assert.match(ranked, /1\. Sam: 2 \(50%\)/, "the top sender keeps the human label on cited originals")
  assert.match(ranked, /Sam: 1/); assert.match(ranked, /Sam \(1\): 1/)
  assert.equal(attribution.outgoing(room, "Sam [AAAAAAAA] · dddddddd · commit [defaced0] · 12345678"), "Sam […] · … · commit [defaced0] · 12345678")
  assert.equal(attribution.outgoing(room, "_AAAAAAAA_ [aaaaaaaa]"), "_…_ […]")
  assert.equal(attribution.outgoing("other", "commit aaaaaaaa"), "commit aaaaaaaa")
  assert.equal(attribution.outgoing(room, "Participant [abcd1234]"), "Participant")
  assert.equal(attribution.outgoing(room, "senderFAAAAAAAA!"), "senderF…!")
  const commit = "aaaaaaaa" + "12ff".repeat(8)
  assert.equal(attribution.outgoing(room, `commit [${commit}]`), `commit [${commit}]`)
  assert.equal(attribution.outgoing(room, `Old: Alex [${participantTag(room,room)}]`), `Old: Alex [${participantTag(room,room)}]`, "historical tag-like text is not parsed as an identity")
})

test("the native send hides participant keys in summaries, citations, clarification options and standalone answers", {timeout: 5000}, async t => {
  const { root } = await profile(t, true), stop = new AbortController(), {sock, ev} = fakeSocket(me)
  const jids = ["90001@lid", "90002@lid"], tags = jids.map(j => createHash("sha256").update(participantTag(room,j)).digest("hex").slice(0, 8))
  const a = { ...raw("src-a",100,"The choir chose Friday for rehearsal."), key:{remoteJid:room,id:"src-a",participant:jids[0],participantAlt:pn,fromMe:false}, pushName:"Alex" }
  const b = { ...raw("src-b",101,"The choir booked the hall."), key:{remoteJid:room,id:"src-b",participant:jids[1],participantAlt:"3333@s.whatsapp.net",fromMe:false}, pushName:"Alex" }
  const questions = ["Recap the last two", "Who booked the hall?", "What did Alex say?", "What is the example code?"]
  const cmds = questions.map((s,i)=>raw("cmd-"+i,200+i,"@Gokai "+s))
  const sends: Parameters<Socket["sendMessage"]>[] = []; let summaryCalls=0, questionCalls=0, historyCalls=0
  sock.sendMessage = async (...args) => { sends.push(args); if(sends.length===cmds.length) setImmediate(()=>stop.abort()) }
  const driver = selectedGroups({stateDir:root}, {connect:()=>{setImmediate(()=>{ev.emit("connection.update",{connection:"open"});sync(ev,[a,b]);notify(ev,cmds)});return sock}})
  await assert.rejects(Effect.runPromise(runBot({...driver,history:(...args)=>{ historyCalls++; return driver.history(...args) }},{
    planIntent:q=>Effect.succeed(q===questions[3]?{kind:"chat",window:null,text:null}:{kind:q===questions[0]?"summary":"ask",window:"2",text:null}),
    summarize:s=>Effect.sync(()=>{summaryCalls++;const rows=JSON.parse(s);assert.deepEqual(rows.map((m:ChatMessage)=>m.speaker),["Alex","Alex"]);assert.deepEqual(rows.map((m:ChatMessage)=>m.senderHash),tags);assert.ok(rows.every((m:ChatMessage)=>!m.speakerKey));assert.ok(!s.includes(jids[0]!));assert.ok(!s.includes(jids[1]!));return {participants:[],events:[`Alex (1) and Alex (2) booked the hall for 2028. Private: _${tags[0]!.toUpperCase()}_.`],discussions:[]}}),
    answer:q=>Effect.sync(()=>{questionCalls++;assert.deepEqual(q.messages.map(m=>m.speaker),["Alex","Alex"]);assert.deepEqual(q.messages.map(m=>m.senderHash),tags);assert.ok(q.messages.every(m=>!("speakerKey" in m)));assert.ok(!JSON.stringify(q).includes(room));assert.ok(!JSON.stringify(q).includes(jids[0]!));assert.ok(!JSON.stringify(q).includes(jids[1]!));return {found:true,language:"en",answer:b.message!.conversation!,evidence:[{message:2,quote:b.message!.conversation!}]}}),
    answerGeneral:()=>Effect.succeed({status:"answered",answer:`An old label: Alex [${tags[0]}]. Actual commit: [defaced0].`})
  }, {botName:"Gokai"}),{signal:AbortSignal.any([stop.signal,t.signal])}))
  assert.equal(summaryCalls,1);assert.equal(questionCalls,1);assert.equal(historyCalls,6)
  assert.deepEqual(sends.map(args=>args[2].quoted.key.id),cmds.map(c=>c.key.id));const bodies=sends.map(s=>s[1].text)
  assert.ok(bodies.every(s=>tags.every(tag=>!s.toLowerCase().includes(tag))));assert.match(bodies[0]!,/Alex and Alex booked the hall for 2028/);assert.match(bodies[1]!,/\(Alex\)/);assert.doesNotMatch(bodies[2]!,/Alex \(1\)|Alex \(2\)/);assert.match(bodies[2]!,/quote a message or add a detail/)
  assert.ok(bodies.every(s => s.startsWith("🤖 ")))
  assert.equal(bodies[3], "🤖 An old label: Alex […]. Actual commit: [defaced0].")
})

test("WhatsApp: replying to the delivered date question summarizes the chosen days, not the later scope turn", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me), stop = new AbortController()
  const march = (day: number) => Date.UTC(2025, 2, day) / 1000
  const request = raw("request", march(7), "@Gokai summarize from March 1, 2025")
  const reads: string[] = [], targets: string[] = [], prompts: string[] = [], inputs: string[][] = [], plans: string[] = []
  sock.sendMessage = async (_, body, { quoted, messageId }) => {
    targets.push(quoted.key.id!); prompts.push(body.text)
    if (quoted === request) {
      assert.deepEqual([reads.length, inputs.length], [0, 0])
      const fill = { ...raw("scope", march(8), ""), message: { extendedTextMessage: { text: "2025-03-03", contextInfo: {
        stanzaId: messageId, quotedMessage: { conversation: "Not trusted as the question." }
      } } } }
      setImmediate(() => notify(ev, [raw("ambient", march(8), "80"), fill, fill]))
    } else setImmediate(() => stop.abort())
  }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => {
      ev.emit("connection.update", { connection: "open" })
      sync(ev, [raw("first", march(1), "First day."), raw("last", march(4) - 1, "Last day."), raw("later", march(4), "Outside.")])
      notify(ev, [request])
    })
    return sock
  } })
  await assert.rejects(Effect.runPromise(runBot({ ...driver, history: (original, q) => {
    reads.push(original.id)
    assert.deepEqual(q, { limit: 20_001, since: march(1) * 1000, until: march(4) * 1000 })
    return driver.history(original, q)
  } }, {
    planIntent: q => Effect.sync(() => { plans.push(q); return { kind: "summary" as const, window: "2025-03-01..", text: null } }),
    summarize: input => Effect.sync(() => { inputs.push(JSON.parse(input).map((m: { text: string }) => m.text)); return { events: ["Fixture recap."], discussions: [], participants: [] } })
  }, { botName: "Gokai" }), { signal: AbortSignal.any([stop.signal, t.signal]) }))
  assert.deepEqual(plans, ["summarize from March 1, 2025"]); assert.deepEqual(reads, ["request"])
  assert.deepEqual(targets, ["request", "scope"]); assert.deepEqual(inputs, [["First day.", "Last day."]])
  assert.match(prompts[0]!, /2025-03-01.*UTC/); assert.match(prompts[1]!, /Fixture recap/)
})

test("WhatsApp native summary clarifications resolve count, duration and yearless dates against the original request", { timeout: 12_000 }, async t => {
  const cases = [
    { reply: "son 3 mesaj", window: "3", expected: ["Dec 5 at 11:00", "Dec 5 at 11:30", "Dec 5 at 11:59"] },
    { reply: "bes gun", window: "5 days", expected: ["Nov 30 at noon", "Dec 1 morning", "Dec 3 noon", "Dec 5 at 11:00", "Dec 5 at 11:30", "Dec 5 at 11:59"] },
    { reply: "1 dec to 3 dec", window: "--12-01..--12-03", expected: ["Dec 1 morning", "Dec 3 noon"] }
  ] as const
  for (const [index, scenario] of cases.entries()) {
    const { root } = await profile(t, true), { sock, ev } = fakeSocket(me), stop = new AbortController()
    const seconds = (year: number, month: number, day: number, hour = 0, minute = 0) => Date.UTC(year, month - 1, day, hour, minute) / 1000
    const rootSec = seconds(2026, 12, 5, 12), rootMessage = mention(`request-${index}`, rootSec, "@Gokai bana bir ozet versene")
    const replyId = `scope-${index}`, reads: { anchor: string; query: { limit: number; since?: number; until?: number } }[] = []
    const sent: { target: string; body: string }[] = [], summarizeInputs: string[][] = [], requests: ModelRequest<"planIntent" | "pickMemories">[] = []
    const rows = [
      raw(`old-${index}`, seconds(2026, 11, 30, 11), "Nov 30 before noon"),
      raw(`boundary-${index}`, seconds(2026, 11, 30, 12), "Nov 30 at noon"),
      raw(`dec1-${index}`, seconds(2026, 12, 1, 9), "Dec 1 morning"),
      raw(`dec3-${index}`, seconds(2026, 12, 3, 12), "Dec 3 noon"),
      raw(`dec5a-${index}`, seconds(2026, 12, 5, 11), "Dec 5 at 11:00"),
      raw(`dec5b-${index}`, seconds(2026, 12, 5, 11, 30), "Dec 5 at 11:30"),
      raw(`dec5c-${index}`, seconds(2026, 12, 5, 11, 59), "Dec 5 at 11:59")
    ]
    sock.sendMessage = async (_target, body, { quoted, messageId }) => {
      sent.push({ target: quoted.key.id!, body: body.text! })
      if (sent.length === 1) {
        assert.deepEqual([reads.length, summarizeInputs.length], [0, 0])
        const continuation = { ...raw(replyId, rootSec + 1, ""), message: { extendedTextMessage: { text: scenario.reply,
          contextInfo: { stanzaId: messageId, quotedMessage: { conversation: "untrusted quote" } } } } }
        setImmediate(() => notify(ev, [continuation]))
      } else setImmediate(() => stop.abort())
    }
    const driver = selectedGroups({ stateDir: root, botName: "Gokai" }, { connect() {
      setImmediate(() => {
        ev.emit("connection.update", { connection: "open" })
        sync(ev, rows)
        notify(ev, [rootMessage])
      })
      return sock
    } })
    assert.equal(driver.providesReplyIds, true)
    const provider = makeModelProvider(request => Effect.sync(() => {
      if (request.operation === "summarize") {
        summarizeInputs.push(JSON.parse(request.input).map((message: { text: string }) => message.text))
        return JSON.stringify({ participants: [], events: ["Fixture recap."], discussions: [] })
      }
      throw new Error(`Unexpected operation ${request.operation}`)
    }), { generateIntentText: request => Effect.sync(() => {
      requests.push(request)
      return requests.length === 1
        ? JSON.stringify({ kind: "summary", window: null, text: "son 80 mesaj", replyLanguage: "tr" })
        : JSON.stringify({ kind: "summary", window: scenario.window, text: null })
    }) })
    await assert.rejects(Effect.runPromise(runBot({ ...driver, history: (request, query) => {
      reads.push({ anchor: request.id, query: { limit: query.limit, ...(query.since === undefined ? {} : { since: query.since }), ...(query.until === undefined ? {} : { until: query.until }) } })
      return driver.history(request, query)
    } }, provider, { botName: "Gokai" }), { signal: AbortSignal.any([stop.signal, t.signal]) }))
    assert.equal(requests.length, 2)
    assert.deepEqual(JSON.parse(requests[0]!.input), { utterance: "bana bir ozet versene", clock: intentClockContext(rootSec * 1000) })
    assert.match(requests[0]!.instructions, /For an unscoped summary, set kind to summary and window, text, activity and needle to null/)
    assert.deepEqual(JSON.parse(requests[1]!.input), { utterance: scenario.reply, missingSummaryArgument: "scope", clock: intentClockContext(rootSec * 1000) })
    assert.equal(requests[1]!.operation, "planIntent")
    assert.equal(sent[0]!.body, "🤖 Tabii. Ne kadar geriye gideyim? Mesela “son iki gün” ya da “son 50 mesaj” diyebilirsin.")
    assert.deepEqual(sent.map(send => send.target), [`request-${index}`, replyId])
    assert.deepEqual(reads.map(read => read.anchor), [`request-${index}`])
    assert.deepEqual(summarizeInputs, [scenario.expected])
    assert.match(sent[1]!.body, /^🤖 Fixture recap\.\n/)
    if (index === 0) assert.deepEqual(reads[0]!.query, { limit: 3 })
    if (index === 1) assert.deepEqual(reads[0]!.query, { limit: 20_001, since: seconds(2026, 11, 30, 12) * 1000 })
    if (index === 2) assert.deepEqual(reads[0]!.query, { limit: 20_001, since: seconds(2026, 12, 1) * 1000, until: seconds(2026, 12, 4) * 1000 })
  }
})

test("group username on the native live key fills only the matching anonymous history row", async t => {
  const { root } = await profile(t), store = new HistoryStore(root, me.lid)
  t.after(() => store.close())
  const { fullMessage } = decodeMessageNode({ tag: "message", attrs: {
    from: room, id: "original", t: "10", participant: "90001@lid", participant_username: "rana_OS"
  } }, me.id, me.lid)
  fullMessage.key.participantAlt = pn
  fullMessage.message = { conversation: "Same original body." }
  const parse = (r: WAMessage) => parseHistorical(r)!
  const live = parse(fullMessage), historical = parse(proto.WebMessageInfo.decode(proto.WebMessageInfo.encode(fullMessage).finish()) as WAMessage)
  assert.equal(live.speakerName, "rana_OS"); assert.equal(historical.speakerName, null)
  assert.equal(parse({ ...fullMessage, pushName: "Rana" }).speakerName, "Rana")
  for (const key of [{ ...fullMessage.key, participant: undefined }, { ...fullMessage.key, participantUsername: pn },
    { ...fullMessage.key, participantUsername: "123456" }, { ...fullMessage.key, participantUsername: undefined, remoteJidUsername: "NotTheSender" }]) {
    assert.equal(parse({ ...fullMessage, key, ...(key.participant === undefined ? { participant: undefined } : {}) }).speakerName, null)
  }
  assert.equal(parseHistorical({ ...fullMessage, key: { ...fullMessage.key, fromMe: true } }), undefined, "a peer username cannot authenticate the owner")
  assert.equal(parse({ ...fullMessage, key: { ...fullMessage.key, fromMe: true, participant:me.lid, participantAlt:me.id, participantUsername:"own_name" } }).speakerName, "own_name")
  const anchor = { ...live, id: "end", timestamp: 20000 }, select = () => store.select(anchor, { limit: 3 })
  const seq = store.remember(historical)
  for (const changes of [{ text: "Other" }, { timestamp: live.timestamp + 1 }, { speakerKey: "ffffffff", speaker: "Rana [ffffffff]" }]) {
    assert.equal(store.remember({ ...live, ...changes }), undefined); assert.equal(select()[0]?.speakerName, null)
  }
  assert.equal(store.remember(live), undefined); assert.equal(select()[0]?.speakerName, "rana_OS"); assert.equal(select()[0]?.sequence, seq)
  const exactKey = participantTag(room, "90001@lid")
  assert.equal(store.speakerName(room, exactKey), "rana_OS")
  assert.equal(store.speakerName("foreign@g.us", exactKey), undefined, "labels do not cross rooms")
  assert.equal(store.speakerName(room, participantTag(room, "3333@lid")), undefined, "labels do not cross authors")
  store.remember(parse({ ...fullMessage, pushName: "A different name" })); assert.equal(select()[0]?.speakerName, "rana_OS")
  const reopened = new HistoryStore(root, me.lid)
  assert.equal(reopened.speakerName(room, exactKey), "rana_OS", "verified labels survive archive restart")
  reopened.close()
  store.reserveId(room, "receipt", live.timestamp); store.remember({ ...live, id: "receipt" }); assert.equal(select().length, 1)
})

test("the production WhatsApp archive resolves raw.participant history from a later same-room public label", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me), stop = new AbortController()
  const old = { ...raw("old-unnamed", 100, ""), pushName: undefined, participant: "90001@lid",
    message: { extendedTextMessage: { text: "Earlier @90001 text.", contextInfo: { mentionedJid: ["90001@lid"] } } },
    key: { remoteJid: room, id: "old-unnamed", fromMe: false, participantAlt: pn } }
  const named = { ...raw("new-named", 200, "Later text."), pushName: undefined,
    key: { remoteJid: room, id: "new-named", fromMe: false, participant: "90001@lid", participantAlt: pn, participantUsername: "rana_OS" } }
  const anchor = raw("anchor", 300, "Anchor text.")
  let anchorReady!: (message: ChatMessage) => void, editReady!: (message: ChatMessage) => void
  const received = new Promise<ChatMessage>(resolve => { anchorReady = resolve }), edited = new Promise<ChatMessage>(resolve => { editReady = resolve })
  const driver = selectedGroups({ stateDir: root }, { connect: () => {
    setImmediate(() => { ev.emit("connection.update", { connection: "open" }); notify(ev, [old]); notify(ev, [named, anchor]) })
    return sock
  } })
  const run = Effect.runPromise(driver.run(message => {
    if (message.id === anchor.key.id) anchorReady(message)
    if (message.id === old.key.id && message.revision) editReady(message)
  }, undefined, () => false), { signal: stop.signal })
  t.after(async () => { stop.abort(); await run.catch(() => {}) })
  const request = await received
  const page = await Effect.runPromise(driver.history(request, { limit: 5 }))
  assert.equal(page.messages.find(message => message.id === old.key.id)?.speakerName, "rana_OS")
  assert.equal(page.messages.find(message => message.id === old.key.id)?.speakerKey, makeWhatsAppParser(me, true)(old)?.speakerKey)
  assert.equal(page.messages.find(message => message.id === old.key.id)?.speaker, "rana_OS")

  const laterGokai = { ...raw("gokai-label", 250, "Later name."), pushName: "Gokai",
    key: { remoteJid: room, id: "gokai-label", fromMe: false, participant: "7777@lid", participantAlt: pn } }
  notify(ev, [laterGokai])
  const generated = await generateWAMessageContent({ text: "ordinary @7777", edit: { remoteJid: room, id: old.key.id!, fromMe: false } }, sdkTextGeneration)
  generated.protocolMessage!.editedMessage!.extendedTextMessage!.contextInfo = { mentionedJid: ["7777@lid"] }
  const protocol = proto.Message.decode(proto.Message.encode(generated).finish())
  notify(ev, [{ key: { remoteJid: room, id: "edit-old-unnamed", fromMe: false, participant: "90001@lid", participantAlt: pn },
    messageTimestamp: 300, message: protocol }])
  const revision = await edited
  assert.equal(revision.speakerName, "rana_OS", "the authenticated edit inherits the exact same-room learned source label")
  assert.equal(revision.speakerKey, makeWhatsAppParser(me, true)(old)?.speakerKey)
  assert.equal(revision.text, "ordinary ＠Gokai", "edited content uses its current verified native mention")
  assert.deepEqual(revision.mentionedSpeakerKeys, [participantTag(room, "7777@lid")], "only the current edit's exact native target is retained")
  assert.equal(revision.mentionsSelf, false, "a participant named Gokai cannot manufacture an authenticated self-mention")
  assert.equal(revision.textWithoutSelfMention, undefined)
  stop.abort()
  await assert.rejects(run)
})

test("separate public contact sync resolves exact group authors before/after archive rows and survives restart", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me), stop = new AbortController()
  const author = "90001@lid"
  const old = { ...raw("old-contact", 100, "Earlier text."), pushName: undefined, participant: author,
    key: { remoteJid: room, id: "old-contact", fromMe: false, participantAlt: pn } }
  const lateAuthor = "90002@lid"
  const late = { ...raw("late-contact", 150, "A second earlier text."), pushName: undefined, participant: lateAuthor,
    key: { remoteJid: room, id: "late-contact", fromMe: false, participant: "90002@s.whatsapp.net", participantAlt: "90002@s.whatsapp.net" } }
  const unrelatedAuthor = "90003@lid"
  const unrelated = { ...raw("unrelated-contact", 175, "Unrelated LID text."), pushName: undefined, participant: unrelatedAuthor,
    key: { remoteJid: room, id: "unrelated-contact", fromMe: false, participant: "90003@s.whatsapp.net", participantAlt: "90003@s.whatsapp.net" } }
  const anchor = raw("contact-anchor", 300, "@Gokai summarize the chat")
  let ready!: (message: ChatMessage) => void
  const received = new Promise<ChatMessage>(resolve => { ready = resolve })
  const driver = selectedGroups({ stateDir: root }, { connect: () => {
    setImmediate(() => {
      ev.emit("connection.update", { connection: "open" })
      // PUSH_NAME in history.set may precede the historical row it names.
      ev.emit("messaging-history.set", { chats: [], messages: [], contacts: [{ id: author, notify: "Rana" }] })
      sync(ev, [old, late])
      // Private address-book name and a PN with coincident digits are not public evidence for this LID.
      ev.emit("contacts.update", [{ id: "90001@lid", name: "Private address book label" }])
      ev.emit("contacts.upsert", [{ id: "90001@s.whatsapp.net", notify: "Wrong PN" }, { id: "90003@s.whatsapp.net", notify: "PN only" }])
      sync(ev, [unrelated])
      notify(ev, [anchor])
    })
    return sock
  } })
  const run = Effect.runPromise(driver.run(message => { if (message.id === anchor.key.id) ready(message) }, undefined, () => false), { signal: stop.signal })
  t.after(async () => { stop.abort(); await run.catch(() => {}) })
  const request = await received
  const before = await Effect.runPromise(driver.history(request, { limit: 5 }))
  assert.equal(before.messages.find(message => message.id === old.key.id)?.speakerName, "Rana")
  assert.equal(before.messages.find(message => message.id === late.key.id)?.speakerName, null)
  assert.equal(before.messages.find(message => message.id === unrelated.key.id)?.speakerName, null, "same-number PN metadata never labels a distinct LID author")
  // A later independent contact event must backfill the already archived unnamed original on history access.
  ev.emit("contacts.update", [{ id: lateAuthor, notify: "Rana Updated", name: "Private name" }])
  const after = await Effect.runPromise(driver.history(request, { limit: 5 }))
  assert.equal(after.messages.find(message => message.id === late.key.id)?.speakerName, "Rana Updated")
  assert.equal(after.messages.find(message => message.id === late.key.id)?.speaker, "Rana Updated")
  assert.equal(ev.listenerCount("contacts.update"), 1)
  stop.abort(); await assert.rejects(run)
  assert.equal(ev.listenerCount("contacts.update"), 0)
  assert.equal(ev.listenerCount("contacts.upsert"), 0)
  const reopened = new HistoryStore(join(root, "whatsapp-account-default"), me.lid)
  assert.equal(reopened.speakerName(room, after.messages.find(message => message.id === late.key.id)!.speakerKey!), "Rana Updated")
  reopened.close()
})

test("an addressed history question posts one quoted fallback or grounded answer in its allowed group", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me), stop = new AbortController()
  const question = "neden ayse gruptan ayrildi", command = `@Gokai ${question}`
  const explanation = "Başka bir şehre taşındığım için gruptan ayrılıyorum."
  const first = raw("q1", 200, command), second = raw("q2", 400, `@Gokai Son 100 mesaja bak: ${question}`)
  const activity = Array.from({ length: 49 }, (_, i) => raw(`n${i}`, 20 + i, `Takvim notu ${i}.`))
  const sent: Parameters<Socket["sendMessage"]>[] = [], inputs: string[][] = []
  sock.sendMessage = async (...args) => {
    sent.push(args)
    if (sent.length === 1) setImmediate(() => notify(ev, [second, second]))
    else setImmediate(() => stop.abort())
  }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => {
      ev.emit("connection.update", { connection: "open" })
      sync(ev, [{ ...raw("reason", 10, explanation), pushName: "Ayşe" }, ...activity,
        raw("left", 100, "Ayşe gruptan ayrıldı."), raw("off-topic", 110, explanation, "other@g.us")])
      notify(ev, [raw("dm", 150, command, pn), raw("other", 160, command, "other@g.us"), first, first])
    })
    return sock
  } })
  const bot = runBot(driver, {
    planIntent: q => Effect.succeed({kind:"ask",window:q===question?"50":"100",text:null}),
    summarize: () => Effect.die("Q&A must not call summarize"),
    answer: input => Effect.sync(() => {
      assert.equal(input.question, inputs.length ? "@Gokai Son 100 mesaja bak: "+question : command)
      const texts = input.messages.map(m => m.text), index = texts.indexOf(explanation)
      inputs.push(texts)
      return index < 0 ? { found: false, language: "tr", answer: "", evidence: [] } :
        { found: true, language: "tr", answer: explanation, evidence: [{ message: index + 1, quote: explanation }] }
    })
  }, {botName:"Gokai"})
  await assert.rejects(Effect.runPromise(bot, { signal: AbortSignal.any([stop.signal, t.signal]) }))
  assert.equal(inputs.length, 2); assert.equal(inputs[0]!.length, 50)
  assert.equal(inputs[0]!.at(-1), "Ayşe gruptan ayrıldı."); assert.ok(!inputs[0]!.includes(explanation))
  assert.equal(inputs[1]![0], explanation)
  assert.deepEqual(sent.map(([chat, , opts]) => [chat, opts.quoted.key.id]), [[room, "q1"], [room, "q2"]])
  assert.match(sent[0]![1].text, /100/)
  assert.doesNotMatch(sent[0]![1].text, /UNSUPPORTED GUESS|taşındığı/)
  assert.ok(sent[1]![1].text.includes(explanation))
  for (const [chat, content, options] of sent) {
    const envelope = generateWAMessageFromContent(chat, { extendedTextMessage: { text: content.text } }, { userJid: me.id, ...options })
    assert.equal(envelope.message?.extendedTextMessage?.contextInfo?.stanzaId, options.quoted.key.id)
  }
})

test("native quotes of another member or the account owner's command are inert; a bot error quote is a fresh task", { timeout: 5000 }, async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me), stop = new AbortController()
  const command: WAMessage = { ...raw("operator-ask", 200, "@Gokai What happened?"), key: { remoteJid: room, id: "operator-ask", fromMe: true } }
  const quoted = (id: string, parent: string): WAMessage => ({ ...raw(id, 300, ""), message: { extendedTextMessage: {
    text: "Which one?", contextInfo: { stanzaId: parent, quotedMessage: { conversation: "Which participant do you mean?" } }
  } } })
  const sentTo: (string | null | undefined)[] = [], historyReads: string[] = []
  let answers = 0
  sock.sendMessage = async (_, _content, options) => {
    sentTo.push(options.quoted.key.id)
    if (options.quoted === command) notify(ev, [quoted("q-peer", "peer-source"), quoted("q-owner", "operator-ask"),
      quoted("q-error", options.messageId), raw("end-help", 301, "@Gokai")])
    if (options.quoted.key.id === "end-help") setImmediate(() => stop.abort())
  }
  const driver = selectedGroups({ stateDir: root }, { connect() {
    setImmediate(() => { ev.emit("connection.update", { connection: "open" }); notify(ev, [raw("peer-source", 100, "Which participant do you mean?"), command]) })
    return sock
  } })
  const observed = { ...driver, history: (...args: Parameters<typeof driver.history>) => { historyReads.push(args[0].id); return driver.history(...args) } }
  await assert.rejects(Effect.runPromise(runBot(observed, { planIntent:()=>Effect.succeed({kind:"ask",window:"1",text:null}), summarize: () => Effect.die("unused"), answer: () => { answers++; return Effect.fail(new Error("fixture")) } }, {botName:"Gokai"}),
    { signal: AbortSignal.any([stop.signal, t.signal]) }))
  assert.deepEqual(sentTo, ["operator-ask", "q-error", "end-help"]); assert.deepEqual(historyReads, ["operator-ask", "operator-ask", "q-error", "q-error"]); assert.equal(answers, 2)
})

test("a linked owner can quote a delivered grounded answer and continue the original ask", { timeout:5000 }, async t => {
  const { root } = await profile(t,true), stop = new AbortController(), {sock,ev}=fakeSocket(me)
  const command = raw("root-ask",200,"@Gokai what was agreed?")
  const ownerQuote = (parent: string): WAMessage => ({ ...raw("owner-followup",300,"please clarify"), key:{remoteJid:room,participant:me.id,id:"owner-followup",fromMe:true},
    message:{extendedTextMessage:{text:"please clarify",contextInfo:{stanzaId:parent,participant:pn,quotedMessage:{conversation:"untrusted preview"}}}} })
  const sends: Parameters<Socket["sendMessage"]>[] = [], observedQuestions: string[]=[]
  sock.sendMessage = async (...args) => {
    sends.push(args)
    if(sends.length===1) notify(ev,[{...ownerQuote(args[2].messageId), key:{remoteJid:room,participant:pn,id:"peer-followup",fromMe:false}}])
    else if(sends.length===2) notify(ev,[ownerQuote(args[2].messageId)])
    else setImmediate(()=>stop.abort())
  }
  const driver=selectedGroups({stateDir:root},{connect(){setImmediate(()=>{ev.emit("connection.update",{connection:"open"});sync(ev,[raw("source",100,"We agreed to meet Friday.")]);notify(ev,[command])});return sock}})
  const provider={planIntent:(input:string)=>Effect.succeed(input==="please clarify"
    ? {kind:"chat" as const,window:null,text:null} : {kind:"ask" as const,window:"2",text:null}),summarize:()=>Effect.die("unused"),answer:(input:{question:string})=>Effect.sync(()=>{observedQuestions.push(input.question);return {found:true,language:"en",answer:"We agreed to meet Friday.",evidence:[{message:1,quote:"We agreed to meet Friday."}]}})}
  await assert.rejects(Effect.runPromise(runBot(driver,provider,{botName:"Gokai"}),{signal:AbortSignal.any([stop.signal,t.signal])}))
  assert.equal(sends.length,3)
  assert.equal(sends[0]![2].quoted,command)
  assert.deepEqual(sends.slice(1).map(s=>s[2].quoted.key.id),["peer-followup","owner-followup"])
  assert.match(observedQuestions[1]!, /Follow-up: please clarify/)
  assert.equal(observedQuestions[1], "@Gokai what was agreed?\nFollow-up: please clarify", "the original addressed task remains intact")
  const cache = new HistoryStore(join(root,"whatsapp-account-default"),me.lid)
  try { assert.deepEqual(cache.select({...cmdForHistory(), timestamp:400_000},{limit:10}).map(r=>r.id),["source"]) }
  finally { cache.close() }
})

test("real adapter: sync/notify, correlated older page, duplicate suppression and actual Baileys quote encoding", { timeout:5000 }, async t => {
  const { root }=await profile(t,true), stop=new AbortController()
  const {sock,ev}=fakeSocket(me), request=mention(); const calls: WAMessageKey[]=[]
  const transcripts: string[]=[]; const replies: string[]=[]
  let decodedQuote: ReturnType<typeof generateWAMessageFromContent> | undefined
  sock.fetchMessageHistory=async(count,key,ts)=>{
    calls.push(key);assert.equal(count,1);assert.equal(Number(ts),100_000)
    // Real ordering hazard: the history event can arrive before fetch returns its ID.
    sync(ev,[raw("foreign",50,"SECRET","not-authorized@g.us")],"wrong")
    sync(ev,[raw("old",50,"Toplantı notlarını Ayşe yarın gruba gönderecek.")],"page-1")
    return "page-1"
  }
  sock.sendMessage=async(chat,content,options)=>{
    assert.equal(chat,room);assert.equal(options.quoted,request);assert.equal(content.linkPreview,null)
    decodedQuote=generateWAMessageFromContent(chat,{extendedTextMessage:{text:content.text}},{userJid:me.id,quoted:options.quoted})
    replies.push(content.text);setImmediate(()=>stop.abort())
  }
  const driver=selectedGroups({stateDir:root},{connect(){
    setImmediate(()=>{
      ev.emit("connection.update",{connection:"open"});sync(ev,[raw("a",100,"Toplantıda cuma günü buluşmaya karar verdik.")]);notify(ev,[raw("b",300,"Herkes yeni planın cuma günü hazır olmasını kabul etti.")]);
      notify(ev,[{...raw("echo",250,"bot response"),key:{remoteJid:room,id:"echo",fromMe:true}}]);
      sync(ev,[mention("archive",500)]); notify(ev,[mention("archive",500),request,request,raw("after",300,"after command in same second")]);
    });return sock
  }})
  await assert.rejects(Effect.runPromise(runBot(driver,{planIntent:()=>Effect.succeed({kind:"summary",window:"3",text:null}),summarize:s=>Effect.sync(()=>{transcripts.push(s);return {participants:[],events:["fixture"],discussions:[]}})}, {botName:"Gokai"}),{signal:stop.signal}))
  assert.equal(calls.length,1);assert.equal(transcripts.length,1);assert.equal(replies.length,1)
  assert.deepEqual(JSON.parse(transcripts[0]).map((m:{text:string})=>m.text),["Toplantı notlarını Ayşe yarın gruba gönderecek.","Toplantıda cuma günü buluşmaya karar verdik.","Herkes yeni planın cuma günü hazır olmasını kabul etti."])
  const ctx=decodedQuote?.message?.extendedTextMessage?.contextInfo
  assert.equal(ctx?.stanzaId,"command");assert.equal(ctx?.participant,pn);assert.equal(ctx?.quotedMessage?.extendedTextMessage?.text,request.message?.extendedTextMessage?.text)
  assert.match(replies[0]!, /^🤖 fixture\n/)
  assert.match(replies[0]!, /İncelenen mesaj: 3\/3/)
  assert.doesNotMatch(replies[0]!, /Geçmiş eksik olabilir/)
  assert.doesNotMatch(replies[0]!, /Sohbet özeti|Olaylar|•/)
  assert.doesNotMatch(replies[0]!, /\{\s*"window"/)
  assert.equal(ev.listenerCount("messages.upsert"),0)
  // Replaying the same notify after process restart cannot run the command again.
  let delivered=0
  const restart=selectedGroups({ stateDir:root },{connect(){ const {sock,ev}=fakeSocket(me);setImmediate(()=>{ev.emit("connection.update",{connection:"open"});notify(ev,[request]);close(ev,DisconnectReason.connectionReplaced)});return sock }})
  await assert.rejects(Effect.runPromise(restart.run(()=>delivered++)),/replaced/);assert.equal(delivered,0)
})

test("old cached slash commands do not displace originals before the SQL count limit", async t => {
  const { root } = await profile(t, true), store = new HistoryStore(join(root,"whatsapp-account-default"),me.lid)
  const request = {...cmdForHistory(), timestamp:300}
  try {
    for (const [i,text] of ["original A","original B","@123 /ask 1 why?","/help"].entries()) {
      store.remember({...request,id:String(i),timestamp:100+i,text})
    }
    assert.deepEqual(store.select(request,{limit:2}).map(r=>r.text), ["original A","original B"])
    assert.equal(store.count(request,{limit:4}),2)
  } finally {store.close()}
})

test("durable receipts share row order but never become transcript text or older anchors", async t => {
  const { root } = await profile(t)
  const store = new HistoryStore(root, me.lid)
  t.after(() => store.close())
  const first = parseLive(raw("before", 100, "before receipt"))!
  const last = parseLive(raw("after", 100, "after receipt"))!
  assert.ok(store.reserveId(room, "older-bot-reply", 50_000))
  assert.ok(store.remember(first))
  const receiptSequence = store.reserveId(room, "reserved", 100_000)
  assert.ok(receiptSequence)
  assert.equal(store.reserveId(room, "reserved", 100_000), undefined)
  assert.ok(store.remember(last))
  const request = parseLive(raw("request", 200, "request"))!
  const rows = store.select(request, { limit: 10 })
  assert.deepEqual(rows.map(row => row.text), ["before receipt", "after receipt"])
  assert.deepEqual(rows.map(row => row.sequence), [receiptSequence! - 1, receiptSequence! + 1])
  const atCommand = { ...request, id: "reserved", timestamp: 100_000, sequence: receiptSequence }
  assert.deepEqual(store.select(atCommand, { limit: 10 }).map(m => m.id), ["before"])
  assert.equal(store.count(request, { limit: 10 }), 2)
  assert.equal(store.anchor(request, { remoteJid: room, id: "fallback", fromMe: false }).key.id, "before")
})

test("invalid native history queries are rejected before SQLite or remote reads", async t => {
  const { root } = await profile(t), store = new HistoryStore(root, me.lid)
  t.after(() => store.close())
  const { sock } = fakeSocket(me), envelope = mention(), request = parseLive(envelope)!
  store.remember(parseHistorical(raw("one", 1, "earlier"))!)
  let sqlite = 0, remote = 0
  const originalCount = store.count.bind(store)
  store.count = (...args) => { sqlite++; return originalCount(...args) }
  sock.fetchMessageHistory = async () => { remote++; return "" }
  for (const q of [{ limit: -1 }, { limit: 0 }, { limit: NaN }, { limit: 1.5 }, { limit: 1, since: NaN }])
    await assert.rejects(readHistory(store, sock, request, envelope.key, q, new AbortController().signal, 1))
  assert.deepEqual({ sqlite, remote }, { sqlite: 0, remote: 0 })
})

test("live edit invalidation tombstones the original before SQLite count/LIMIT and blocks replay restoration", async t => {
  const {root} = await profile(t), store = new HistoryStore(root, me.lid)
  t.after(() => store.close())
  const original = {...cmdForHistory(), id:"edited-row", timestamp:100, text:"old searchable body", speakerKey:"author"}
  store.remember(original)
  const sequence = store.nextSequence()
  store.invalidateOriginal({...original, sequence:sequence - 1})
  assert.equal(store.count({...cmdForHistory(), timestamp:200}, {limit:1}), 0)
  assert.deepEqual(store.select({...cmdForHistory(), timestamp:200}, {limit:1}), [])
  assert.equal(store.remember(original), undefined, "an old sync/backfill duplicate cannot resurrect the tombstone")
  assert.equal(store.count({...cmdForHistory(), timestamp:200}, {limit:1}), 0)
})

test("configured name interactions are excluded by SQLite before count and LIMIT", async t => {
  const { root } = await profile(t), store = new HistoryStore(root, me.lid, text => addressedText("Gokai", text) !== undefined)
  t.after(() => store.close())
  const original = parseLive(raw("original", 100, "We discussed this ordinary speech"))!
  const barePing = parseLive(raw("bare-ping", 150, "Gokai, do not archive"))!
  const ping = parseLive(raw("ping", 200, "@Gokai do not archive"))!
  store.remember(original); store.remember(barePing); store.remember(ping)
  const request = parseLive(raw("request", 300, "request"))!
  assert.equal(store.count(request, { limit: 1 }), 1)
  assert.deepEqual(store.select(request, { limit: 1 }).map(row => row.id), ["original"])
})

test("month pagination seeds from request, stops at lower bound; unknown response ID cannot advance the request", async t => {
  const {root}=await profile(t)
  const store=new HistoryStore(root,me.lid); t.after(()=>store.close())
  const request=parseLive(mention())!, {sock,ev}=fakeSocket(me)
  ev.on("messaging-history.set",(e:{messages:WAMessage[]})=>e.messages.forEach(m=>{const n=parseHistorical(m);if(n)store.remember(n)}))
  const anchors: string[]=[]
  sock.fetchMessageHistory=async(_count,key)=>{
    anchors.push(key.id!);const i=anchors.length
    sync(ev,[raw("page"+i,i===1?200:80,"historical "+i)],"id"+i);return "id"+i
  }
  const read=(query:{since?:number;limit:number})=>readHistory(store,sock,request,mention().key,query,new AbortController().signal,25)
  const page=await read({since:100_000,limit:501});assert.deepEqual(anchors,["command","page1"]);assert.deepEqual(page.messages.map(m=>m.id),["page1"])
  let attempts=0
  sock.fetchMessageHistory=async()=>{attempts++;sync(ev,[raw("more",40,"also stored")],"unrelated");return "unanswered"}
  const partial=await read({limit:50});assert.equal(attempts,1);assert.equal(partial.complete,false);assert.match(partial.coverage!,/unavailable/)
  // A socket that never acknowledges the fetch must not block the rest of the bot.
  sock.fetchMessageHistory=()=>new Promise(()=>{})
  assert.equal((await read({limit:50})).messages.length,3)
  assert.throws(() => new HistoryStore(root,"3333@s.whatsapp.net"), /canonical native account LID/)
})

test("calendar end bounds cached results and native page counts without substituting a made-up request key", async t => {
  const { root } = await profile(t), store = new HistoryStore(root, me.lid)
  t.after(() => store.close())
  const req = mention("range-request", 400), message = parseLive(req)!, { sock, ev } = fakeSocket(me)
  const query = { since: 100_000, until: 200_000, limit: 2 }
  ev.on("messaging-history.set", e => e.messages.forEach((m: WAMessage) => store.remember(parseHistorical(m)!)))
  for (const sec of [200, 300]) store.remember(parseHistorical(raw("cached-" + sec, sec, "too new"))!)
  const anchors: string[] = []
  sock.fetchMessageHistory = async (_count, key) => {
    anchors.push(key.id!); const id = "accepted-" + anchors.length
    if (key.id === req.key.id) sync(ev, [raw("cursor", 220, "still too new")], id)
    else if (key.id === "cursor") sync(ev, [raw("inside", 199, "last second"), raw("first", 100, "first second")], id)
    else assert.fail("unexpected anchor")
    return id
  }
  const page = await readHistory(store, sock, message, req.key, query, new AbortController().signal, 50)
  assert.deepEqual(anchors, ["range-request", "cursor"])
  assert.deepEqual(page.messages.map(m => m.id), ["first", "inside"]); assert.equal(page.complete, false)
  assert.equal(store.count(message, query), 2)
})

test("underfilled month walks the phone, not sparse cached dates or the oldest eligible text on a page", async t => {
  const { root } = await profile(t), store = new HistoryStore(root, me.lid)
  t.after(() => store.close())
  const end = 3_000_000, start = end - 30 * 86_400, rawCommand = mention("month-query", end)
  const request = parseLive(rawCommand)!, { sock, ev } = fakeSocket(me)
  const photo = (id: string, sec: number): WAMessage => ({
    key: { remoteJid: room, id, fromMe: true }, messageTimestamp: sec, message: { imageMessage: {} }
  })
  const cache = (ms: WAMessage[]) => {
    for (const raw of ms) if (raw.key.remoteJid === room) {
      const m = parseHistorical(raw)
      if (m && !m.fromSelf) store.remember(m)
    }
  }
  const recent = raw("cached", end - 10, "newest known")
  cache([raw("old-island", start - 60, "outside"), recent])
  ev.on("messaging-history.set", e => cache(e.messages))
  const anchors: string[] = []
  sock.fetchMessageHistory = async (count, key, ts) => {
    assert.equal(key.remoteJid, room); assert.ok(count <= 512); anchors.push(key.id!)
    const id = "accepted-" + anchors.length
    if (key.id === "month-query") {
      assert.equal(Number(ts), end * 1000)
      sync(ev, [photo("wrong-request", start - 1)], "unrelated")
      sync(ev, [raw("wrong-room", start - 1, "private", "other@g.us")], id)
      // Longer than the ordinary page wait, shorter than the scaled large-page wait.
      setTimeout(() => sync(ev, [recent, photo("media-cursor", end - 200)], id), 100)
    } else if (key.id === "media-cursor") {
      assert.equal(key.fromMe, true); assert.equal(Number(ts), (end - 200) * 1000)
      sync(ev, [raw("middle", start + 300, "The venue is Birch Hall.")], id)
    } else if (key.id === "middle") sync(ev, [raw("boundary-a", start, "boundary A")], id)
    else if (key.id === "boundary-a") sync(ev, [raw("boundary-b", start, "boundary B"), raw("outside", start - 1, "outside")], id)
    else assert.fail("unexpected anchor")
    return id
  }
  const page = await readHistory(store, sock, request, rawCommand.key, { since: start * 1000, limit: 20_001 }, new AbortController().signal, 60)
  assert.deepEqual(anchors, ["month-query", "media-cursor", "middle", "boundary-a"])
  assert.deepEqual(page.messages.map(m => m.id), ["boundary-a", "boundary-b", "middle", "cached"])
  assert.equal(page.complete, false); assert.equal(ev.listenerCount("messaging-history.set"), 1)
})

test("short native pages must traverse the recent span before an older cached island can satisfy a count", async t => {
  const { root } = await profile(t), store = new HistoryStore(root, me.lid)
  t.after(() => store.close())
  const end = 50_000, rawCommand = mention("count-query", end), request = parseLive(rawCommand)!
  const { sock, ev } = fakeSocket(me)
  for (let i = 0; i < 596; i++) store.remember(parseHistorical(raw("island-" + i, 1_000 + i, "old island"))!)
  ev.on("messaging-history.set", e => e.messages.forEach((m: WAMessage) => store.remember(parseHistorical(m)!)))
  let offset = 0, pages = 0
  sock.fetchMessageHistory = async (count, key) => {
    assert.equal(key.id, offset === 0 ? "count-query" : "new-" + offset)
    const n = Math.min(count, offset === 0 ? 4 : 64), id = "page-" + ++pages
    sync(ev, Array.from({ length: n }, () => raw("new-" + ++offset, end - offset, "in traversed span")), id)
    return id
  }
  const read = () => readHistory(store, sock, request, rawCommand.key, { limit: 600 }, new AbortController().signal, 400)
  const result = await read()
  assert.deepEqual(result.messages.map(m => m.id), Array.from({ length: 600 }, (_, i) => "new-" + (600 - i)))
  const total = pages; assert.ok(total > 5)
  assert.equal((await read()).messages.length, 600); assert.equal(pages, total, "sufficient cache is a fast path")
})

test("large traversal removes its listener on abort and stops on a repeated key", async t => {
  const { root } = await profile(t), store = new HistoryStore(root, me.lid); t.after(() => store.close())
  const rawCommand = mention("large", 50_000), request = parseLive(rawCommand)!, { sock, ev } = fakeSocket(me)
  const stop = new AbortController()
  let sent!: () => void, calls = 0
  const called = new Promise<void>(resolve => { sent = resolve })
  sock.fetchMessageHistory = async () => { calls++; sent(); return "true-id" }
  const pending = readHistory(store, sock, request, rawCommand.key, { limit: 20_000 }, stop.signal, 500)
  await called
  sync(ev, [raw("wrong", 1, "ignored")], "wrong-id")
  sync(ev, [raw("foreign", 1, "ignored", "other@g.us")], "true-id")
  stop.abort()
  await assert.rejects(pending, { name: "AbortError" }); assert.equal(calls, 1)
  assert.equal(ev.listenerCount("messaging-history.set"), 0)
  sock.fetchMessageHistory = async () => { calls++; sync(ev, [rawCommand], "echo-id"); return "echo-id" }
  const partial = await readHistory(store, sock, request, rawCommand.key, { limit: 20_000 }, new AbortController().signal, 100)
  assert.equal(calls, 2); assert.equal(partial.messages.length, 0); assert.match(partial.coverage!, /no progress/)
  assert.equal(ev.listenerCount("messaging-history.set"), 0)
})

for (const mode of ["count", "time"] as const) test(`maximum ${mode} backfill reaches its limit within 157 bounded pages`, async t => {
  const { root } = await profile(t)
  const store = new HistoryStore(root, me.lid); t.after(() => store.close())
  const limit = mode === "count" ? 20_000 : 20_001 // one overflow row for a rolling window
  const commandSecond = mode === "time" ? 1_000_000 : 50_000
  const rawCommand = mention("max-window", commandSecond), request = parseLive(rawCommand)!, { sock, ev } = fakeSocket(me)
  ev.on("messaging-history.set", (e: { messages: WAMessage[] }) => e.messages.forEach(m => store.remember(parseHistorical(m)!)))
  const pages: number[] = []
  sock.fetchMessageHistory = async (count, _key, timestamp) => {
    pages.push(count)
    const before = Number(timestamp) / 1000, id = "page-" + pages.length
    sync(ev, Array.from({ length: count }, (_, i) => raw(`${id}-${i}`, before - i - 1, "fixture")), id)
    return id
  }
  const query = mode === "count" ? { limit } : { limit, since: 1 }
  const page = await readHistory(store, sock, request, rawCommand.key, query, new AbortController().signal, 5000)
  assert.deepEqual(pages, [...Array<number>(Math.floor(limit / 512)).fill(512), limit % 512])
  assert.equal(page.messages.length, limit)
  assert.equal(page.messages[0]?.timestamp, (commandSecond - limit) * 1000)
  assert.equal(page.complete, false)
})

test("month backfill follows available pages beyond the count-command budget", async t => {
  const { root } = await profile(t)
  const store = new HistoryStore(root, me.lid); t.after(() => store.close())
  const rawCommand = mention("month", 2000), request = parseLive(rawCommand)!, { sock, ev } = fakeSocket(me)
  ev.on("messaging-history.set", (e: { messages: WAMessage[] }) => e.messages.forEach(m => store.remember(parseHistorical(m)!)))
  let pages = 0
  sock.fetchMessageHistory = async (count, _key, timestamp) => {
    const before = Number(timestamp) / 1000, id = "page-" + ++pages
    sync(ev, Array.from({ length: count }, (_, i) => raw(String(before - i - 1), before - i - 1, "fixture")), id)
    return id
  }
  const page = await readHistory(store, sock, request, rawCommand.key, { since: 800_000, limit: 5001 }, new AbortController().signal, 1000)
  assert.equal(pages, 10); assert.equal(page.messages.length, 1200)
  assert.equal(page.messages[0].timestamp, 800_000); assert.equal(page.messages.at(-1)?.timestamp, 1_999_000)
  assert.equal(page.complete, false)
})

test("interrupting the running driver removes listeners and closes the socket without logging out", async t => {
  const { root }=await profile(t,true), stop=new AbortController(), {sock,ev}=fakeSocket(me)
  let ended=0;sock.end=async()=>{ended++}
  const driver=selectedGroups({stateDir:root},{connect(){ setImmediate(()=>stop.abort());return sock }})
  await assert.rejects(Effect.runPromise(driver.run((_m: ChatMessage)=>{}),{signal:stop.signal}));assert.equal(ended,1);assert.equal(ev.eventNames().length,0)
})

test("history uses exact-group roster metadata to join only explicit public PN/LID pairs", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me), stop = new AbortController()
  const peerLid = "8888@lid"
  const old = { ...raw("roster-old", 100, "Earlier text."), pushName: undefined,
    key: { remoteJid: room, id: "roster-old", fromMe: false, participant: peerLid } }
  const aliasAuthor = "5555@lid"
  const unknown = { ...raw("roster-unknown", 120, "Unmapped author text."), pushName: undefined,
    key: { remoteJid: room, id: "roster-unknown", fromMe: false, participant: aliasAuthor } }
  const account = "whatsapp:" + createHash("sha256").update("namespace\0" + lid).digest("hex")
  const aliasesDir = join(root, "whatsapp-account-default")
  await mkdir(aliasesDir, { recursive: true, mode: 0o700 })
  await writeFile(join(aliasesDir, "aliases.json"), JSON.stringify({ version: 1, account, groups: {
    [room]: { [participantTag(room, aliasAuthor)]: "Local Only" }
  } }), { mode: 0o600 })
  assert.equal((await readGroupAliases(aliasesDir, account, room)).get(participantTag(room, aliasAuthor)), "Local Only")
  sock.groupMetadata = async chat => {
    assert.equal(chat, room)
    return { id: room, participants: [{ id: peerLid, lid: peerLid, phoneNumber: pn }] } as Awaited<ReturnType<NonNullable<Socket["groupMetadata"]>>>
  }
  let ready!: (message: ChatMessage) => void
  const received = new Promise<ChatMessage>(resolve => { ready = resolve })
  const driver = selectedGroups({ stateDir: root }, { connect: () => {
    setImmediate(() => {
      ev.emit("connection.update", { connection: "open" })
      ev.emit("contacts.upsert", [{ id: pn, notify: "Public Paired Name" }])
      sync(ev, [old, unknown]); notify(ev, [raw("roster-anchor", 300, "Anchor text.")])
    })
    return sock
  } })
  const run = Effect.runPromise(driver.run(message => { if (message.id === "roster-anchor") ready(message) }, undefined, () => false), { signal: stop.signal })
  t.after(async () => { stop.abort(); await run.catch(() => {}) })
  const page = await Effect.runPromise(driver.history(await received, { limit: 3 }))
  assert.ok(page.messages.some(message => message.id === old.key.id), JSON.stringify(page.messages.map(message => message.id)))
  assert.equal(page.messages.find(message => message.id === old.key.id)?.speakerName, "Public Paired Name")
  assert.equal(page.messages.find(message => message.id === old.key.id)?.speakerKey, participantTag(room, peerLid))
  assert.equal(page.messages.find(message => message.id === unknown.key.id)?.speakerName, "Local Only", JSON.stringify(page.messages.find(message => message.id === unknown.key.id)))
  stop.abort(); await assert.rejects(run)
  const reopened = new HistoryStore(join(root, "whatsapp-account-default"), me.lid)
  assert.equal(reopened.speakerName(room, participantTag(room, peerLid)), "Public Paired Name", "verified group names persist in the matched account archive")
  assert.equal(reopened.speakerName(room, participantTag(room, aliasAuthor)), undefined, "operator-only aliases are never written into archive rows")
  reopened.close()
})

test("group metadata timeout is bounded and deduplicated for the socket epoch", async t => {
  const { root } = await profile(t, true), { sock, ev } = fakeSocket(me), stop = new AbortController()
  const peerLid = "8888@lid"
  const old = { ...raw("timeout-old", 100, "Earlier text."), pushName: undefined,
    key: { remoteJid: room, id: "timeout-old", fromMe: false, participant: peerLid } }
  let calls = 0
  sock.groupMetadata = async () => { calls++; return new Promise(() => {}) }
  let ready!: (message: ChatMessage) => void
  const received = new Promise<ChatMessage>(resolve => { ready = resolve })
  const driver = selectedGroups({ stateDir: root }, { historyWaitMs: 5, connect: () => {
    setImmediate(() => { ev.emit("connection.update", { connection: "open" }); sync(ev, [old]); notify(ev, [raw("timeout-anchor", 300, "Anchor text.")]) })
    return sock
  } })
  const run = Effect.runPromise(driver.run(message => { if (message.id === "timeout-anchor") ready(message) }, undefined, () => false), { signal: stop.signal })
  t.after(async () => { stop.abort(); await run.catch(() => {}) })
  const request = await received
  const first = await Effect.runPromise(driver.history(request, { limit: 3 }))
  assert.equal(first.messages.find(message => message.id === old.key.id)?.speakerName, null)
  const second = await Effect.runPromise(driver.history(request, { limit: 3 }))
  assert.equal(second.messages.find(message => message.id === old.key.id)?.speakerName, null)
  assert.equal(calls, 1, "a timed-out lookup is not retried on each read in this socket epoch")
  stop.abort(); await assert.rejects(run)
})

test("private group aliases are exact-account and exact-room scoped and do not accept unsafe files", async t => {
  const { root } = await profile(t)
  const account = "whatsapp:" + createHash("sha256").update("namespace\0" + lid).digest("hex")
  const directory = join(root, "whatsapp-account-default")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const key = participantTag(room, lid)
  const filename = join(directory, "aliases.json")
  await writeFile(filename, JSON.stringify({ version: 1, account, groups: { [room]: { [key]: "Local Alias" } } }), { mode: 0o600 })
  assert.equal((await readGroupAliases(directory, account, room)).get(key), "Local Alias")
  assert.equal((await readGroupAliases(directory, "other-account", room)).size, 0)
  assert.equal((await readGroupAliases(directory, account, "other@g.us")).size, 0)
  await chmod(filename, 0o644)
  assert.equal((await readGroupAliases(directory, account, room)).size, 0, "group/world-readable alias files are ignored")
})
