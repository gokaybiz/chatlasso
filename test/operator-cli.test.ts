import assert from "node:assert/strict"
import { execFile, spawn, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { Effect, Layer } from "effect"
import type { ChatDriver, ChatMessage, SummaryProvider } from "../src/core/bot.js"
import { makeSqliteMemory } from "../src/adapters/storage/sqlite-note-store.js"
import { activeListeners, passiveListeners, prepareListeners } from "../src/operator/listeners.js"
import { liveNoteStores } from "../src/operator/sqlite-note-store-layer.js"
import { NoteStores } from "../src/operator/note-store-service.js"

const exec = promisify(execFile), loader = import.meta.resolve("tsx"), cli = fileURLToPath(new URL("../src/index.ts", import.meta.url))
const utilLinux = process.platform === "linux" && String(spawnSync("script", ["--version"]).stdout).includes("util-linux")
const quoted = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"

/** Run the actual CLI with a controlling terminal. Send keys only after the corresponding screen appears. */
function terminal(env: NodeJS.ProcessEnv, cwd: string, steps: readonly (readonly [string, string])[]) {
  return new Promise<string>((resolve, reject) => {
    const cmd = [process.execPath, "--import", loader, cli, "--list-chats"].map(quoted).join(" ")
    const child = spawn("script", ["-qfec", cmd, "/dev/null"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
    let output = "", cursor = 0, index = 0
    const timeout = setTimeout(() => { child.kill(); reject(new Error("Timed out at private wizard screen " + index)) }, 15_000)
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString()
      if (index >= steps.length) return
      const [screen, keys] = steps[index]!, pos = output.indexOf(screen, cursor)
      if (pos === -1) return
      cursor = output.length; index++; child.stdin.write(keys)
    })
    child.stderr.resume()
    child.on("error", err => { clearTimeout(timeout); reject(err) })
    child.on("close", code => {
      clearTimeout(timeout)
      if (code !== 0 || index !== steps.length) reject(new Error(`Wizard exit=${code}, screens=${index}/${steps.length}: ${output.slice(-800)}`))
      else resolve(output)
    })
  })
}

test("actual checkbox CLI: select two plugins, restart both, cancel halfway and explicitly disable all", { skip: !utilLinux }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "chat-private-tty-")); t.after(() => rm(cwd, { force: true, recursive: true }))
  const trace = join(cwd, "trace"), profile = join(cwd, "state", "operator", "listeners.json")
  const setup = `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))}; import { appendFileSync } from "node:fs";
const log=x=>appendFileSync(process.env.TRACE, JSON.stringify(x)+"\\n");`
  for (const key of ["one", "two"]) await writeFile(join(cwd, key+".mjs"), setup + `
    const label=${JSON.stringify(key)}, account='sample:'+label, got=new WeakSet(); log(['import',label]);
    export default { discoverChats:Effect.sync(()=>({account,chats:[{id:'room',kind:'group',name:'Same title'},{id:'dm',kind:'direct',name:'Same title'}]})),
      run(){throw Error('unbound')}, history(){throw Error('no history')}, reply(){throw Error('unbound')},
      withSelection(s){ if (s.account!==account) throw Error('wrong account'); return { ...this,
        run: emit=>Effect.promise(async()=>{
          log(['starting',label]); const gate=globalThis.concurrentGate??={n:0,...Promise.withResolvers()};
          if(++gate.n===2)gate.resolve(); await gate.promise;
          for(const [id,chatId,isDirect] of [['1','room',false],['1','dm',true],['2','outside',false]]){
            const m=Object.freeze({id,chatId,threadId:chatId,isDirect,fromSelf:false,historical:false,mentionsSelf:false,timestamp:2,speaker:'Peer',text:'@Fixture '+label+' '+chatId});
            got.add(m); emit(m)
          }
        }),
        history:(r,q)=>Effect.sync(()=>{if(!got.has(r))throw Error('foreign receipt'); if(q.limit!==50)throw Error('unexpected evidence read'); return {messages:[],complete:false}}),
        reply:(r,text)=>Effect.sync(()=>{ if(!got.has(r))throw Error('foreign receipt'); log(['reply',label,r.chatId,r.id,text])})
      }}
    }`)
  const broken = join(cwd, "disabled.mjs"); await writeFile(broken, `throw Error("unselected plugin was loaded")`)
  const provider = join(cwd, "provider.mjs")
  await writeFile(provider, setup + `export default {summarize:()=>Effect.die("unexpected history"),
    planIntent:u=>Effect.sync(()=>{log(['plan',u]);return {kind:'chat',window:null,text:null}}),
    answerGeneral:q=>Effect.succeed({status:'answered',answer:'Ok: '+q+'.'})}`)
  const env = { PATH: process.env.PATH, HOME: cwd, CHAT_SUMMARIZER_STATE_DIR: join(cwd, "state"), TRACE: trace, CHAT_TRACE_ROUTING: "0",
    CHAT_DRIVER_PLUGINS: JSON.stringify({ one: "./one.mjs", two: "./two.mjs", disabled: broken }),
    CHAT_DRIVER_MODULE: broken, CHAT_MODEL_TRANSPORT: "must-not-initialize", CHAT_PROVIDER_MODULE: "./missing.mjs" }
  const down = "\x1b[B"
  const first = await terminal(env, cwd, [["Select listening drivers", down+down+" "+down+" "+"\r"],
    ["plugin:one: allow", " "+down+" "+"\r"], ["plugin:two: allow", " "+"\r"], ["Press Enter to save", "\r"]])
  assert.match(first, /\[x\] plugin:one/)
  const before = await readFile(profile, "utf8")
  assert.doesNotMatch(before, /Same title|\.mjs|provider/)
  assert.deepEqual(JSON.parse(before).listeners.map((l: { driver: string; chats: unknown[] }) => [l.driver, l.chats.length]), [["plugin:one",2],["plugin:two",1]])
  await writeFile(trace, "")
  const start = () => exec(process.execPath, ["--import",loader,cli], { cwd,
    env: { ...env, CHAT_MODEL_TRANSPORT: undefined, CHAT_PROVIDER_MODULE: provider, AI_BOT_NAME: "Fixture" }, timeout: 15_000 })
  const activeOff = await start()
  assert.doesNotMatch(activeOff.stderr, /\[chatlasso:trace\]/u)
  await writeFile(trace, "")
  const activeOn = await exec(process.execPath, ["--import", loader, cli], { cwd,
    env: { ...env, CHAT_TRACE_ROUTING: "1", CHAT_MODEL_TRANSPORT: undefined, CHAT_PROVIDER_MODULE: provider, AI_BOT_NAME: "Fixture" }, timeout: 15_000 })
  assert.match(activeOn.stderr, /\[chatlasso:trace\]/u)
  for (const secret of ['"room"', '"dm"', '"outside"', '"Fixture"', '"one room"']) assert.equal(activeOn.stderr.includes(secret), false)
  const traceRows = activeOn.stderr.split("\n").filter(line => line.startsWith("[chatlasso:trace] "))
    .map(line => JSON.parse(line.slice("[chatlasso:trace] ".length)))
  for (const guard of traceRows.filter(row => row.stage === "scope-guard" && row.outcome === "admitted")) {
    const received = traceRows.find(row => row.stage === "core-received" && row.sourceId === guard.sourceId)
    if (received) {
      assert.equal(received.chatId, guard.chatId)
      assert.equal(received.threadId, guard.threadId)
      assert.equal(received.driverKey, guard.driverKey)
    }
  }
  assert.ok(traceRows.some(row => row.stage === "core-received" && row.driverKey))
  const records = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line) as string[])
  assert.deepEqual(records.filter(x => x[0] === "reply").sort(), [
    ["reply","one","dm","1","Ok: @Fixture one dm."], ["reply","one","room","1","Ok: @Fixture one room."], ["reply","two","room","1","Ok: @Fixture two room."]])
  assert.deepEqual(records.filter(x => x[0] === "plan").map(x => x[1]).sort(), ["one dm", "one room", "two room"])
  const cancelled = await terminal(env, cwd, [["Select listening drivers", "\r"], ["plugin:one: allow", " "+"\r"], ["plugin:two: allow", "\x03"]])
  assert.match(cancelled, /Nothing saved/)
  assert.equal(await readFile(profile, "utf8"), before)
  await terminal(env, cwd, [["Select listening drivers", down+down+" "+down+" "+"\r"], ["Type NONE", "NONE\r"]])
  assert.deepEqual(JSON.parse(await readFile(profile, "utf8")).listeners, [])
  await writeFile(trace, "")
  assert.match((await start()).stdout, /Nothing started/)
  assert.equal(await readFile(trace, "utf8"), "")
})

test("trace remains inactive and lazily unvalidated on CLI help and no-selection paths", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "chat-trace-lazy-")); t.after(() => rm(cwd, { force: true, recursive: true }))
  const state = join(cwd, "state"), folder = join(state, "operator"), file = join(folder, "listeners.json")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify({ version: 1, listeners: [] }), { mode: 0o600 })
  const marker = join(cwd, "loaded"), plugin = join(cwd, "disabled.mjs")
  await writeFile(plugin, `import{writeFileSync}from"node:fs";writeFileSync(${JSON.stringify(marker)},"loaded");throw Error("should stay lazy")`)
  const env = { PATH: process.env.PATH, HOME: cwd, CHAT_SUMMARIZER_STATE_DIR: state,
    CHAT_DRIVER_PLUGINS: JSON.stringify({ disabled: plugin }), CHAT_TRACE_ROUTING: "invalid-but-inactive" }
  const start = (args: string[]) => exec(process.execPath, ["--import", loader, cli, ...args], { cwd, env, timeout: 15_000 })
  assert.match((await start([])).stdout, /Nothing started/u)
  assert.match((await start(["--help"])).stdout, /ChatLasso/u)
  await assert.rejects(readFile(marker), { code: "ENOENT" })
  await writeFile(file, JSON.stringify({ version: 1, listeners: [{ driver: "plugin:disabled", binding: "f".repeat(64), chats: [{ kind: "group", id: "fixture-room" }] }] }), { mode: 0o600 })
  await assert.rejects(exec(process.execPath, ["--import", loader, cli], { cwd,
    env: { ...env, CHAT_LISTEN_ONLY: "0", AI_BOT_NAME: "Fixture" }, timeout: 15_000 }),
  { code: 1, stderr: /CHAT_TRACE_ROUTING must be 0 or 1/u })
  await assert.rejects(readFile(marker), { code: "ENOENT" })
})

test("corrupt settings or a rebound plugin cannot start the legacy fallback or import a replacement", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "chat-settings-start-")); t.after(() => rm(cwd, { force: true, recursive: true }))
  const state = join(cwd, "state"), folder = join(state, "operator"), file = join(folder, "listeners.json")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const marker = join(cwd, "loaded"), plugin = join(cwd, "changed.mjs")
  await writeFile(plugin, `import{writeFileSync}from"node:fs";writeFileSync(${JSON.stringify(marker)},"wrong");export default {};`)
  const env = { PATH: process.env.PATH, HOME: cwd, CHAT_SUMMARIZER_STATE_DIR: state, CHAT_DRIVER_MODULE: plugin,
    CHAT_DRIVER_PLUGINS: JSON.stringify({ sample: plugin }), CHAT_LISTEN_ONLY: "1" }
  const start = () => exec(process.execPath, ["--import",loader,cli], { cwd, env, timeout: 15_000 })
  await writeFile(file, "private-fixture-invalid", { mode: 0o600 })
  await assert.rejects(start(), { code: 1, stderr: /invalid or not private/ })
  await writeFile(file, JSON.stringify({ version: 1, listeners: [{ driver: "plugin:sample", binding: "f".repeat(64), chats: [{ kind: "group", id:"original" }] }] }))
  await assert.rejects(start(), { code: 1, stderr: /registered messaging module changed/ })
  await assert.rejects(readFile(marker), { code: "ENOENT" })
})

test("active listeners use the injected note-store layer and keep plugin directories isolated", async () => {
  const directories: string[] = []
  const saved: { directory: string; author: string; text: string }[] = []
  const layer = Layer.succeed(NoteStores, NoteStores.of({ forDirectory: directory => {
    directories.push(directory)
    return Effect.succeed({
      list: () => Effect.succeed([]),
      add: (_scope, author, text) => Effect.sync(() => {
        saved.push({ directory, author, text })
        return "added" as const
      }),
      forget: () => Effect.succeed(false)
    })
  } }))
  const entries = ["a", "b"].map(key => ({ key: `plugin:${key}`, binding: key.repeat(64), label: key }))
  const drivers: ChatDriver[] = entries.map(({ label }) => ({
    withSelection: () => drivers[entries.findIndex(e => e.label === label)]!,
    memoryIdentity: () => ({ namespace: "same", author: label }),
    run: (emit: Parameters<ChatDriver["run"]>[0]) => Effect.sync(() => emit({ id: label, chatId: "room", threadId: "room", timestamp: 1, text: "@Fixture remember marker", speaker: label,
      historical: false, fromSelf: false, isDirect: false, mentionsSelf: false })),
    history: () => Effect.die("unused"), reply: () => Effect.void
  }))
  const listeners = await prepareListeners({ get: key => { const i = entries.findIndex(entry => entry.key === key); return { ...entries[i]!, load: async () => drivers[i]! } } },
    { version: 1, listeners: entries.map(entry => ({ driver: entry.key, binding: entry.binding, account: "same", chats: [{ kind: "group", id: "room" }] })) })
  const provider: SummaryProvider = { summarize: () => Effect.die("unused"), planIntent: () => Effect.succeed({ kind: "remember", text: "marker", window: null }) }
  await Effect.runPromise(activeListeners(listeners, provider, { botName: "Fixture" }, "/memory").pipe(Effect.provide(layer)))
  assert.deepEqual(directories.sort(), entries.map(entry => `/memory/plugins/${entry.binding}`).sort())
  assert.equal(new Set(directories).size, 2)
  assert.deepEqual(saved.sort((a, b) => a.author.localeCompare(b.author)), entries.map(entry => ({
    directory: `/memory/plugins/${entry.binding}`, author: entry.label, text: "marker"
  })))
})

test("note-free active listeners never acquire a note store", async () => {
  let stores = 0, replies = 0
  const layer = Layer.succeed(NoteStores, {
    forDirectory: () => { stores++; return Effect.die("Note-free listener must not acquire storage") }
  })
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => emit({ id: "request", chatId: "room", threadId: "room", timestamp: 1,
      text: "@Fixture help", speaker: "Peer", historical: false, fromSelf: false, isDirect: false, mentionsSelf: false })),
    history: () => Effect.die("unused history"), reply: () => Effect.sync(() => { replies++ })
  }
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unused summary"), planIntent: () => Effect.succeed({ kind: "help", text: null, window: null })
  }
  await Effect.runPromise(activeListeners([{ entry: { key: "fixture", label: "Fixture", load: async () => driver }, driver }],
    provider, { botName: "Fixture" }, "/unused").pipe(Effect.provide(layer)))
  assert.equal(replies, 1)
  assert.equal(stores, 0)
})

test("two plugins with identical account/actor/room IDs keep separate notes and sender limits", async t => {
  const dir = await mkdtemp(join(tmpdir(), "chat-isolated-notes-")); t.after(() => rm(dir, { recursive: true, force: true }))
  const plans: string[] = [], replyIds: string[] = []
  const specs = ["a","b"].map(k => ({ key: "plugin:"+k, binding: k.repeat(64), label: k }))
  const sources = specs.map(({ label }) => {
    const d: ChatDriver = {
      withSelection: () => d,
      memoryIdentity: () => ({ namespace: "same-account", author: "same-author" }),
      run: emit => Effect.sync(() => { for (const id of ["1","2"]) emit({ id, chatId: "room", threadId: "room", timestamp: Number(id),
        text: "@Fixture remember marker "+label+id, speaker: "Same", historical: false, fromSelf: false, isDirect: false, mentionsSelf: false }) }),
      history: () => Effect.die("unexpected history"),
      reply: (r, _text) => Effect.sync(() => { replyIds.push(label+r.id) })
    }
    return d
  })
  const listeners = await prepareListeners({ get: key => {
    const i = specs.findIndex(e => e.key === key); return { ...specs[i]!, load: async () => sources[i]! }
  } }, { version: 1, listeners: specs.map(e => ({ driver: e.key, binding: e.binding, account: "same-account", chats: [{ kind: "group", id: "room" }] })) })
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected summary"), planIntent: q => {
    plans.push(q); return Effect.succeed({ kind: "remember", window: null, text: q.replace("remember ", "") })
  } }
  await Effect.runPromise(activeListeners(listeners, provider, { botName: "Fixture", rateLimit: { userRequests: 1 } }, dir).pipe(Effect.provide(liveNoteStores)))
  assert.deepEqual(plans.sort(), ["remember marker a1","remember marker b1"])
  assert.deepEqual(replyIds.sort(), ["a1","a2","b1","b2"])
  for (const { binding, label } of specs) {
    const notes = await Effect.runPromise(makeSqliteMemory(join(dir,"plugins",binding)).list({ namespace:"same-account",chatId:"room",threadId:"room" }))
    assert.deepEqual(notes, [{ text: "marker "+label+"1", savedByLabel: "Same" }])
  }
})

test("a wildcard plugin still needs concrete peer/thread receipts; an unmentioned DM is independent, a group is not", async t => {
  const root=await mkdtemp(join(tmpdir(),"plugin-all-fixture-"));t.after(()=>rm(root,{recursive:true,force:true}))
  const direct:ChatMessage={id:"1",chatId:"peer-a",threadId:"peer-a",isDirect:true,fromSelf:false,historical:false,mentionsSelf:false,
    speaker:"Peer",timestamp:100,text:"hello"}
  const group={...direct,isDirect:false,chatId:"room-a",threadId:"topic",id:"2"}, calls:string[]=[]
  const plugin:ChatDriver={
    withSelection:s=>{assert.equal(s.account,"test-account"); return plugin},
    run:emit=>Effect.sync(()=>[direct,group,{...group,id:"3",text:"@Fixture hello"},
      {...direct,id:"4",chatId:"*",threadId:"*"},{...direct,id:"5",threadId:"other"}].forEach(emit)),
    history:()=>Effect.die("unexpected history"),
    reply:(r)=>Effect.sync(()=>{calls.push(r.chatId+":"+r.id)})
  }
  const get=(key:string)=>({key,label:key,binding:"c".repeat(64),load:async()=>plugin})
  const [listener]=await prepareListeners({get},{version:1,listeners:[{driver:"plugin:unit",binding:"c".repeat(64),
    account:"test-account",chats:[{kind:"all",id:"*"}]}]})
  await Effect.runPromise(activeListeners([listener!],{planIntent:()=>Effect.succeed({kind:"help",text:null,window:null}),
    summarize:()=>Effect.die("unexpected summary")},{botName:"Fixture"},root).pipe(Effect.provide(liveNoteStores)))
  assert.deepEqual(calls.sort(),["peer-a:1","room-a:3"])
  await assert.rejects(Effect.runPromise(listener!.driver.reply({...direct},"not a receipt")),/outside the selected/)
  Object.assign(direct,{chatId:"peer-b",threadId:"peer-b"})
  await assert.rejects(Effect.runPromise(listener!.driver.reply(direct,"changed peer")),/outside the selected/)
})

test("missing passive/selection capability, duplicate drivers and fatal disconnect fail closed; siblings finalize", async () => {
  const base: ChatDriver = { run: () => Effect.void, history: () => Effect.die("unused"), reply: () => Effect.die("unused") }
  const entry = { key: "plugin:a", label: "A", load: async () => base }
  const selection = { version: 1 as const, listeners: [{ driver: entry.key, chats: [{ kind: "group" as const, id: "room" }] }] }
  await assert.rejects(prepareListeners({ get: () => entry }, selection), /cannot enforce/)
  let started = 0, closed = 0
  let release!: () => void
  const ready = new Promise<void>(r => { release = r })
  const passive: ChatDriver = { ...base, listenOnly: cb => Effect.gen(function*() { started++; cb(); release(); yield* Effect.never }).pipe(Effect.ensuring(Effect.sync(() => { closed++ }))) }
  assert.throws(() => passiveListeners([{ entry, driver: passive }, { entry, driver: base }], () => {}), /Nothing started/)
  assert.equal(started, 0)
  const fail: ChatDriver = { ...base, listenOnly: () => Effect.promise(() => ready).pipe(Effect.andThen(Effect.fail(new Error("fixture disconnected")))) }
  await assert.rejects(Effect.runPromise(passiveListeners([{ entry, driver: passive }, { entry, driver: fail }], () => {})), /fixture disconnected/)
  assert.equal(started, 1); assert.equal(closed, 1)
  const selected: ChatDriver = { ...base, withSelection: () => base }
  const second = { driver: "plugin:b", chats: selection.listeners[0]!.chats }
  await assert.rejects(prepareListeners({ get: key => ({ key, label: key, load: async () => selected }) },
    { version: 1, listeners: [...selection.listeners, second] }), /same messaging driver/)
})
