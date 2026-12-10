import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { chmod, link, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { Effect } from "effect"
import { generateWAMessageFromContent, useMultiFileAuthState, type WAMessage } from "@whiskeysockets/baileys"
import { makeWhatsAppDriver } from "../src/adapters/msgplatforms/whatsapp/index.js"
import { openPrivateDatabase } from "../src/adapters/storage/sqlite-file-safety.js"
import { accountHistoryFilename, openHistoryDatabase } from "../src/adapters/storage/account-history-database.js"
import { HistoryStore } from "../src/adapters/msgplatforms/whatsapp/history.js"
import { checkedTextSender } from "../src/adapters/msgplatforms/whatsapp/transport.js"
import { makeSqliteMemory } from "../src/adapters/storage/sqlite-note-store.js"
import type { ChatMessage, SummaryProvider } from "../src/core/bot.js"
import { activeListeners, prepareListeners } from "../src/operator/listeners.js"
import { liveNoteStores } from "../src/operator/sqlite-note-store-layer.js"

test("Baileys text delivery requires the reserved ID, concrete destination and outgoing direction", async () => {
  const room = "334@g.us", id = "fixture-reserved"
  const quoted: WAMessage = {key:{remoteJid:room,id:"root",fromMe:false},message:{conversation:"hello"}}
  const msg = generateWAMessageFromContent(room,{extendedTextMessage:{text:"answer"}},{userJid:"52@lid",messageId:id,quoted})
  const send = (ack?: WAMessage) => checkedTextSender(async () => ack)(room,{text:"answer",linkPreview:null},{messageId:id,quoted})
  await send(msg)
  for (const ack of [undefined, ...[{remoteJid:"44@lid"},{id:"other"},{fromMe:false}].map(delta=>({...msg,key:{...msg.key,...delta}}))])
    await assert.rejects(send(ack), /did not confirm/)
})

test("current committed WAL reopens after interruption; unsupported WAL is rejected without changing any originals", async t => {
  const account="454@lid", name="history-"+createHash("sha256").update(account).digest("hex")+".sqlite"
  assert.equal(accountHistoryFilename(account), name)
  for (const valid of [true,false]) {
    const dir=await mkdtemp(join(tmpdir(),"wa-interrupted-"));t.after(()=>rm(dir,{recursive:true,force:true}))
    const root:ChatMessage={chatId:"room@g.us",threadId:"room@g.us",id:"row",text:"known original",timestamp:1,
      speaker:"Peer",fromSelf:false,isDirect:false,mentionsSelf:false,historical:true}
    const path=join(dir,name), init=new HistoryStore(dir,account); init.close()
    assert.equal((await readdir(dir)).includes(accountHistoryFilename(account)), true)
    openHistoryDatabase(dir, account).close()
    // Leave a committed but uncheckpointed WAL in this synthetic directory.
    const child=spawnSync(process.execPath,["--input-type=module","-e",`
      import {DatabaseSync} from "node:sqlite";const db=new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0");
      db.exec(${JSON.stringify(valid ? "INSERT INTO messages(chat,id,ts,body) VALUES('room@g.us','row',1,'known original')" : "PRAGMA user_version=9")});
      process.kill(process.pid,"SIGKILL")
    `,path],{env:{PATH:process.env.PATH,HOME:dir},timeout:5000})
    assert.equal(child.signal,"SIGKILL");assert((await readdir(dir)).includes(name+"-wal"))
    if (valid) {
      const current=new HistoryStore(dir,account)
      try { assert.deepEqual(current.select({...root,id:"request",timestamp:2},{limit:1}).map(m=>m.text),["known original"]) } finally {current.close()}
    } else {
      const snapshot=async()=>Promise.all((await readdir(dir)).sort().map(async f=>[f,(await stat(join(dir,f))).mode,createHash("sha256").update(await readFile(join(dir,f))).digest("hex")]))
      const before=await snapshot(); assert.throws(()=>new HistoryStore(dir,account),/unsupported schema/); assert.deepEqual(await snapshot(),before)
    }
  }
})

test("orphaned, externally linked or nonprivate SQLite sidecars cannot open or create an archive", {skip: process.platform === "win32"}, async t => {
  const account="455@lid", name="history-"+createHash("sha256").update(account).digest("hex")+".sqlite"
  const dir=await mkdtemp(join(tmpdir(),"wa-sidecar-"));t.after(()=>rm(dir,{recursive:true,force:true}))
  const marker=join(dir,"marker"); await writeFile(marker,"unmodified",{mode:0o600})
  for (const suffix of ["-wal","-shm","-journal"]) {
    const part=join(dir,name+suffix)
    for (const form of ["orphan","symlink","hardlink","readable"]) {
      if (form==="symlink") await symlink(marker,part)
      else if (form==="hardlink") await link(marker,part)
      else { await writeFile(part,"orphan",{mode:0o600}); if(form==="readable") await chmod(part,0o644) }
      const before=(await readdir(dir)).sort()
      assert.throws(()=>new HistoryStore(dir,account),/SQLite/)
      assert.throws(()=>openPrivateDatabase(dir,name).close(),/SQLite/)
      assert.deepEqual((await readdir(dir)).sort(),before)
      assert.equal(await readFile(marker,"utf8"),"unmodified")
      await rm(part)
    }
  }
})

test("v1 layout without native rowids and interrupted obsolete rollback journals remain untouched", {skip: process.platform === "win32"}, async t => {
  const account="456@lid", dir=await mkdtemp(join(tmpdir(),"wa-rollback-"));t.after(()=>rm(dir,{recursive:true,force:true}))
  const name="history-"+createHash("sha256").update(account).digest("hex")+".sqlite", file=join(dir,name)
  const db=new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode=DELETE;
    CREATE TABLE messages(chat TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL,
      speaker_key TEXT, speaker_name TEXT, body TEXT NOT NULL, reply_to_id TEXT, PRIMARY KEY(chat,id)) WITHOUT ROWID;
    CREATE INDEX chat_time ON messages(chat,ts); PRAGMA user_version=1;`)
  db.close();await chmod(file,0o600)
  const snapshot=async()=>Promise.all((await readdir(dir)).sort().map(async f=>[f,(await stat(join(dir,f))).mode,createHash("sha256").update(await readFile(join(dir,f))).digest("hex")]))
  const unchanged=async()=>{ const before=await snapshot(); assert.throws(()=>new HistoryStore(dir,account),/unsupported schema/);assert.deepEqual(await snapshot(),before) }
  await unchanged()
  const interrupted=spawnSync(process.execPath,["--input-type=module","-e",`
    import {DatabaseSync} from "node:sqlite";const db=new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA cache_size=2;BEGIN IMMEDIATE");
    const insert=db.prepare("INSERT INTO messages(chat,id,ts,body) VALUES('room',?,1,zeroblob(8000))");
    for(let i=0;i<60;i++) insert.run(String(i)); process.kill(process.pid,"SIGKILL")
  `,file],{env:{PATH:process.env.PATH,HOME:dir},timeout:5000})
  assert.equal(interrupted.signal,"SIGKILL");assert((await stat(file+"-journal")).size>512)
  await unchanged()
})

test("one saved account-wide WhatsApp grant admits eligible new peers, never a service body; only conversational DM bodies become evidence", {timeout: 10000}, async t => {
  const root = await mkdtemp(join(tmpdir(),"wa-all-scope-")); t.after(()=>rm(root,{recursive:true,force:true}))
  const me = {id:"391:2@s.whatsapp.net",lid:"400:2@lid"}, group="562@g.us", direct="711@lid"
  let connected!: () => void
  const ready = new Promise<void>(resolve => { connected = resolve }), sent = new Map<string,{chat:string; quote:string; body:string}>()
  let feed: EventEmitter | undefined
  const base = makeWhatsAppDriver({stateDir:root},{
    async auth(dir) { const state=await useMultiFileAuthState(dir); state.state.creds.me=me; return state },
    connect(_auth, purpose) {
      const ev = new EventEmitter()
      if (purpose === "live") feed = ev
      setImmediate(()=>{ev.emit("connection.update",{connection:"open"}); if (purpose === "live") connected()})
      return { user:me, ev, end:async()=>{}, groupFetchAllParticipating:async()=>({}), requestPairingCode:async()=>{throw Error("unexpected setup")},
        fetchMessageHistory:async()=>{throw Error("no older pages")}, sendMessage:async (chat,body,{quoted,messageId})=>{
          if (chat === direct) {
            const wire = generateWAMessageFromContent(chat,{extendedTextMessage:{text:body.text}},{userJid:me.id,quoted,messageId})
            const ctx = wire.message?.extendedTextMessage?.contextInfo
            assert.equal(ctx?.participant,direct); assert.equal(ctx?.stanzaId,quoted.key.id); assert.equal(ctx?.remoteJid,undefined)
          }
          sent.set(quoted.key.id!, {chat,quote:quoted.message?.conversation ?? "",body:body.text})
        } }
    }, historyWaitMs:1
  })
  const inventory = await Effect.runPromise(base.discoverChats)
  assert.equal(inventory.allChats,true); assert.deepEqual(inventory.chats,[])
  const account=inventory.account!, chats=[{kind:"all" as const,id:"*"}]
  const listeners=await prepareListeners({ get:key=>({key,label:key,load:async()=>base}) },{version:1,listeners:[{driver:"whatsapp",account,chats}]})
  assert.deepEqual(listeners[0]?.direct,["*"])
  assert.throws(()=>base.withSelection({account,chats:[...chats,{kind:"direct",id:direct}]}))
  assert.throws(()=>base.withSelection({account,chats:[{...chats[0]!,authors:["711"]}]}))
  assert.throws(()=>base.withSelection({chats}))
  const plans:string[]=[], transcripts:string[][]=[], receipts:ChatMessage[]=[]
  const selected=listeners[0]!, native=selected.driver
  const provider: SummaryProvider = {
    planIntent: q => Effect.sync(()=>{plans.push(q); return q.startsWith("recap") ? {kind:"summary", window:q.split(" ")[1],text:null} :
      q.startsWith("remember") ? {kind:"remember",text:"green ink",window:null} : {kind:"chat",text:null,window:null}}),
    answerGeneral:()=>Effect.succeed({status:"answered",answer:"Hello."}),
    summarize:input=>Effect.sync(()=>{const texts=JSON.parse(input).map((r:{text:string})=>r.text); transcripts.push(texts); return {participants:[],discussions:[],events:[texts.join(" ")]}})
  }
  const memoryDir=join(root,"memory"), ctl=new AbortController()
  const run=activeListeners([{...selected,driver:{...native,run:(emit,...rest)=>native.run(m=>{receipts.push(m);emit(m)},...rest)}}],provider,{botName:"Kordon"},memoryDir).pipe(Effect.provide(liveNoteStores))
  const done=Effect.runPromise(run,{signal:ctl.signal}); const failIfDone=done.then(()=>{throw Error("unexpected end")}); void failIfDone.catch(()=>{})
  const msg = (id:number,chat:string,text:string,extra:Partial<WAMessage["key"]>={}):WAMessage=>({
    key:{remoteJid:chat,id:String(id),fromMe:false,...extra},messageTimestamp:id+100,message:{conversation:text}
  })
  const push=(...messages:WAMessage[])=>feed!.emit("messages.upsert",{type:"notify",messages})
  const wait=async (id:number)=>{const end=performance.now()+4000; while(!sent.has(String(id))&&performance.now()<end) await new Promise(r=>setTimeout(r,5)); assert(sent.has(String(id)),`missing reply to ${id}`)}
  try {
    await Promise.race([ready,failIfDone])
    for(const [i,key] of [{remoteJid:"status@broadcast"},{remoteJid:"44@newsletter"},{remoteJid:"123@s.whatsapp.net"},
        {remoteJid:"13135550002@s.whatsapp.net",remoteJidAlt:direct},{remoteJid:me.lid},{remoteJid:direct,remoteJidAlt:"999:bad@lid"},{remoteJid:group,participant:"16@bot"},
        {remoteJid:group,participant:direct,participantAlt:"invalid"}].entries()){
      const raw=msg(i+1,group,"",key)
      Object.defineProperty(raw,"message",{get(){assert.fail("unauthorized body access")}})
      push(raw)
    }
    const groupSender={participant:"711@lid"}, groupRequest=msg(11,group,"@Kordon recap 1",groupSender)
    for (const field of ["key","top","alternate"]) {
      const denied=msg(71,group,"",groupSender)
      if(field==="key") denied.key.participant="invalid"
      if(field==="top") denied.participant="invalid"
      if(field==="alternate") denied.key.participantAlt="invalid"
      Object.defineProperty(denied,"message",{get(){assert.fail("invalid sender body")}});push(denied)
    }
    push(msg(10,group,"The doors open on Sunday.",groupSender),groupRequest)
    await wait(11)
    const key={remoteJidAlt:direct}
    const dmRequest=msg(12,"82@s.whatsapp.net","I brought a kettle.",key)
    push(dmRequest,msg(13,direct,"remember green ink"),msg(14,direct,"recap 3"))
    await wait(14)
    assert.deepEqual(plans,["recap 1","I brought a kettle.","remember green ink","recap 3"])
    assert.deepEqual(transcripts,[["The doors open on Sunday."],["I brought a kettle."]])
    assert.deepEqual([...sent.keys()],["11","12","13","14"])
    assert.deepEqual([sent.get("11")?.chat,sent.get("14")?.chat,sent.get("14")?.quote],[group,direct,"recap 3"])
    assert.ok([...sent.values()].every(s=>s.body.startsWith("🤖 ")))
    groupRequest.participant="invalid"; dmRequest.key.remoteJid=direct; dmRequest.key.remoteJidAlt="999:bad@lid"
    for (const id of ["11","12"]) {
      const receipt=receipts.find(r=>r.id===id)!
      assert.equal(native.memoryIdentity?.(receipt),undefined)
      await assert.rejects(Effect.runPromise(native.reply(receipt,"not sent")),/unavailable/)
      await assert.rejects(Effect.runPromise(native.history(receipt,{limit:1})),/unavailable/)
    }
  } finally {ctl.abort();await done.catch(()=>{})}
  assert.deepEqual(await Effect.runPromise(makeSqliteMemory(memoryDir).list({namespace:account,chatId:direct,threadId:direct})),[{text:"green ink",savedByLabel:"👤"}])
  const directory=join(root,"whatsapp-account-default"), file=(await readdir(directory)).find(f=>f.endsWith(".sqlite"))!
  const db=new DatabaseSync(join(directory,file),{readOnly:true})
  try { assert.deepEqual(db.prepare("SELECT body FROM messages WHERE body<>'' ORDER BY ts").all().map(row=>row.body),["The doors open on Sunday.","I brought a kettle."]) } finally {db.close()}
  assert.equal(native.memoryIdentity?.(receipts.at(-1)!),undefined)
  await assert.rejects(Effect.runPromise(native.reply(receipts.at(-1)!,"expired")), /unavailable/)
})
