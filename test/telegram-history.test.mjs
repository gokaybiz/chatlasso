// The child modes intentionally run in separate OS processes with a fake HOME and a blocked network.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"

const compiled = process.env.CHAT_TEST_TELEGRAM_DIST, base = compiled ?? new URL("../src/", import.meta.url)
const require = createRequire(base)
const { Effect } = await import(pathToFileURL(require.resolve("effect")))
const load = path => import(new URL(path + (compiled ? ".js" : ".ts"), base))
const { makeTelegramDriver } = await load("adapters/msgplatforms/telegram/index")
const { runBot } = await load("core/bot")
const { makeSqliteMemory } = await load("adapters/storage/sqlite-note-store")
const { Api, TelegramClient, Logger, sessions, utils } = require("teleproto")
const exec = promisify(execFile)

async function fixture(mode, root) {
  let sockets = 0, destroyed = 0, foreignBodies = 0, activeAccount = mode === "new-account" ? 802 : 801
  Socket.prototype.connect = () => { sockets++; throw Error("offline fixture") }
  // Fire the production read deadline deterministically, without waiting ten wall-clock seconds.
  const deadline = new AbortController(), timeout = AbortSignal.timeout.bind(AbortSignal)
  if (mode === "deadline") AbortSignal.timeout = ms => ms === 10_000 ? deadline.signal : timeout(ms)
  const peer = new Api.PeerChannel({ channelId: 6100n }), dm = new Api.PeerUser({ userId: 711n })
  const who = n => new Api.PeerUser({ userId: BigInt(n) })
  // Same ID but a changed phone and username across starts; two users can have identical display names.
  const actors = [711, 712, 799].map(id => new Api.User({ id: BigInt(id), accessHash: BigInt(id), firstName: "Ari",
    phone: mode === "cache" ? "5550003" : "5550002", username: mode === "cache" ? "new_label" : "old_label" }))
  const forum = new Api.Channel({ id: 6100n, accessHash: 21n, title: "Test", forum: true, megagroup: true })
  const entities = new Map([...actors, forum].map(p => [utils.getPeerId(p), p]))
  const header = (top, parent = top) => new Api.MessageReplyHeader({ forumTopic: true, replyToTopId: top, replyToMsgId: parent })
  const native = (id, text, opts = {}) => new Api.Message({ id, date: 100, message: text, peerId: peer, fromId: who(711), replyTo: header(7), ...opts })
  const trap = m => Object.defineProperty(m, "message", { get() { foreignBodies++; return "not evidence" } })
  const source = mode === "wire" || mode === "mismatch" || mode === "interrupt" ? new Map([
    [711, [trap(native(59, "", { replyTo: header(8) })), trap(native(58, "", { fromId: who(799) })),
      native(57, "/not evidence"), native(56, "A latest"), native(55, "A earlier"), native(54, "edited", { editDate: 103 }),
      native(53, "A older", { date: 99 }), native(49, "Too old", { date: 98 })]],
    [712, [native(58, "B latest", { fromId: who(712) }), native(52, "B earlier", { fromId: who(712), date: 99 })]]
  ]) : new Map()
  const traces = [], result = [], pages = [], plans = [], sends = [], calls = [], attached = Promise.withResolvers()
  const gate = Promise.withResolvers(), release = Promise.withResolvers()
  const client = new TelegramClient(new sessions.StringSession(""), 77, "f".repeat(32), { baseLogger: new Logger("none"), catchUp: false })
  client._entityCache.add([...actors, forum])
  client.connect = async () => true; client.isUserAuthorized = async () => true
  client.getMe = async () => new Api.User({ id: BigInt(activeAccount), self: true, phone: mode === "cache" || mode === "new-account" ? "5550099" : "5550001", username: mode === "seed" ? "previous" : "renamed" })
  client.destroy = async () => { destroyed++ }
  client.iterDialogs = async function*() { throw Error("no discovery in active history") }
  client.invoke = async req => {
    calls.push(req.className)
    assert(req instanceof Api.messages.Search)
    // Keep the *serialized* MTProto request in the assertion, not only the iterMessages options.
    const wire = req.getBytes()
    assert.equal(wire.readUInt32LE(), req.CONSTRUCTOR_ID >>> 0)
    assert(wire.includes(req.peer.getBytes()))
    if (mode === "all") assert.equal(req.fromId,undefined); else assert(wire.includes(req.fromId.getBytes()))
    const author = req.fromId ? Number(req.fromId.userId) : null
    traces.push([req.peer.className, String(req.peer.channelId ?? req.peer.userId), author, req.topMsgId ?? null, req.offsetId, req.limit, req.maxDate])
    if (mode === "all") return new Api.messages.Messages({ users:actors, chats:[forum], topics:[], messages:[
      native(57,"The lantern is here.",{fromId:who(799)}),native(52,"The kettle is here.",{fromId:who(712)})] })
    if (mode === "unavailable") throw Error("offline remote unavailable")
    if (mode === "dm-wire") return new Api.messages.Messages({ users: actors, chats: [], topics: [], messages: [
      native(14,"Second direct original.",{peerId:dm,fromId:undefined,replyTo:undefined}),
      native(9,"Earlier direct original.",{peerId:dm,fromId:undefined,replyTo:undefined,date:99})] })
    if (mode === "mismatch") activeAccount = 802
    if (mode === "interrupt" || mode === "deadline") { gate.resolve(); await release.promise }
    return new Api.messages.Messages({ users: actors, chats: [forum], topics: [],
      messages: (source.get(author) ?? []).filter(m => m.id < req.offsetId && (!req.maxDate || m.date < req.maxDate)).slice(0, req.limit) })
  }
  const on = client.updates.on.bind(client.updates)
  client.updates.on = (...args) => { const off = on(...args); if (Array.isArray(args[0])) attached.resolve(); return off }
  client.sendMessage = async (target, p) => {
    sends.push([String(target.channelId ?? target.userId), p.topMsgId ?? null, p.replyTo, p.quoteText, p.message])
    return new Api.Message({ id: 1000 + p.replyTo, out: true, date: 103, peerId: target, message: p.message })
  }
  const env = { CHAT_SUMMARIZER_STATE_DIR: root, TELEGRAM_API_ID: "77", TELEGRAM_API_HASH: "f".repeat(32) }
  const authors = mode === "cache" ? ["711"] : ["711","712"]
  const driver = makeTelegramDriver(env, undefined, () => client).withSelection({ account: "telegram:user:" + activeAccount,
    chats: mode === "all" ? [{kind:"all",id:"*"}] : [{ kind: "group", id: "supergroup:6100", authors }, { kind: "direct", id: "user:711" }] })
  const push = m => client.updates.dispatch(new (m.peerId.className === "PeerChannel" ? Api.UpdateNewChannelMessage : Api.UpdateNewMessage)({ message: m, pts: 1, ptsCount: 1 }), entities)
  const requests = new Map()
  const lifespan = { ...driver, run: (emit, ...rest) => driver.run(m => { requests.set(m.id, m); emit(m) }, ...rest),
    history: (m, q) => driver.history(m, q).pipe(Effect.tap(page => Effect.sync(() => pages.push({ ids: page.messages.map(r => r.id), complete: page.complete })))) }
  const provider = { planIntent: text => Effect.sync(() => { plans.push(text); return { kind: "summary", window: text.endsWith("3") ? "3" : "2", text: null } }),
    summarize: text => Effect.sync(() => { const rows = JSON.parse(text); result.push(rows); return { events: [rows.map(r => r.text).join("; ")], discussions: [], participants: [] } }) }
  const ctl = new AbortController()
  const done = Effect.runPromise(runBot(lifespan, provider, { botName: "Kordon", allowedDirectChats: mode === "all" ? ["*"] : ["user:711"] }), { signal: ctl.signal })
  const stopped = done.then(() => "ended", () => "failed")
  const until = async n => { for (let i=0; i<5000 && sends.length<n; i++) await tick(); assert.equal(sends.length,n); await tick() }
  try {
    await Promise.race([attached.promise, done]); await tick()
    if (mode === "seed") {
      for (const [id,body,options] of [[11,"Old first."],[12,"Revoked author.",{fromId:who(712)}],[13,"Bring the scores."],[14,"Rehearse on Sunday."],
        [15,"Not permitted.",{fromId:who(799)}],[16,"Other topic.",{replyTo:header(8)}],[17,"Outgoing.",{out:true}],
        [14,"Different dialog.",{peerId:who(712),fromId:undefined,replyTo:undefined}],[18,"/control"]]) await push(native(id,body,options))
      await push(native(20,"@Kordon recap 2")); await until(1)
    } else if (mode === "cache") {
      await push(native(20,"@Kordon recap 2")); await push(native(1021,"2",{replyTo:header(7,1020)}))
      await push(native(1022,"@Kordon recap 2")); await until(1)
      await push(native(1023,"@Kordon recap 3")); await until(2)
    } else if (mode === "all") {
      await push(native(58,"unaddressed group",{fromId:who(799),replyTo:header(8)}))
      await push(native(60,"@Kordon recap 2")); await until(1)
      await push(native(61,"@Kordon",{peerId:who(799),fromId:who(799),replyTo:undefined})); await until(2)
    } else if (mode === "before-cache") {
      await push(native(11,"One")); await push(native(12,"Two"))
      provider.planIntent = () => Effect.sync(() => { activeAccount=802; return {kind:"summary",window:"2",text:null} })
      await push(native(20,"@Kordon recap 2")); assert.equal(await stopped,"failed"); assert.deepEqual(result,[])
    } else if (mode === "before-send") {
      // The selected account changed after admitting the turn but before native delivery; no history RPC is needed.
      await push(native(11,"One")); await push(native(12,"Two"))
      provider.summarize = () => Effect.sync(() => { activeAccount = 802; return { events:["A valid summary."], participants:[], discussions:[] } })
      await push(native(20,"@Kordon recap 2")); assert.equal(await stopped,"failed"); assert.deepEqual(sends,[])
    } else if (mode === "deadline") {
      await push(native(14,"Known locally.")); await push(native(60,"@Kordon recap 2"))
      await gate.promise; deadline.abort(); await until(1); release.resolve()
    } else if (mode === "dm-wire" || mode === "unavailable") {
      const opts = mode === "dm-wire" ? {peerId:dm,fromId:undefined,replyTo:undefined} : {replyTo:undefined}
      if (mode === "unavailable") await push(native(14,"Local original.",opts))
      await push(native(60,mode === "dm-wire" ? "recap 2" : "@Kordon recap 2",opts)); await until(1)
    } else if (mode === "wire") {
      await push(native(60,"@Kordon recap 3",{date:101})); await until(1)
      const calendar = await Effect.runPromise(driver.history(requests.get("60"),{since:99000,until:100000,limit:4}))
      assert.deepEqual(calendar.messages.map(m=>m.id),["52","53"]); assert.equal(calendar.complete,false)
    } else if (mode === "interrupt" || mode === "mismatch") {
      await push(native(60,"@Kordon recap 3",{date:101}))
      if (mode === "interrupt") { await gate.promise; ctl.abort(); await stopped; release.resolve(); await tick() }
      else { assert.equal(await stopped,"failed"); assert.deepEqual(sends,[]) }
    } else if (mode === "new-account") {
      await push(native(60,"@Kordon recap 3")); await until(1)
    } else throw Error(mode)
    if (["seed","cache","new-account"].includes(mode)) {
      const request = requests.get(mode === "seed" ? "20" : mode === "cache" ? "1022" : "60")
      const identity = driver.memoryIdentity(request), memory = makeSqliteMemory(join(root,"memory"))
      assert.deepEqual(identity,{namespace:"telegram:user:"+activeAccount,author:"user:711"})
      const scope={namespace:identity.namespace,chatId:request.chatId,threadId:request.threadId}
      if (mode === "seed") assert.equal(await Effect.runPromise(memory.add(scope,identity.author,"practice on Sunday")),"added")
      assert.deepEqual(await Effect.runPromise(memory.list(scope)),mode === "new-account" ? [] : [{ text: "practice on Sunday" }])
      if (mode === "new-account") assert.equal(await Effect.runPromise(memory.forget(scope,identity.author,"practice on Sunday")),false)
    }
  } finally { ctl.abort(); release.resolve(); await stopped }
  assert.equal(sockets,0); assert.equal(foreignBodies,0); assert.equal(destroyed,1)
  assert(calls.every(c => c === "messages.Search"))
  return { pages, traces, plans, sends, result }
}

if (process.argv[2] === "--history-fixture") {
  console.log("FIXTURE " + JSON.stringify(await fixture(process.argv[3], process.argv[4])))
} else {
  async function profile(t) {
    const root = await mkdtemp(join(tmpdir(),"lasso-history-process-")); t.after(()=>rm(root,{recursive:true,force:true}))
    await mkdir(join(root,"telegram-account-default"),{mode:0o700}); await account(root,801); return root
  }
  const account = (root,id) => writeFile(join(root,"telegram-account-default","session.json"),JSON.stringify({accountId:String(id),session:"offline"}),{mode:0o600})
  const run = async (root,mode) => {
    const { stdout } = await exec(process.execPath,[...(compiled?[]:["--import",import.meta.resolve("tsx")]),fileURLToPath(import.meta.url),"--history-fixture",mode,root],
      {env:{HOME:root,PATH:process.env.PATH,...(compiled && {CHAT_TEST_TELEGRAM_DIST:compiled})},timeout:15000})
    return JSON.parse(stdout.split("\n").find(s=>s.startsWith("FIXTURE ")).slice(8))
  }
  test("separate process starts preserve a scoped Telegram summary and sender pseudonym; revoking an author and recycling a phone never transfer access",async t=>{
    const root=await profile(t), seed=await run(root,"seed"), cache=await run(root,"cache")
    assert.deepEqual(seed.pages,[{ids:["13","14"],complete:false}]); assert.deepEqual(seed.result[0],cache.result[0])
    assert.deepEqual(cache.pages,[{ids:["13","14"],complete:false},{ids:["11","13","14"],complete:false}])
    assert.deepEqual(cache.plans,["recap 2","recap 3"]); assert.equal(cache.sends[0][4],seed.sends[0][4])
    assert.deepEqual(cache.sends[0].slice(0,4),["6100",7,1022,"@Kordon recap 2"])
    assert.deepEqual(seed.traces,[]); assert.deepEqual(cache.traces,[])
    await account(root,802); const other=await run(root,"new-account")
    assert.deepEqual(other.pages,[{ids:[],complete:false}]); assert.deepEqual(other.result,[])
    assert.equal((await readdir(join(root,"telegram-account-default"))).filter(n=>n.endsWith(".sqlite")).length,2)
  })
  test("bounded Telegram history uses real serialized per-author topic searches and excludes foreign/control/edited and out-of-range originals",async t=>{
    const r=await run(await profile(t),"wire")
    assert.deepEqual(r.pages,[{ids:["55","56","58"],complete:false}]);assert.deepEqual(r.result[0].map(m=>m.text),["A earlier","A latest","B latest"])
    assert.deepEqual(r.traces.slice(0,2).map(p=>p.slice(0,6)),[["InputPeerChannel","6100",711,7,60,3],["InputPeerChannel","6100",712,7,60,3]])
    assert(r.traces.some(p=>p[4]===57)); assert(r.traces.some(p=>p[6]===100)); assert(r.traces.length<12)
    assert(r.traces.every(p=>p[0]==="InputPeerChannel"&&p[1]==="6100"&&[711,712].includes(p[2])&&p[3]===7&&p[4]<=60&&p[5]<=4))
  })
  test("private backfill is one exact peer+author; unavailable forum-General searches retain only locally known originals",async t=>{
    const dm=await run(await profile(t),"dm-wire"), partial=await run(await profile(t),"unavailable")
    assert.deepEqual(dm.traces,[["InputPeerUser","711",711,null,60,2,0]])
    assert.deepEqual(dm.pages,[{ids:["9","14"],complete:false}]); assert.deepEqual(dm.sends[0].slice(0,4),["711",null,60,"recap 2"])
    assert.deepEqual(partial.pages,[{ids:["14"],complete:false}]); assert.deepEqual(partial.traces.map(p=>p.slice(0,4)),[
      ["InputPeerChannel","6100",711,1],["InputPeerChannel","6100",712,1]])
  })
  test("account-wide permission backfills only the current forum topic and can reply to a new human DM", async t=>{
    const r=await run(await profile(t),"all")
    assert.deepEqual(r.traces.map(p=>p.slice(0,6)),[["InputPeerChannel","6100",null,7,60,2]])
    assert.deepEqual(r.pages,[{ids:["52","57"],complete:false}]); assert.deepEqual(r.plans,["recap 2"])
    assert.deepEqual(r.sends.map(m=>m.slice(0,3)),[["6100",7,60],["799",null,61]])
  })
  test("an expired native read returns only the cached subset; a relink after a cache hit cannot deliver", async t=>{
    const timeout = await run(await profile(t),"deadline")
    assert.deepEqual(timeout.pages,[{ids:["14"],complete:false}]); assert.equal(timeout.traces.length,1)
    const before = await run(await profile(t),"before-cache"); assert.deepEqual(before.pages,[]); assert.deepEqual(before.sends,[])
    const relink = await run(await profile(t),"before-send")
    assert.deepEqual(relink.pages,[{ids:["11","12"],complete:false}]); assert.deepEqual(relink.traces,[]); assert.deepEqual(relink.sends,[])
  })
  test("losing the account or interrupting an in-flight Telegram read cannot archive its late result, plan a replay or deliver",async t=>{
    const {DatabaseSync}=await import("node:sqlite")
    for(const mode of ["mismatch","interrupt"]) {
      const root=await profile(t),r=await run(root,mode);assert.deepEqual(r.sends,[]);assert.deepEqual(r.result,[])
      const dir=join(root,"telegram-account-default"), db=new DatabaseSync(join(dir,(await readdir(dir)).find(n=>n.endsWith(".sqlite"))))
      try { assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE role='original'").get().n,0) } finally { db.close() }
    }
  })
}
