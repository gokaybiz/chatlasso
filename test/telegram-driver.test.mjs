// Real Teleproto update dispatch and production runBot. Only network I/O and model decisions are fixtures.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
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

function wire() {
  const stateDir = mkdtempSync(join(tmpdir(), "chat-lasso-telegram-test-")); stateDirs.add(stateDir)
  const profileDir = join(stateDir, "telegram-account-default"); mkdirSync(profileDir, { mode: 0o700 }); chmodSync(profileDir, 0o700)
  writeFileSync(join(profileDir, "session.json"), JSON.stringify({ accountId: "801", session: "fixture-session" }), { mode: 0o600 })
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
  client.updates.on = (...args) => { const off = on(...args); attached.resolve(); return off }
  let next = 400
  client.sendMessage = async (target, params) => {
    const msg = new Api.Message({ id: ++next, peerId: target, message: params.message, out: true, date: 980 })
    sent.push({ target, params, id: msg.id }); return msg
  }
  const driver = makeTelegramDriver(env, makeTeleprotoTransport(() => client)).withSelection(groups)
  async function push(id, text, { author = 711, to = peer, header = topic(7), date = 970, missed = false, broadcast = false,
    extra = {}, from = user(author), kind } = {}) {
    const message = new Api.Message({ id, date, message: text, peerId: to, fromId: from, replyTo: header, ...extra })
    const Type = kind ?? (to.className === "PeerChannel" ? Api.UpdateNewChannelMessage : Api.UpdateNewMessage)
    const update = new Type({ message, pts: 2, ptsCount: 1 }); if (missed) Object.defineProperty(update, "missed", { value: true })
    const entities = new Map([[String(author), new Api.User({ id: BigInt(author), accessHash: 1n, firstName: "Ari" })]])
    if (to.className === "PeerChannel") entities.set(utils.getPeerId(to), new Api.Channel({ id: to.channelId, accessHash: 2n, title: "Fixture room", forum: !broadcast, megagroup: !broadcast, broadcast }))
    await client.updates.dispatch(update, entities)
  }
  return { stateDir, client, driver, push, sent, attached: attached.promise }
}
async function using(w, program, exercise) {
  const stop = new AbortController(), done = Effect.runPromise(program, { signal: stop.signal })
  try { await Promise.race([w.attached, done.then(() => { throw Error("unexpected finite feed") })]); await tick(); await exercise() }
  finally { stop.abort(); await done.catch(() => {}) }
}
async function sent(w, n) {
  // Wait for the scoped job, not just updates.dispatch completing the synchronous native callback.
  for (let i = 0; i < 2000 && w.sent.length < n; i++) await tick()
  assert.equal(w.sent.length, n); await tick(); return w.sent[n - 1]
}

test("real SDK dispatch → admission → host-only scope → anchored account history → native topic reply", { timeout: 8000 }, async () => {
  const w = wire(), plans = [], reads = [], transcripts = []
  const driver = { ...w.driver, history: (root, q) => w.driver.history(root, q).pipe(Effect.tap(page => Effect.sync(() => reads.push({ root: root.id, page })))) }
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
    assert.equal(reads.length, 0); assert.deepEqual(plans, ["talk"])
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
  })
})

test("a private Telegram scope reply needs the delivered parent in the same DM and never becomes summary evidence", { timeout: 8000 }, async () => {
  const w = wire(), peers = [711, 712], chats = peers.map(id => ({ kind: "direct", id: `user:${id}` }))
  const selected = w.driver.withSelection({ account: "telegram:user:801", chats }), reads = [], inputs = []
  const driver = { ...selected, history: (root, q) => selected.history(root, q).pipe(Effect.tap(page => Effect.sync(() => {
    reads.push({ root: root.id, ids: page.messages.map(m => m.id), complete: page.complete })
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
    assert.deepEqual(await Effect.runPromise(memory.list(scope)), [note])
    await w.push(62, "@Kordon which note did we save?", { header: topic(8) }); assert(!((await sent(w, 3)).params.message.includes(note)))
    await w.push(63, "@Kordon which note did we save?", { author: 712 }); assert.equal((await sent(w, 4)).params.message, "🤖 • red kite")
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
  assert.deepEqual(await Effect.runPromise(memory.list({namespace:"telegram:user:801",chatId:"user:711",threadId:"user:711"})),["blue ink"])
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
  assert.deepEqual(lastClient.registered, ["connectionState", ["newMessage", "newChannelMessage"]])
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
