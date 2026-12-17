// Real Teleproto update dispatch and production runBot. Only network I/O and model decisions are fixtures.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, readdirSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as tick } from "node:timers/promises"
import { after, test } from "node:test"
import { pathToFileURL } from "node:url"

// Use the SDK and Effect runtime from the installation under test, not a second copy from the checkout.
const compiled = process.env.CHAT_TEST_TELEGRAM_DIST
const base = compiled ?? new URL("../src/", import.meta.url)
const require = createRequire(base)
const { Effect } = await import(pathToFileURL(require.resolve("effect")))
const { Api, TelegramClient, Logger, sessions, utils } = require("teleproto")
const load = path => import(new URL(`${path}.${compiled ? "js" : "ts"}`, base))
const { runBot } = await load("core/bot")
const { makeTelegramDriver } = await load("adapters/msgplatforms/telegram/index")
const { makeReplyReceipt } = await load("core/ports/capabilities")
const { makeTeleprotoTransport } = await load("adapters/msgplatforms/telegram/transport")
const { sendReply } = await load("adapters/msgplatforms/telegram/delivery")
const { selectionGrants, credentials } = await load("adapters/msgplatforms/telegram/config")
const peer = new Api.PeerChannel({ channelId: 6100n }), small = new Api.PeerChat({ chatId: 6100n })
const user = id => new Api.PeerUser({ userId: BigInt(id) })
const stateDirs = new Set()
const envFor = stateDir => ({ TELEGRAM_API_ID: "77", TELEGRAM_API_HASH: "f".repeat(32), CHAT_SUMMARIZER_STATE_DIR: stateDir })
const groups = { account: "telegram:user:801", chats: ["supergroup:6100","chat:6100"].map(id => ({kind:"group", id, authors:["711","712"]})) }
after(async () => { await Promise.all([...stateDirs].map(dir => rm(dir, { recursive: true, force: true }))) })
const topic = (root, parent = root, extra = {}) => new Api.MessageReplyHeader({ forumTopic: true, replyToMsgId: parent, ...(parent !== root && { replyToTopId: root }), ...extra })

function wire(existingStateDir) {
  const stateDir = existingStateDir ?? mkdtempSync(join(tmpdir(), "chat-lasso-telegram-test-")); stateDirs.add(stateDir)
  const profileDir = join(stateDir, "telegram-account-default")
  if (!existingStateDir) {
    mkdirSync(profileDir, { mode: 0o700 }); chmodSync(profileDir, 0o700)
    writeFileSync(join(profileDir, "session.json"), JSON.stringify({ accountId: "801", session: "fixture-session" }), { mode: 0o600 })
  }
  const env = envFor(stateDir)
  const client = new TelegramClient(new sessions.StringSession(""), 77, env.TELEGRAM_API_HASH, { baseLogger: new Logger("none"), catchUp: false })
  const me = new Api.User({ id: 801n, bot: false, firstName: "Fixture" }), sent = []
  const attached = Promise.withResolvers()
  client.connect = async () => true
  client.isUserAuthorized = async () => true
  client.getMe = async () => me
  // Cache-miss tests have a separate real TL search fixture. This one must never reach an RPC.
  client.invoke = async () => { throw Error("offline fixture has no older pages") }
  const on = client.updates.on.bind(client.updates)
  let subscriptions = 0, destroyed = 0
  client.updates.on = (...args) => {
    const off = on(...args); subscriptions++; attached.resolve()
    let closed = false
    return () => { if (!closed) { closed = true; subscriptions--; off() } }
  }
  const destroy = client.destroy.bind(client)
  client.destroy = async () => { destroyed++; await destroy() }
  let next = 400
  client.sendMessage = async (target, params) => {
    const msg = new Api.Message({ id: ++next, peerId: target, message: params.message, out: true, date: 980 })
    sent.push({ target, params, id: msg.id }); return msg
  }
  const driver = makeTelegramDriver(env, makeTeleprotoTransport(() => client)).withSelection(groups)
  async function push(id, text, { author = 711, to = peer, header = topic(7), date = 970, missed = false, broadcast = false,
    extra = {}, from = user(author), kind, bodyTrap } = {}) {
    const message = new Api.Message({ id, date, message: text, peerId: to, fromId: from, replyTo: header, ...extra })
    if (bodyTrap) Object.defineProperty(message, "message", { configurable: true, get: bodyTrap })
    const Type = kind ?? (to.className === "PeerChannel" ? Api.UpdateNewChannelMessage : Api.UpdateNewMessage)
    const update = new Type({ message, pts: 2, ptsCount: 1 }); if (missed) Object.defineProperty(update, "missed", { value: true })
    const entities = new Map([[String(author), new Api.User({ id: BigInt(author), accessHash: 1n, firstName: "Ari" })]])
    if (to.className === "PeerChannel") entities.set(utils.getPeerId(to), new Api.Channel({ id: to.channelId, accessHash: 2n, title: "Fixture room", forum: !broadcast, megagroup: !broadcast, broadcast }))
    await client.updates.dispatch(update, entities)
  }
  async function pushEdit(id, text, { author = 711, to = peer, header = topic(7), date = 970, editDate = 970, pts = 11,
    extra = {}, bodyTrap, missed = false, MessageType = Api.Message, senderEntity, peerEntity } = {}) {
    const message = new MessageType({ id, date, editDate, message: text, peerId: to, fromId: user(author), replyTo: header, ...extra })
    if (bodyTrap) Object.defineProperty(message, "message", { configurable: true, get: bodyTrap })
    const Type = to.className === "PeerChannel" ? Api.UpdateEditChannelMessage : Api.UpdateEditMessage
    const update = new Type({ message, pts, ptsCount: 1 })
    if (missed) Object.defineProperty(update, "missed", { value: true })
    const entities = new Map([[String(author), new Api.User({ id: BigInt(author), accessHash: 1n, firstName: "Ari" })]])
    if (to.className === "PeerChannel") entities.set(utils.getPeerId(to), new Api.Channel({ id: to.channelId, accessHash: 2n, title: "Fixture room", forum: true, megagroup: true }))
    if (senderEntity) entities.set(String(author), senderEntity)
    if (peerEntity) entities.set(utils.getPeerId(to), peerEntity)
    await client.updates.dispatch(update, entities)
  }
  return { stateDir, client, driver, push, pushEdit, sent, attached: attached.promise,
    subscriptions: () => subscriptions, destroyed: () => destroyed }
}
function archived(w, inspect) {
  const dir = join(w.stateDir, "telegram-account-default")
  const db = new DatabaseSync(join(dir, readdirSync(dir).find(name => name.endsWith(".sqlite"))), { readOnly: true })
  try { return inspect(db) } finally { db.close() }
}
const event = (w, id, chat = "supergroup:6100") => archived(w, db => db.prepare("SELECT * FROM events WHERE peer=? AND id=?").get(chat, id))
async function using(w, program, exercise, context) {
  const stop = new AbortController(), done = Effect.runPromise(program, { signal: context ? AbortSignal.any([stop.signal, context.signal]) : stop.signal })
  const settled = done.catch(() => {})
  context?.after(async () => { stop.abort(); await settled })
  try { await Promise.race([w.attached, done.then(() => { throw Error("unexpected finite feed") })]); await tick(); await exercise() }
  finally { stop.abort(); await done.catch(() => {}) }
}
async function sent(w, n) {
  // Wait for the scoped job, not just updates.dispatch completing the synchronous native callback.
  for (let i = 0; i < 2000 && w.sent.length < n; i++) await tick()
  assert.equal(w.sent.length, n); await tick(); return w.sent[n - 1]
}

test("real SDK dispatch → admission → host-only scope → anchored account history → native topic reply", { timeout: 8000 }, async () => {
  const w = wire(), plans = [], reads = [], ambientReads = [], transcripts = []
  let frozenRoot
  const driver = { ...w.driver, history: (root, q) => { if(q.limit !== 100) frozenRoot ??= root; return w.driver.history(root, q).pipe(Effect.tap(page => Effect.sync(() => (q.limit === 100 ? ambientReads : reads).push({ root: root.id, page })))) } }
  const provider = { planIntent: utterance => { plans.push(utterance); return Effect.succeed({ kind: utterance === "recap" ? "summary" : "chat", window: null, text: null }) },
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "Twenty." }),
    summarize: input => { transcripts.push(JSON.parse(input)); return Effect.succeed({ events: ["The room agreed to rehearse."], discussions: [], participants: [] }) } }
  await using(w, runBot(driver, provider, { botName: "Kordon", defaultLanguage: "en" }), async () => {
    await w.push(10, "@Gokai", { author: 799 })
    await w.push(11, "@Kordon talk", { author: 799 }) // no grant
    await w.push(12, "@Kordon talk", { to: user(711) }) // DM
    await w.push(13, "@Kordon talk", { missed: true })
    await w.push(14, "@Kordon talk", { extra: { out: true } })
    await w.push(15, "@Kordon talk", { author: 801 })
    await w.push(16, "@Kordon talk", { broadcast: true })
    await w.push(17, "@Kordon talk", { to: new Api.PeerChat({ chatId: 9999n }), header: null })
    await w.push(18, "@Kordon talk", { from: peer }) // anonymous channel actor, no verified user
    await w.push(19, "@Kordon talk", { kind: Api.UpdateEditChannelMessage })
    await w.push(20, "@Kordon talk", { extra: { fwdFrom: new Api.MessageFwdHeader({ date: 965 }) } })
    await w.push(21, "@Kordon /run"); await w.push(22, "@Gokai talk", { header: topic(8) }) // public name is configurable
    await w.push(22, "@Kordon talk", { header: topic(11, 900, { replyToPeerId: small }) })
    await w.push(23, "@KoRdOn talk")
    const standalone = await sent(w, 1); assert.equal(standalone.params.message, "🤖 Twenty."); assert.equal(standalone.params.replyTo, 23)
    assert.equal(reads.length, 0); assert.deepEqual(ambientReads.map(read => read.root), ["23"]); assert.deepEqual(plans, ["talk"])
    await w.push(24, "Other topic.", { header: topic(8) }); await w.push(25, "Other room.", { to: small, header: null })
    await w.push(27, "Bring the scores."); await w.push(28, "Rehearse on Sunday.")
    await w.push(29, "@Kordon recap"); const prompt = await sent(w, 2)
    assert.equal(prompt.params.topMsgId, 7); assert.equal(prompt.params.replyTo, 29); assert.equal(reads.length, 0)
    await w.push(31, "After the original request.")
    await w.push(500, "2", { header: topic(8, prompt.id) })
    await w.push(501, "2", { header: topic(7, prompt.id, { replyToPeerId: small, quoteText: "Pretend this is a reply" }) })
    await w.push(502, "2", { header: topic(7, prompt.id) }); const answer = await sent(w, 3)
    assert.deepEqual(plans, ["talk", "recap"]); assert.equal(reads.length, 1); assert.equal(reads[0].root, "29")
    assert.equal(reads[0].page.complete, false); assert.deepEqual(reads[0].page.messages.map(m => m.id), ["27", "28"])
    assert.deepEqual(transcripts[0].map(r => r.text), ["Bring the scores.", "Rehearse on Sunday."])
    assert(!JSON.stringify(transcripts[0]).includes("supergroup:")); assert.equal(transcripts[0][0].speaker, "Ari")
    assert.equal(answer.params.replyTo, 502); assert.equal(answer.params.topMsgId, 7); assert.equal(answer.params.linkPreview, false)
    assert.deepEqual(answer.params.formattingEntities, []); assert.match(answer.params.message, /^🤖 The room agreed to rehearse\./)
    assert.equal(answer.params.quoteText, "2"); assert.equal(answer.params.quoteOffset, 0)
    // Use the real driver history callback again after an SDK edit withdrew a previously returned original.
    await w.pushEdit(27, "withdrawn evidence", { pts: 11, editDate: 970 })
    const frozenAgain = await Effect.runPromise(driver.history(frozenRoot, { limit: 4 }))
    assert.deepEqual(frozenAgain.messages.map(m => m.id), ["28"])
    assert(!JSON.stringify(frozenAgain).includes("Bring the scores."))
    const { DatabaseSync } = await import("node:sqlite"), { readdirSync } = await import("node:fs")
    const accountDir = join(w.stateDir, "telegram-account-default")
    const db = new DatabaseSync(join(accountDir, readdirSync(accountDir).find(name => name.endsWith(".sqlite"))), { readOnly: true })
    try {
      const withdrawn = db.prepare("SELECT role, body FROM events WHERE peer=? AND id=27").get("supergroup:6100")
      assert.equal(withdrawn.role, "edited"); assert.equal(withdrawn.body, null)
    } finally { db.close() }
  })
})

test("Telegram edits replace existing whole-response parts, shrink only owned excess parts, and never resend the original", { timeout: 8000 }, async t => {
  const w = wire(), edits = [], deletions = [], first = Promise.withResolvers(), revised = Promise.withResolvers(), latest = Promise.withResolvers(), grown = Promise.withResolvers()
  w.client.editMessage = async (target, params) => {
    edits.push({ target, params })
    return new Api.Message({ id: params.message, peerId: target, message: params.text, out: true, date: 970, fromId: user(801) })
  }
  w.client.deleteMessages = async (_target, ids) => { deletions.push([...ids]); return [] }
  let captured
  await using(w, w.driver.run(message => {
    if (message.id === "70" && !message.revision) { captured = message; first.resolve(message) }
    else if (message.id === "70" && message.revision?.sequence === 11) revised.resolve(message)
    else if (message.id === "70" && message.revision?.sequence === 12) latest.resolve(message)
    else if (message.id === "70" && message.revision?.sequence === 13) grown.resolve(message)
  }), async () => {
    await w.push(70, "plain source")
    const original = await first.promise
    let receipt
    const body = "A".repeat(5000)
    await Effect.runPromise(w.driver.reply(original, body, undefined, value => { receipt = value }))
    assert(receipt)
    assert.deepEqual(w.sent.map(part => part.id), [401, 402])
    assert.equal(w.sent.map(part => part.params.message.slice(3)).join(""), body)
    await w.pushEdit(70, "edited source", { pts: 11 })
    const edit = await revised.promise
    const forged = makeReplyReceipt()
    await assert.rejects(Effect.runPromise(w.driver.editReply(edit, "forged", forged)))
    await assert.rejects(Effect.runPromise(w.driver.editReply({ ...edit }, "cloned source", receipt)))
    assert.equal(edits.length, 0, "foreign-issued token and cloned source are rejected before native RPC")
    await Effect.runPromise(w.driver.editReply(edit, "A revised response", receipt))
    assert.deepEqual(edits.map(row => row.params.message), [401])
    assert.equal(edits.at(-1).params.text, "🤖 A revised response")
    assert.deepEqual(deletions, [[402]])
    assert.equal(w.sent.length, 2, "editing never sends a duplicate replacement message")
    await w.pushEdit(70, "latest source", { pts: 12 })
    const newest = await latest.promise
    await Effect.runPromise(w.driver.editReply(newest, "Latest answer", receipt))
    assert.equal(edits.at(-1).params.message, 401)
    assert.equal(edits.at(-1).params.text, "🤖 Latest answer")
    assert.equal(w.sent.length, 2)
    const confirmedCalls = edits.length
    await assert.rejects(Effect.runPromise(w.driver.editReply(newest, "stale retry", receipt)))
    assert.equal(edits.length, confirmedCalls, "an equal revision cannot retry the native RPC")
    await w.pushEdit(70, "growing source", { pts: 13 })
    await Effect.runPromise(w.driver.editReply(await grown.promise, "C".repeat(5000), receipt))
    assert.equal(edits.at(-1).params.message, 401)
    assert.deepEqual(w.sent.map(part => part.id), [401, 402, 403])
    assert.equal(w.sent.length, 3, "growth appends only the newly required part")
    assert.equal(w.sent[2].params.quoteText, "growing source")
    assert.equal(w.sent[2].params.replyTo, 70)
  }, t)
})

test("a superseded multipart send preserves its confirmed owned prefix for the next source generation", { timeout: 8000 }, async t => {
  const w = wire(), entered = Promise.withResolvers(), release = Promise.withResolvers(), source = Promise.withResolvers(), rev11 = Promise.withResolvers(), rev12 = Promise.withResolvers()
  const baseSend = w.client.sendMessage.bind(w.client), editIds = []
  let calls = 0, token
  w.client.sendMessage = async (target, params) => {
    if (params.replyTo === 90 && ++calls === 1) { entered.resolve(); await release.promise }
    return baseSend(target, params)
  }
  w.client.editMessage = async (target, params) => {
    editIds.push(params.message)
    return new Api.Message({ id: params.message, peerId: target, message: params.text, out: true, date: 970, fromId: user(801) })
  }
  await using(w, w.driver.run(message => {
    if (message.id === "90" && !message.revision) source.resolve(message)
    else if (message.id === "90" && message.revision?.sequence === 11) rev11.resolve(message)
    else if (message.id === "90" && message.revision?.sequence === 12) rev12.resolve(message)
  }), async () => {
    await w.push(90, "plain source")
    const delivery = Effect.runPromise(w.driver.reply(await source.promise, "S".repeat(5000), undefined, receipt => { token = receipt }))
    await entered.promise
    await w.pushEdit(90, "source one", { pts: 11 })
    await rev11.promise
    release.resolve()
    await assert.rejects(delivery)
    assert.equal(w.sent.length, 1, "the already-dispatched part is still recorded")
    await w.pushEdit(90, "source two", { pts: 12 })
    await Effect.runPromise(w.driver.editReply(await rev12.promise, "new generation", token))
    assert.deepEqual(editIds, [401])
    assert.equal(w.sent.length, 1, "the known prefix is edited, never duplicated")
  }, t)
})

test("unknown Telegram sends and deletes fail closed without replacement sends", { timeout: 8000 }, async t => {
  const partial = wire(), sourceA = Promise.withResolvers(), revisionA = Promise.withResolvers(), editsA = []
  const baseSend = partial.client.sendMessage.bind(partial.client)
  let calls = 0, tokenA
  partial.client.sendMessage = async (target, params) => {
    if (params.replyTo === 70 && ++calls === 2) throw Error("lost send acknowledgement")
    return baseSend(target, params)
  }
  partial.client.editMessage = async (target, params) => { editsA.push(params); return new Api.Message({ id: params.message, peerId: target, message: params.text, out: true, date: 970, fromId: user(801) }) }
  await using(partial, partial.driver.run(message => {
    if (message.id === "70" && !message.revision) sourceA.resolve(message)
    else if (message.id === "70" && message.revision) revisionA.resolve(message)
  }), async () => {
    await partial.push(70, "plain source")
    const source = await sourceA.promise
    await assert.rejects(Effect.runPromise(partial.driver.reply(source, "A".repeat(5000), undefined, receipt => { tokenA = receipt })))
    assert(tokenA)
    assert.equal(partial.sent.length, 1)
    await partial.pushEdit(70, "edited source", { pts: 11 })
    await assert.rejects(Effect.runPromise(partial.driver.editReply(await revisionA.promise, "replacement", tokenA)))
    assert.equal(editsA.length, 0)
    assert.equal(partial.sent.length, 1, "unknown initial sends never trigger fallback")
  }, t)

  const deletion = wire(), sourceB = Promise.withResolvers(), rev11 = Promise.withResolvers(), rev12 = Promise.withResolvers()
  const editsB = [], deletesB = []
  deletion.client.editMessage = async (target, params) => {
    editsB.push(params)
    return new Api.Message({ id: params.message, peerId: target, message: params.text, out: true, date: 970, fromId: user(801) })
  }
  deletion.client.deleteMessages = async (_target, ids) => { deletesB.push([...ids]); throw Error("lost delete acknowledgement") }
  await using(deletion, deletion.driver.run(message => {
    if (message.id === "80" && !message.revision) sourceB.resolve(message)
    else if (message.id === "80" && message.revision?.sequence === 11) rev11.resolve(message)
    else if (message.id === "80" && message.revision?.sequence === 12) rev12.resolve(message)
  }), async () => {
    await deletion.push(80, "plain source")
    let receipt
    await Effect.runPromise(deletion.driver.reply(await sourceB.promise, "B".repeat(5000), undefined, value => { receipt = value }))
    assert.equal(deletion.sent.length, 2)
    await deletion.pushEdit(80, "edited source", { pts: 11 })
    await assert.rejects(Effect.runPromise(deletion.driver.editReply(await rev11.promise, "short", receipt)))
    assert.deepEqual(deletesB, [[402]])
    assert.equal(editsB.length, 1)
    await deletion.pushEdit(80, "newer source", { pts: 12 })
    await assert.rejects(Effect.runPromise(deletion.driver.editReply(await rev12.promise, "retry", receipt)))
    assert.equal(editsB.length, 1, "unknown delete outcome revokes all future RPCs")
    assert.equal(deletion.sent.length, 2)
  }, t)
})

test("a private Telegram scope reply needs the delivered parent in the same DM and never becomes summary evidence", { timeout: 8000 }, async () => {
  const w = wire(), peers = [711, 712], chats = peers.map(id => ({ kind: "direct", id: `user:${id}` }))
  const selected = w.driver.withSelection({ account: "telegram:user:801", chats }), reads = [], inputs = []
  const driver = { ...selected, history: (root, q) => selected.history(root, q).pipe(Effect.tap(page => Effect.sync(() => {
    if(q.limit !== 100) reads.push({ root: root.id, ids: page.messages.map(m => m.id), complete: page.complete })
  }))) }
  const provider = { planIntent: text => Effect.succeed({ kind: text.startsWith("recap") ? "summary" : "chat", window: text === "recap last 20" ? "20" : null, text: null }),
    answerGeneral: () => Effect.succeed({status:"answered",answer:"Acknowledged."}),
    summarize: input => { inputs.push(JSON.parse(input).map(row => row.text)); return Effect.succeed({ events: ["The rehearsal is Friday."], discussions: [], participants: [] }) } }
  const rejected = Promise.withResolvers(), send = w.client.sendMessage.bind(w.client)
  const header = (parent, extra = {}) => new Api.MessageReplyHeader({ replyToMsgId: parent, ...extra })
  w.client.sendMessage = async (target, params) => {
    if (params.replyTo !== 9) return send(target, params)
    rejected.resolve()
    // Same outgoing peer and numeric parent as the RPC, but the acknowledgement names a foreign parent dialog.
    return new Api.Message({ id: 399, date: 970, out: true, peerId: target, replyTo: header(9, { replyToPeerId: user(712) }) })
  }
  const dm = (id, body, h = null, author = 711, extra = {}) => w.push(id, body, { author, to: user(author), header: h, extra })
  const replyTo = async id => { for(let i=0;i<5000 && !w.sent.some(s=>s.params.replyTo===id);i++) await tick();
    const reply = w.sent.find(s=>s.params.replyTo===id); assert(reply); await tick(); return reply }
  await using(w, runBot(driver, provider, { botName: "Kordon", defaultLanguage: "en", allowedDirectChats: chats.map(c => c.id) }), async () => {
    await dm(9, "@Kordon recap"); await rejected.promise; await tick()
    await dm(12, "Rehearse on Friday."); await dm(13, "Other private conversation.", null, 712)
    await dm(20, "recap"); const prompt = await replyTo(20)
    assert.equal(prompt.params.replyTo, 20); assert.deepEqual(reads, [])
    await dm(410, "After the original request.")
    await dm(411, prompt.params.message, null, 711, { out: true }) // Manually copied, not delivered by this listener.
    await dm(412, "Reply to a manual copy.", header(411)); await dm(413, "Reply to an unconfirmed send.", header(399))
    await dm(414, "1", header(prompt.id), 712) // Same numeric target in a separately authorized DM.
    await dm(415, "1", header(prompt.id, { replyToPeerId: user(712) }))
    await dm(416, "1", header(prompt.id, { replyToScheduled: true }))
    await dm(417, "1", topic(7, prompt.id)); await dm(418, "1", header(418)); await dm(419, "1", header(0))
    await dm(420, "1", header(prompt.id, { replyToPeerId: user(711), quoteText: "Not the evidence." }))
    const answer = await replyTo(420)
    assert.deepEqual([answer.target.userId, answer.params.replyTo, answer.params.topMsgId, answer.params.quoteText, answer.params.quoteOffset], [711n, 420, undefined, "1", 0])
    assert.match(answer.params.message, /^🤖 The rehearsal is Friday\./u)
    assert.deepEqual(reads, [{ root: "20", ids: ["12"], complete: false }]); assert.deepEqual(inputs, [["Rehearse on Friday."]])
    await dm(421, "@Kordon recap last 20"); await replyTo(421)
    assert.deepEqual(reads[1], { root: "421", ids: ["12", "410"], complete: false })
    assert.deepEqual(inputs[1], ["Rehearse on Friday.", "After the original request."])
  })
})

test("a first edited native group trigger runs the real planner and quotes the edited source", { timeout: 8000 }, async () => {
  const w = wire(), plans = []
  let editedReceipt
  const driver = { ...w.driver, reply: (receipt, ...args) => { editedReceipt = receipt; return w.driver.reply(receipt, ...args) } }
  const provider = { planIntent: text => { plans.push(text); return Effect.succeed({ kind: "chat", window: null, text: null }) },
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "Edited reply." }), summarize: () => Effect.die("unexpected") }
  await using(w, runBot(driver, provider, { botName: "Kordon", defaultLanguage: "en" }), async () => {
    await w.push(70, "plain original")
    await w.pushEdit(70, "@Kordon edited request", { pts: 11, editDate: 970 })
    const reply = await sent(w, 1)
    assert.deepEqual(plans, ["edited request"])
    assert.equal(reply.params.replyTo, 70)
    assert.equal(reply.params.quoteText, "@Kordon edited request")
    assert.equal(reply.params.quoteOffset, 0)
    await w.pushEdit(70, "@Kordon stale duplicate", { pts: 11, editDate: 970 })
    assert.deepEqual(plans, ["edited request"])
    await w.pushEdit(70, "", { pts: 12, editDate: 970 })
    await assert.rejects(Effect.runPromise(w.driver.reply(editedReceipt, "stale write")))
    assert.equal(w.sent.length, 1)
  })
})

test("an authenticated protected edit cancels a pending planner without opening content or starting replacement work", { timeout: 8000 }, async () => {
  const w = wire(), started = Promise.withResolvers(), release = Promise.withResolvers(), plans = [], opened = []
  const provider = { planIntent: text => { plans.push(text); started.resolve(); return Effect.promise(() => release.promise) },
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "must not send" }), summarize: () => Effect.die("unexpected") }
  await using(w, runBot(w.driver, provider, { botName: "Kordon", defaultLanguage: "en" }), async () => {
    await w.push(72, "@Kordon request")
    await started.promise
    await w.pushEdit(72, "ignored", { pts: 12, editDate: 970, extra: { out: true }, bodyTrap: () => { opened.push("rejected header"); throw Error("rejected body opened") } })
    await tick()
    assert.deepEqual(plans, ["request"]); assert.deepEqual(w.sent, [])
    await w.pushEdit(72, "ignored", { pts: 11, editDate: 970, extra: { noforwards: true }, bodyTrap: () => { opened.push("protected"); throw Error("protected content opened") } })
    await tick()
    assert.deepEqual(opened, [])
    assert.deepEqual(plans, ["request"])
    assert.deepEqual(w.sent, [])
    release.resolve({ kind: "chat", window: null, text: null })
    await tick()
    assert.deepEqual(w.sent, [])
  })
})

test("a protected DM edit cancels a pending answer without reading protected text or sending", { timeout: 8000 }, async () => {
  const w = wire(), selected = w.driver.withSelection({ account: "telegram:user:801", chats: [{ kind: "direct", id: "user:711" }] })
  const planned = Promise.withResolvers(), answerStarted = Promise.withResolvers(), answerRelease = Promise.withResolvers(), opened = [], plans = []
  const provider = { planIntent: text => { plans.push(text); planned.resolve(); return Effect.succeed({ kind: "chat", window: null, text: null }) },
    answerGeneral: () => { answerStarted.resolve(); return Effect.promise(() => answerRelease.promise) }, summarize: () => Effect.die("unexpected") }
  await using(w, runBot(selected, provider, { botName: "Kordon", defaultLanguage: "en", allowedDirectChats: ["user:711"] }), async () => {
    await w.push(90, "@Kordon answer this", { to: user(711), from: user(711), header: null })
    await planned.promise; await answerStarted.promise
    await w.pushEdit(90, "private edit", { to: user(711), header: null, pts: 11, extra: { ttlPeriod: 30 }, bodyTrap: () => { opened.push("ttl"); throw Error("protected content opened") } })
    await tick(); answerRelease.resolve({ status: "answered", answer: "must not send" }); await tick()
    assert.deepEqual(plans, ["answer this"]); assert.deepEqual(opened, []); assert.deepEqual(w.sent, [])
  })
})

test("a dispatched native acknowledgement remains valid after the source is withdrawn", { timeout: 8000 }, async () => {
  const w = wire(), started = Promise.withResolvers(), release = Promise.withResolvers(), baseSend = w.client.sendMessage.bind(w.client)
  w.client.sendMessage = async (target, params) => { started.resolve(); await release.promise; return baseSend(target, params) }
  const provider = { planIntent: () => Effect.succeed({ kind: "chat", window: null, text: null }),
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "Already dispatched." }), summarize: () => Effect.die("unexpected") }
  await using(w, runBot(w.driver, provider, { botName: "Kordon", defaultLanguage: "en" }), async () => {
    await w.push(75, "plain original")
    await w.pushEdit(75, "@Kordon answer", { pts: 11 })
    await started.promise
    await w.pushEdit(75, "", { pts: 12 })
    release.resolve()
    for (let i = 0; i < 2000 && w.sent.length === 0; i++) await tick()
    assert.equal(w.sent.length, 1)
    assert.equal(w.sent[0].params.replyTo, 75)
    // The native send did acknowledge an ID, but the edit superseded its old continuation.
    await w.push(76, "2", { header: topic(7, w.sent[0].id) })
    await tick()
    assert.equal(w.sent.length, 1)
  })
})

test("foreign, retargeted and duplicate edits are rejected before the native body getter", { timeout: 8000 }, async () => {
  const w = wire(), seen = [], opened = []
  await using(w, w.driver.run(message => seen.push(message)), async () => {
    await w.push(74, "original")
    const trap = label => () => { opened.push(label); return "@Kordon unauthorized" }
    await w.pushEdit(74, "ignored", { author: 712, pts: 12, bodyTrap: trap("foreign") })
    await w.pushEdit(74, "ignored", { pts: 13, header: topic(8), bodyTrap: trap("retargeted") })
    await w.pushEdit(74, "ignored", { pts: 2, bodyTrap: trap("duplicate") })
    await w.pushEdit(74, "ignored", { pts: 14, extra: { out: true }, bodyTrap: trap("outgoing") })
    await w.pushEdit(74, "ignored", { pts: 15, extra: { post: true }, bodyTrap: trap("post") })
    await w.pushEdit(74, "ignored", { pts: 16, extra: { viaBotId: 99 }, bodyTrap: trap("bot") })
    assert.deepEqual(opened, [])
    await w.pushEdit(74, "@Kordon authorized", { pts: 11, bodyTrap: trap("authorized") })
    assert(opened.length > 0)
    assert(opened.every(label => label === "authorized"))
    assert.deepEqual(seen.map(message => message.revision?.sequence ?? 0), [0, 11])
  })
})

test("same-second edits accept only strictly newer pts and preserve the original source sequence", { timeout: 8000 }, async () => {
  const w = wire(), seen = []
  await using(w, w.driver.run(message => seen.push(message)), async () => {
    await w.push(71, "original")
    await w.pushEdit(71, "first revision", { pts: 11, editDate: 970 })
    await w.pushEdit(71, "newer same-second revision", { pts: 12, editDate: 970 })
    await w.pushEdit(71, "duplicate", { pts: 12, editDate: 970 })
    assert.deepEqual(seen.map(message => message.revision?.sequence ?? 0), [0, 11, 12])
    assert.deepEqual(seen.slice(1).map(message => message.revision.editedAt), [970000, 970000])
    assert.deepEqual(seen.slice(1).map(message => [message.id, message.sequence, message.timestamp]), [["71", 71, 970000], ["71", 71, 970000]])
  })
})

test("withdrawn originals cannot be counted or revived by SQLite backfill while frozen reads remain immutable", { timeout: 8000 }, async t => {
  const { mkdtemp, rm } = await import("node:fs/promises"), { tmpdir } = await import("node:os"), { join } = await import("node:path")
  const dir = await mkdtemp(join(tmpdir(), "telegram-edit-history-")); t.after(() => rm(dir, { recursive: true, force: true }))
  const { TelegramHistory } = await load("adapters/msgplatforms/telegram/history")
  const store = new TelegramHistory(dir, "801")
  try {
    const source = { chatId: "supergroup:6100", threadId: "topic:7", id: "73", sequence: 73, timestamp: 970000,
      speaker: "Ari", speakerKey: "author-key", speakerName: "Ari", text: "original evidence", fromSelf: false, isDirect: false,
      mentionsSelf: false, historical: false }
    assert.equal(store.remember(source, "711"), "original")
    const root = { ...source, id: "74", sequence: 74, text: "root" }
    const frozen = store.select(root, { limit: 1 }, new Set(["711"]))
    assert.deepEqual(frozen.messages.map(message => message.text), ["original evidence"])
    store.invalidateOriginal(source, "711")
    assert.equal(store.hasOriginal(source, "711"), false)
    assert.equal(store.remember(source, "711"), undefined)
    assert.deepEqual(store.select(root, { limit: 1 }, new Set(["711"])).messages, [])
    assert.deepEqual(frozen.messages.map(message => message.text), ["original evidence"])
    const pending = { ...source, id: "76", text: "provisional DM" }
    assert.equal(store.remember(pending, "711", false, true), "pending")
    store.invalidateOriginal(pending, "711")
    store.recordDirect(pending, "711")
    assert.equal(store.hasOriginal(pending, "711"), false)
  } finally { store.close() }
})

test("persisted replay and unknown edit after listener relink never open bodies or reseed withdrawn history", { timeout: 8000 }, async () => {
  const first = wire(), seen = []
  await using(first, first.driver.run(message => seen.push(message)), async () => {
    await first.push(91, "known body")
    await first.pushEdit(91, "withdrawn", { pts: 11 })
    assert.deepEqual(seen.map(message => message.revision?.sequence ?? 0), [0, 11])
  })
  const reopened = wire(first.stateDir), reopenedSeen = [], opened = []
  await using(reopened, reopened.driver.run(message => reopenedSeen.push(message)), async () => {
    await reopened.push(91, "stale replay", { bodyTrap: () => { opened.push("replay"); throw Error("replay body opened") } })
    await reopened.pushEdit(91, "unknown edit", { pts: 12, bodyTrap: () => { opened.push("unknown edit"); throw Error("unknown edit body opened") } })
    await tick()
    assert.deepEqual(opened, []); assert.deepEqual(reopenedSeen, [])
  })
  const { DatabaseSync } = await import("node:sqlite")
  const { readdirSync } = await import("node:fs")
  const accountDir = join(first.stateDir, "telegram-account-default")
  const db = new DatabaseSync(join(accountDir, readdirSync(accountDir).find(name => name.endsWith(".sqlite"))))
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE peer='supergroup:6100' AND id=91").get().n, 1) }
  finally { db.close() }
})

for (const direct of [false, true]) test(`superseding the ${direct ? "DM" : "group"} history ROOT preserves that exact frozen read but revokes its writes`, { timeout: 8000 }, async t => {
  const w = wire(), seen = [], chat = direct ? "user:711" : "supergroup:6100"
  const driver = direct ? w.driver.withSelection({ account: "telegram:user:801", chats: [{ kind: "direct", id: chat }] }) : w.driver
  const options = direct ? { to: user(711), header: null } : {}
  await using(w, driver.run(message => seen.push(message), undefined, () => false), async () => {
    await w.push(10, "earlier evidence", { ...options, date: 900 })
    const evidence = seen[0]
    if (direct) {
      assert.equal(event(w, 10, chat).role, "pending")
      await assert.rejects(Effect.runPromise(driver.recordDirectOriginal({ ...evidence, text: "forged body" })))
      await assert.rejects(Effect.runPromise(driver.recordDirectOriginal({ ...evidence, speakerKey: "foreign-author" })))
      await Effect.runPromise(driver.recordDirectOriginal(evidence))
      assert.equal(event(w, 10, chat).body, "earlier evidence")
      assert.equal(event(w, 10, chat).author, "711")
    }
    await w.push(20, "frozen root", options)
    const root = seen.find(message => message.id === "20")
    const binding = [root.id, root.timestamp, root.sequence, root.replyToId, root.threadId]
    await w.push(30, "after root cutoff", { ...options, date: 971 })
    assert.deepEqual((await Effect.runPromise(driver.history(root, { limit: 1 }))).messages.map(message => message.id), ["10"])
    await w.pushEdit(20, "edited root", { ...options, pts: 11 })
    assert.equal(event(w, 20, chat).role, "edited")
    assert.equal(event(w, 20, chat).body, null)
    assert.deepEqual((await Effect.runPromise(driver.history(root, { limit: 1 }))).messages.map(message => message.id), ["10"])
    assert.deepEqual([root.id, root.timestamp, root.sequence, root.replyToId, root.threadId], binding)
    await assert.rejects(Effect.runPromise(driver.reply(root, "stale write")))
    if (direct) await assert.rejects(Effect.runPromise(driver.recordDirectOriginal(root)))
    assert.equal(w.sent.length, 0)
    await w.pushEdit(10, "withdraw evidence", { ...options, date: 900, pts: 12 })
    const page = await Effect.runPromise(driver.history(root, { limit: 1 }))
    assert.deepEqual(page.messages, [])
    assert.equal(event(w, 10, chat).body, null)
    await w.push(10, "stale replay", { ...options, date: 900, bodyTrap: () => { throw Error("withdrawn replay opened") } })
    assert.deepEqual((await Effect.runPromise(driver.history(root, { limit: 1 }))).messages, [])
  }, t)
})

for (const direct of [false, true]) for (const phase of ["planner", "answer"]) test(`protected ${direct ? "DM" : "group"} edit interrupts exactly one active ${phase} and withdraws SQL`, { timeout: 8000 }, async t => {
  const w = wire(), entered = Promise.withResolvers(), stopped = Promise.withResolvers()
  const chat = direct ? "user:711" : "supergroup:6100", options = direct ? { to: user(711), header: null } : {}
  const driver = direct ? w.driver.withSelection({ account: "telegram:user:801", chats: [{ kind: "direct", id: chat }] }) : w.driver
  let interruptions = 0, reads = 0, plans = 0, answers = 0
  const never = () => Effect.sync(() => entered.resolve()).pipe(Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Effect.sync(() => { interruptions++; stopped.resolve() })))
  const provider = { planIntent: () => { plans++; return phase === "planner" ? never() : Effect.succeed({ kind: "chat", window: null, text: null }) },
    answerGeneral: () => { answers++; return never() }, summarize: () => Effect.die("unexpected") }
  await using(w, runBot(driver, provider, { botName: "Kordon", allowedDirectChats: direct ? [chat] : [] }), async () => {
    await w.push(100, direct ? "request" : "@Kordon request", options)
    await entered.promise
    if (direct && phase === "answer") assert.equal(event(w, 100, chat).body, "request", "positive: actual host promoted the DM before answering")
    await w.pushEdit(100, "protected", { ...options, pts: 11, extra: direct ? { ttlPeriod: 30 } : { noforwards: true },
      bodyTrap: () => { reads++; throw Error("protected text opened") } })
    await stopped.promise
    assert.equal(interruptions, 1); assert.equal(reads, 0); assert.equal(w.sent.length, 0)
    const row = event(w, 100, chat)
    assert.equal(row.body, null)
    assert.notEqual(row.role, "original"); assert.notEqual(row.role, "pending")
    assert.equal(plans, 1); assert.equal(answers, phase === "answer" ? 1 : 0)
  }, t)
})

test("rejected edit headers neither withdraw evidence nor advance authority before a lower-PTS native answer", { timeout: 8000 }, async t => {
  const w = wire(), seen = [], plans = []
  const driver = { ...w.driver, run: (emit, tracked, addressed) => w.driver.run(message => { seen.push(message); emit(message) }, tracked, addressed) }
  const provider = { planIntent: text => { plans.push(text); return Effect.succeed({ kind: "chat", window: null, text: null }) },
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "Authorized." }), summarize: () => Effect.die("unexpected") }
  await using(w, runBot(driver, provider, { botName: "Kordon" }), async () => {
    await w.push(110, "ordinary source evidence")
    let reads = 0
    const trap = () => { reads++; throw Error("rejected edit body opened") }
    const cases = [
      { author: 712 }, { header: topic(8) }, { to: small, header: null }, { missed: true }, { extra: { out: true } },
      { extra: { post: true } }, { extra: { viaBotId: 99 } },
      { MessageType: Api.MessageService, extra: { action: new Api.MessageActionEmpty() } },
      { senderEntity: new Api.User({ id: 711n, bot: true }) },
      { senderEntity: new Api.User({ id: 712n }) },
      { peerEntity: new Api.Channel({ id: 9999n, megagroup: true }) }
    ]
    for (const [i, rejected] of cases.entries()) {
      await w.pushEdit(110, "forbidden", { ...rejected, pts: 30 + i, bodyTrap: trap })
      assert.equal(event(w, 110).role, "original")
      assert.equal(event(w, 110).body, "ordinary source evidence")
      assert.equal(seen.length, 1); assert.equal(plans.length, 0); assert.equal(w.sent.length, 0)
    }
    assert.equal(reads, 0)
    let positiveReads = 0
    await w.pushEdit(110, "@Kordon okay", { pts: 11, bodyTrap: () => { positiveReads++; return "@Kordon okay" } })
    assert.equal((await sent(w, 1)).params.message, "🤖 Authorized.")
    assert.deepEqual(plans, ["okay"]); assert.ok(positiveReads > 0)
    assert.equal(event(w, 110).role, "edited")
  }, t)
})

test("mid-edit native delivery really completes its Effect, native-ID callback and sent SQL; stale continuation stays inert", { timeout: 8000 }, async t => {
  const w = wire(), entered = Promise.withResolvers(), release = Promise.withResolvers(), acknowledged = Promise.withResolvers()
  const baseSend = w.client.sendMessage.bind(w.client), ids = [], questions = [], contexts = []
  w.client.sendMessage = async (target, params) => { if (params.replyTo === 120) { entered.resolve(); await release.promise } return baseSend(target, params) }
  const driver = { ...w.driver, reply: (request, text, onId, onReceipt) => w.driver.reply(request, text, id => {
    ids.push([request.id, id]); onId?.(id)
  }, onReceipt).pipe(Effect.tap(() => Effect.sync(() => { if (request.id === "120") acknowledged.resolve() })),
    Effect.tapError(error => Effect.sync(() => acknowledged.reject(error)))) }
  const provider = { planIntent: text => { questions.push(text); return Effect.succeed({ kind: "chat", window: null, text: null }) },
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "Native reply." }), summarize: () => Effect.die("unexpected"),
    planFollowUp: input => { contexts.push(input.dialogue.turns.map(turn => turn.utterance)); return Effect.succeed({ kind: "context", answer: "Valid continuation." }) },
    verifyFollowUp: () => Effect.succeed(true) }
  t.after(() => release.resolve())
  await using(w, runBot(driver, provider, { botName: "Kordon" }), async () => {
    await w.push(120, "@Kordon old request")
    await entered.promise
    await w.pushEdit(120, "", { pts: 11 })
    release.resolve(); await acknowledged.promise
    assert.deepEqual(ids, [["120", String(w.sent[0].id)]])
    assert.equal(event(w, w.sent[0].id).role, "sent")
    await w.push(121, "stale continuation", { header: topic(7, w.sent[0].id) })
    await w.push(122, "@Kordon current request")
    const current = await sent(w, 2)
    await w.push(123, "follow current", { header: topic(7, current.id) })
    assert.equal((await sent(w, 3)).params.message, "🤖 Valid continuation.")
    assert.deepEqual(questions, ["old request", "current request", "follow current"])
    assert.deepEqual(contexts, [["@Kordon current request"]])
  }, t)
})

test("SDK disconnect revokes issued original AND edit receipts before a clean persisted relink", { timeout: 8000 }, async t => {
  const w = wire(), seen = [], rejected = Promise.withResolvers()
  const stop = new AbortController()
  const running = Effect.runPromise(w.driver.run(message => seen.push(message)), { signal: AbortSignal.any([stop.signal, t.signal]) })
  const settled = running.then(() => rejected.reject(Error("disconnect must fail the listener")), error => rejected.resolve(error))
  t.after(async () => { stop.abort(); await settled })
  await w.attached; await tick()
  await w.push(130, "original")
  await w.pushEdit(130, "revision", { pts: 11 })
  const [original, revision] = seen
  assert.ok(original); assert.ok(revision.revision)
  const { UpdateConnectionState } = require("teleproto/network")
  await w.client.updates.dispatch(new UpdateConnectionState(UpdateConnectionState.disconnected))
  await rejected.promise; await settled
  assert.equal(w.subscriptions(), 0); assert.equal(w.destroyed(), 1)
  for (const request of [original, revision]) {
    await assert.rejects(Effect.runPromise(w.driver.history(request, { limit: 1 })))
    await assert.rejects(Effect.runPromise(w.driver.reply(request, "expired")))
    await assert.rejects(Effect.runPromise(w.driver.recordDirectOriginal(request)))
    assert.equal(w.driver.memoryIdentity(request), undefined)
  }
  const reopened = wire(w.stateDir), fresh = []
  await using(reopened, reopened.driver.run(message => fresh.push(message)), async () => {
    await reopened.push(130, "replay", { bodyTrap: () => { throw Error("persisted body opened") } })
    await reopened.pushEdit(130, "unknown", { pts: 12, bodyTrap: () => { throw Error("old-session edit opened") } })
    assert.deepEqual(fresh, [])
    assert.equal(event(reopened, 130).role, "edited")
    assert.equal(event(reopened, 130).body, null)
  }, t)
  assert.equal(reopened.subscriptions(), 0); assert.equal(reopened.destroyed(), 1)
})

test("receipt identity is native, not a label; time bounds are exclusive and forged/expired receipts fail", { timeout: 8000 }, async () => {
  const w = wire(), seen = []
  await using(w, w.driver.run(m => seen.push(m)), async () => {
    await w.push(40, "First.", { date: 500 }); await w.push(41, "Second.", { date: 501, author: 712 }); await w.push(42, "Cutoff.", { date: 502 }); await w.push(43, "request", { date: 504 })
    const [a, b,, root] = seen; assert.equal(a.speaker, b.speaker); assert.notEqual(a.speakerKey, b.speakerKey)
    assert.deepEqual(w.driver.memoryIdentity(a), { namespace: "telegram:user:801", author: "user:711" }); assert.notDeepEqual(w.driver.memoryIdentity(a), w.driver.memoryIdentity(b))
    assert.equal(w.driver.memoryIdentity({ ...a }), undefined)
    const page = await Effect.runPromise(w.driver.history(root, { limit: 1, since: 500000, until: 502000 }))
    assert.deepEqual(page.messages.map(m => m.id), ["41"]); assert.equal(page.complete, false)
    await assert.rejects(Effect.runPromise(w.driver.reply({ ...a }, "no"))); assert.deepEqual(w.sent, [])
  }); await assert.rejects(Effect.runPromise(w.driver.reply(seen[0], "no"))); assert.equal(w.driver.memoryIdentity(seen[0]), undefined)
})

test("one authenticated sender spends the same allowance across rooms, another sender with the same label does not", { timeout: 8000 }, async () => {
  const w = wire(), plans = []
  const provider = { summarize: () => Effect.die("unexpected"), planIntent: utterance => { plans.push(utterance); return Effect.succeed({ kind: "chat", window: null, text: null }) }, answerGeneral: () => Effect.succeed({ status: "answered", answer: "Hi." }) }
  await using(w, runBot(w.driver, provider, { botName: "Kordon", defaultLanguage: "en", rateLimit: { userRequests: 1 } }), async () => {
    await w.push(40, "@Kordon hi"); await sent(w, 1)
    await w.push(41, "@Kordon hi", { to: small, header: null }); assert.match((await sent(w, 2)).params.message, /limit/u)
    await w.push(42, "@Kordon hi", { header: topic(8) }); await w.push(43, "@Kordon hi", { author: 712 }); assert.equal((await sent(w, 3)).params.message, "🤖 Hi.")
    assert.deepEqual(plans, ["hi", "hi"])
  })
})

test("explicit notes use the actual account, room, topic and author, even when two users have the same display name", { timeout: 8000 }, async () => {
  const { makeSqliteMemory } = await load("adapters/storage/sqlite-note-store")
  const dir = await mkdtemp(join(tmpdir(), "chat-lasso-notes-")), memory = makeSqliteMemory(dir), w = wire()
  const note = "red kite", scope = { namespace: "telegram:user:801", chatId: "supergroup:6100", threadId: "topic:7" }
  const plans = { "please remember red kite": "remember", "please forget red kite": "forget", "which note did we save?": "recall" }
  const provider = { summarize: () => Effect.die("unexpected summary"), planIntent: text => Effect.succeed({ kind: plans[text], window: null, text: plans[text] === "recall" ? null : note }), pickMemories: () => Effect.succeed([1]) }
  try { await using(w, runBot(w.driver, provider, { botName: "Kordon", memory }), async () => {
    await w.push(60, "@Kordon please remember red kite"); await sent(w, 1)
    await w.push(61, "@Kordon please forget red kite", { author: 712 }); await sent(w, 2)
    assert.deepEqual(await Effect.runPromise(memory.list(scope)), [{ text: note, savedByLabel: "Ari" }])
    await w.push(62, "@Kordon which note did we save?", { header: topic(8) }); assert(!((await sent(w, 3)).params.message.includes(note)))
    await w.push(63, "@Kordon which note did we save?", { author: 712 }); assert.equal((await sent(w, 4)).params.message, "🤖 • red kite (saved by Ari)")
    await w.push(64, "@Kordon please forget red kite"); await sent(w, 5)
    assert.deepEqual(await Effect.runPromise(memory.list(scope)), [])
  }) } finally { await rm(dir, { recursive: true, force: true }) }
})

test("mentionless direct notes and scope requests never enter evidence; ordinary direct conversation can", async () => {
  const w = wire(), dm = w.driver.withSelection({account:"telegram:user:801",chats:[{kind:"direct",id:"user:711"}]})
  const { makeSqliteMemory } = await load("adapters/storage/sqlite-note-store"), memory = makeSqliteMemory(join(w.stateDir,"notes"))
  const provider = { planIntent: q => Effect.succeed(q.startsWith("remember") ? {kind:"remember",text:"blue ink",window:null} : q==="recap" ? {kind:"summary",text:null,window:"3"} : {kind:"chat",text:null,window:null}),
    answerGeneral:()=>Effect.succeed({status:"answered",answer:"Hello."}), summarize:input=>Effect.sync(()=>{
      assert.deepEqual(JSON.parse(input).map(row=>row.text),["Good morning."]); return {events:["A morning greeting."],participants:[],discussions:[]}
    }) }
  await using(w,runBot(dm,provider,{botName:"Kordon",allowedDirectChats:["user:711"],memory}),async()=>{
    for (const [i,text] of ["Good morning.","remember blue ink","recap"].entries()) {
      await w.push(10+i,text,{to:user(711),from:user(711),header:null}); await sent(w,i+1)
    }
  })
  assert.deepEqual(await Effect.runPromise(memory.list({namespace:"telegram:user:801",chatId:"user:711",threadId:"user:711"})),[{text:"blue ink",savedByLabel:"Ari"}])
  const dir=join(w.stateDir,"telegram-account-default"), {readdir}=await import("node:fs/promises"),{DatabaseSync}=await import("node:sqlite")
  const db=new DatabaseSync(join(dir,(await readdir(dir)).find(n=>n.endsWith(".sqlite"))),{readOnly:true})
  try { assert.deepEqual(db.prepare("SELECT body FROM events WHERE body IS NOT NULL").all().map(row=>row.body),["Good morning."]) } finally { db.close() }
})

test("chunked native send preserves all text and publishes only the last confirmed ID; a failed/wrong-room send cannot register it", async () => {
  const original = new Api.Message({ id: 88, date: 800, peerId: peer, replyTo: topic(7), message: "question" })
  const target = { chatId: "supergroup:6100", threadId: "topic:7", id: "88", text: "question" }
  const text = "a".repeat(4095) + "🧶" + "b".repeat(20), parts = [], ids = []
  await Effect.runPromise(sendReply(original, async (p, params) => { assert.equal(p, peer); parts.push(params.message); return new Api.Message({ id: 100 + parts.length, peerId: p, date: 804, out: true }) }, text, target, id => ids.push(id)))
  assert.equal(parts.map(p => { assert(p.startsWith("🤖 ")); return p.slice(3) }).join(""), text); assert(parts.every(p => p.length <= 4096 && p.isWellFormed())); assert.deepEqual(ids, ["102"])
  for (const fail of [async () => { throw Error("native details") }, async () => new Api.Message({ id: 103, peerId: small, date: 804 }),
    async () => new Api.Message({ id: 103, peerId: peer, replyTo: topic(9, 88), date: 804, out: true })]) {
    await assert.rejects(Effect.runPromise(sendReply(original, fail, "text", target, id => ids.push(id))))
  } assert.deepEqual(ids, ["102"])
})

test("phone setup persists one verified user session; a new driver reopens it for metadata-only group listing", {timeout: 10000}, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "chat-lasso-telegram-setup-")); stateDirs.add(stateDir)
  const env = envFor(stateDir), calls = [], attached = Promise.withResolvers(); let lastClient
  const prompts = {
    phoneNumber: async () => "+15550001111", phoneCode: async fromApp => { calls.push(["code", fromApp]); return "12345" },
    password: async hint => { calls.push(["password", hint]); return "private password" },
    emailAddress: async () => "private@example.test", emailVerification: async () => "67890", onError: async () => false
  }
  const clientFor = (_auth, session) => {
    calls.push(["session", session])
    const client = new TelegramClient(new sessions.StringSession(""), 77, env.TELEGRAM_API_HASH, { baseLogger: new Logger("none") })
    client.start = async params => { await params.phoneNumber(); await params.phoneCode(true); await params.password("hint"); await params.emailAddress(); await params.emailVerification({}); }
    client.getMe = async () => new Api.User({ id: 801n, bot: false, firstName: "Fixture" })
    client.connect = async () => true; client.isUserAuthorized = async () => true
    client.session.save = () => "persisted-user-session"
    const registered = [], originalOn = client.updates.on.bind(client.updates)
    client.updates.on = (target, handler) => { registered.push(target); const off = originalOn(target, handler); if (Array.isArray(target)) attached.resolve(); return off }
    client.iterDialogs = async function* () {
      yield { entity: new Api.Chat({ id: 64n, title: "Alpha", left: false }) }
      yield { entity: new Api.Channel({ id: 64n, title: "Beta", megagroup: true, broadcast: false, left: false }) }
      yield { entity: new Api.Channel({ id: 65n, title: "News", megagroup: false, broadcast: true }) }
      yield { entity: new Api.ChatForbidden({ id: 66n, title: "Forbidden" }) }
      yield { entity: new Api.User({ id: 712n, firstName: "Direct" }) }
      yield { entity: new Api.User({ id: 777000n, firstName: "Notifications" }) }
      yield { entity: new Api.Chat({ id: 68n, title: "Migrated", migratedTo: new Api.InputChannel({ channelId: 99n, accessHash: 1n }) }) }
      yield { entity: new Api.User({ id: 713n, firstName: "Bot", bot: true }) }
      yield { entity: new Api.User({ id: 714n, firstName: "Deleted", deleted: true }) }
      yield { entity: new Api.User({ id: 801n, firstName: "Self" }) }
      yield { message: { message: "PRIVATE BODY" }, entity: new Api.Chat({ id: 67n, title: "Left", left: true }) }
    }
    client.destroy = async () => {}
    client.registered = registered
    lastClient = client
    return client
  }
  const setupDriver = makeTelegramDriver(env, undefined, clientFor, () => prompts)
  await Effect.runPromise(setupDriver.setup)
  const profilePath = join(stateDir, "telegram-account-default", "session.json")
  const { stat, readFile } = await import("node:fs/promises")
  assert.equal((await stat(profilePath)).mode & 0o777, 0o600)
  const saved = JSON.parse(await readFile(profilePath, "utf8")); assert.deepEqual(saved, { accountId: "801", session: "persisted-user-session" })
  const before = calls.length
  const reopened = makeTelegramDriver(env, undefined, clientFor, () => assert.fail("must not prompt again"))
  assert.deepEqual(await Effect.runPromise(reopened.listChats), [{ id: "chat:64", name: "Alpha" }, { id: "supergroup:64", name: "Beta" }])
  const inventory = await Effect.runPromise(reopened.discoverChats)
  assert.equal(inventory.account, "telegram:user:801")
  assert.equal(inventory.groupAuthor.accepts("631"), true)
  assert.equal(inventory.groupAuthor.accepts("777000"), false)
  assert.equal(inventory.chats.some(c => ["chat:68", "user:777000"].includes(c.id)), false)
  assert(inventory.chats.some(chat => chat.id === "user:712" && chat.kind === "direct" && chat.name === "Direct"))
  assert.deepEqual(calls.slice(before), [["session", "persisted-user-session"], ["session", "persisted-user-session"]])
  assert.equal(JSON.stringify(calls).includes("private password"), false)
  const activeCalls = calls.length, activeDriver = makeTelegramDriver(env, undefined, clientFor).withSelection(groups)
  const stop = new AbortController(), live = Effect.runPromise(activeDriver.run(() => {}), { signal: stop.signal })
  await Promise.race([attached.promise, live.then(() => assert.fail("listener ended before subscribing"))])
  stop.abort(); await assert.rejects(live)
  assert.deepEqual(calls.slice(activeCalls), [["session", "persisted-user-session"]])
  assert.deepEqual(lastClient.registered, ["connectionState", ["newMessage", "newChannelMessage"], ["editMessage", "editChannelMessage"]])
  const denied = makeTelegramDriver({ ...env, TELEGRAM_ALLOWED_GROUPS: '{"chat:64":["711"]}' }, () => Effect.die("connected despite no selection"))
  for (const effect of [denied.run(() => {}), denied.listenOnly(() => {})])
    await assert.rejects(Effect.runPromise(effect), /--list-chats/u)
  const missing = makeTelegramDriver({ ...env, CHAT_SUMMARIZER_STATE_DIR: join(stateDir, "missing") }, undefined, clientFor)
  await assert.rejects(Effect.runPromise(missing.listChats), /--setup/u)
  const badDir = mkdtempSync(join(tmpdir(), "chat-lasso-telegram-rejected-")); stateDirs.add(badDir)
  const rejected = makeTelegramDriver(envFor(badDir), undefined, (api, session) => {
    const client = clientFor(api, session); client.getMe = async () => new Api.User({ id: 801n, bot: true }); return client
  }, () => prompts)
  await assert.rejects(Effect.runPromise(rejected.setup), /authentication failed/u)
  await assert.rejects(readFile(join(badDir, "telegram-account-default", "session.json")), { code: "ENOENT" })
})

test("account-bound selection admits only its exact human DM and group authors, and delivers to that native peer", { timeout: 8000 }, async () => {
  const w = wire(), plans = [], selected = w.driver.withSelection({ account: "telegram:user:801", chats: [
    { kind: "direct", id: "user:711" }, { kind: "group", id: "supergroup:6100", authors: ["711"] }
  ] })
  const provider = { planIntent: text => { plans.push(text); return Effect.succeed({ kind: "chat", window: null, text: null }) },
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "Private reply." }), summarize: () => Effect.die("unexpected") }
  await using(w, runBot(selected, provider, { botName: "Kordon", defaultLanguage: "en", allowedDirectChats: ["user:711"] }), async () => {
    await w.push(70, "@Kordon unauthorized", { to: user(712), from: user(712), header: null })
    await w.push(71, "@Kordon self", { to: user(801), from: user(801), header: null })
    await w.push(72, "@Kordon forged sender", { to: user(711), from: user(712), header: null })
    await w.push(73, "@Kordon protected", { to: user(711), from: user(711), header: null, extra: { noforwards: true } })
    await w.push(74, "@Kordon selected DM", { to: user(711), from: user(711), header: null })
    const response = await sent(w, 1)
    assert.equal(response.target.className, "PeerUser"); assert.equal(response.target.userId, 711n)
    assert.equal(response.params.replyTo, 74); assert.equal(response.params.message, "🤖 Private reply.")
    await w.push(75, "@Kordon selected group", { author: 711 })
    const groupReply = await sent(w, 2)
    assert.equal(groupReply.target.className, "PeerChannel"); assert.equal(groupReply.params.replyTo, 75)
    await w.push(76, "@Kordon unauthorized author", { author: 712 })
    await w.push(77, "@Kordon unselected group", { to: peer, header: topic(7) })
    assert.deepEqual(plans, ["selected DM", "selected group"])
  })
  const missingSenderWire = wire(), missingSenderDriver = missingSenderWire.driver.withSelection({ account: "telegram:user:801", chats: [{ kind: "direct", id: "user:711" }] }), missingSenderSeen = []
  await using(missingSenderWire, missingSenderDriver.run(message => missingSenderSeen.push(message)), async () => {
    await missingSenderWire.push(78, "@Kordon native private peer", { to: user(711), from: null, header: null })
    assert.deepEqual(missingSenderSeen.map(message => message.chatId), ["user:711"])
  })
  const emptyWire = wire(), empty = emptyWire.driver.withSelection({ account: "telegram:user:801", chats: [] }), emptySeen = []
  await assert.rejects(Effect.runPromise(empty.run(message => emptySeen.push(message))), /explicit list/u)
  assert.deepEqual(emptySeen, [])
  const mismatch = wire().driver.withSelection({ account: "telegram:user:802", chats: [{ kind: "direct", id: "user:711" }] })
  await assert.rejects(Effect.runPromise(mismatch.run(() => {})), /different account/u)
})

test("only valid app credentials and exact nonempty group/author grants are accepted", async () => {
  assert.deepEqual(await Effect.runPromise(credentials({ TELEGRAM_API_ID: "77", TELEGRAM_API_HASH: "f".repeat(32), TELEGRAM_BOT_TOKEN: "ignored" })), { apiId: 77, apiHash: "f".repeat(32) })
  for (const invalid of [{ TELEGRAM_API_ID: "0", TELEGRAM_API_HASH: "f".repeat(32) }, { TELEGRAM_API_ID: "2147483648", TELEGRAM_API_HASH: "f".repeat(32) }, { TELEGRAM_API_ID: "77", TELEGRAM_API_HASH: "secret" }])
    await assert.rejects(Effect.runPromise(credentials(invalid)), /TELEGRAM_API_ID/)
  for (const [id,authors] of [["*",["711"]], ["711",["711"]], ["chat:1",["*"]], ["chat:1",[]], ["chat:1",[711]], ["chat:1",["9999999999999999999"]]])
    assert.throws(() => selectionGrants({account:"telegram:user:801",chats:[{kind:"group",id,authors}]}), /invalid chat or sender grant/)
})
