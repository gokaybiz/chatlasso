import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"
import { useMultiFileAuthState } from "@whiskeysockets/baileys"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const entry = join(root, "dist/index.js")
const { stdout: scriptVersion = "" } = spawnSync("script", ["--version"], { encoding: "utf8" })
const utilLinux = process.platform === "linux" && scriptVersion.includes("util-linux")
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const accountDir = state => join(state, "whatsapp-account-default")
const authDir = state => join(accountDir(state), "auth")
const directSettings = state => join(state, "operator", "listeners.json")

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "chat-lasso-whatsapp-cli-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, "home"), state = join(dir, "state")
  mkdirSync(home); mkdirSync(state)
  const trace = join(dir, "trace.jsonl"), preload = join(dir, "preload.mjs"), socket = join(dir, "native-socket.mjs")
  writeFileSync(trace, "")
  writeFileSync(socket, `
import { EventEmitter } from 'node:events'
import { appendFileSync } from 'node:fs'
const log = (kind, data={}) => appendFileSync(process.env.WA_TRACE, JSON.stringify({kind,...data})+'\\n')
const pn='15551234567@s.whatsapp.net', lid='881@lid', own='55500000000@lid'
const raw=(id, remote, remoteAlt, text) => ({key:{remoteJid:remote,remoteJidAlt:remoteAlt,id,fromMe:false},pushName:'Fixture sender',messageTimestamp:1700000000,message:{conversation:text}})
let connectCount=0
export function connect(auth, purpose) {
  const ev=new EventEmitter(), user=auth.creds.me
  const mode=process.env.WA_MODE
  log('connect',{purpose})
  connectCount++
  const expectedPurpose=mode==='start' ? 'live' : 'passive'
  if(purpose !== expectedPurpose) throw Error('incorrect socket purpose')
  const socket={get user(){return user},ev,
    async groupFetchAllParticipating(){log('groups');return {}},
    async onWhatsApp(phone){log('phone-query',{phone});return [{exists:true,jid:pn}]},
    async executeUSyncQuery(query){
      log('lid-query',{query:query.toString?.() ?? String(query)})
      if(mode==='cancel') return new Promise(resolve=>setTimeout(()=>{log('late-lid-result');resolve({list:[{id:pn,lid}]})},1200))
      return {list:[{id:pn,lid}]}
    },
    async fetchMessageHistory(){log('history');throw Error('unexpected history read')},
    async requestPairingCode(){throw Error('not expected')},
    async sendMessage(chat,content,options){if(mode!=='start'){log('unexpected-send');throw Error('listing attempted a send')}log('send',{chat,text:content.text,quoteChat:options.quoted.key.remoteJid,quoteId:options.quoted.key.id,messageId:options.messageId});return {key:{remoteJid:chat,id:options.messageId,fromMe:true}}},
    async end(){log('socket-end');if(mode==='cancel') await new Promise(resolve=>setTimeout(resolve,1500))}
  }
  queueMicrotask(()=>ev.emit('connection.update',{connection:'open'}))
  if(mode==='start') setTimeout(()=>{
    const foreign=raw('foreign-1','33333333333@s.whatsapp.net','3333@lid','foreign body')
    Object.defineProperty(foreign,'message',{get(){log('foreign-body-read');throw Error('foreign body read')}})
    ev.emit('messages.upsert',{type:'notify',messages:[foreign,raw('allowed-1',pn,lid,'hello there')]})
  },80)
  return socket
}
`)
  writeFileSync(preload, `
import { registerHooks, syncBuiltinESMExports, createRequire } from 'node:module'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const block = api => () => {
  appendFileSync(process.env.WA_TRACE, JSON.stringify({kind:'blocked-io',api})+'\\n')
  throw Error('offline fixture blocked '+api)
}
globalThis.fetch=block('fetch')
const require=createRequire(import.meta.url)
for(const name of ['node:child_process','node:net','node:tls','node:http','node:https']) {
  const api=require(name)
  for(const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork','connect','createConnection','request','get'])
    if(typeof api[key]==='function') api[key]=block(name+':'+key)
}
require('node:net').Socket.prototype.connect=block('node:net:Socket.connect')
syncBuiltinESMExports()
const transport=pathToFileURL(${JSON.stringify(join(root,"dist/adapters/msgplatforms/whatsapp/transport.js"))}).href
const replacement=pathToFileURL(process.env.WA_SOCKET_FIXTURE).href
registerHooks({resolve(specifier,context,nextResolve){const result=nextResolve(specifier,context);return result.url===transport?{...result,url:replacement}:result}})
`)
  const provider = join(dir, "provider.mjs")
  writeFileSync(provider, `
import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))}
import { appendFileSync } from 'node:fs'
const log=x=>appendFileSync(process.env.WA_TRACE,JSON.stringify(x)+'\\n')
log({kind:'provider-import'})
const check=()=>{if(process.env.WA_MODE!=='start'){log({kind:'unexpected-model'});throw Error('listing initialized a model')}}
export default {
  planIntent(text){check();log({kind:'plan',text});return Effect.succeed({kind:'chat',text:null,window:null,needle:null})},
  answerGeneral(text){check();log({kind:'model',text});return Effect.succeed({status:'answered',answer:'Fixture reply'})},
  summarize(){log({kind:'history-model'});return Effect.die('unexpected history/model summary')}
}
`)
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CHAT_SUMMARIZER_STATE_DIR: state,
    WA_TRACE: trace, WA_SOCKET_FIXTURE: socket, WA_MODE: "list", CHAT_LISTEN_ONLY: "0",
    CHAT_PROVIDER_MODULE: provider, AI_BOT_NAME: "Fixture"
  }
  const command = (args, mode = env.WA_MODE) => spawn(process.execPath, ["--import", preload, entry, ...args], { cwd: dir, env: { ...env, WA_MODE: mode }, stdio: ["pipe", "pipe", "pipe"] })
  return { dir, home, state, trace, preload, socket, provider, env, command }
}

function terminal(f, steps, mode = f.env.WA_MODE) {
  return new Promise((resolve, reject) => {
    const cmd = [process.execPath, "--import", f.preload, entry, "--list-chats"].map(quote).join(" ")
    const child = spawn("script", ["-qfec", cmd, "/dev/null"], { cwd: f.dir, env: { ...f.env, WA_MODE: mode }, stdio: ["pipe", "pipe", "pipe"] })
    let output="", cursor=0, index=0
    const timer=setTimeout(()=>{child.kill("SIGKILL");reject(new Error(`wizard screen timeout ${index}/${steps.length}: ${output.slice(-1200)}`))},20000)
    child.stdout.on("data",chunk=>{
      output+=chunk.toString()
      while(index<steps.length){const [screen,keys]=steps[index],pos=output.indexOf(screen,cursor);if(pos<0)break;cursor=output.length;index++;child.stdin.write(keys)}
    })
    child.stderr.resume()
    child.on("error",error=>{clearTimeout(timer);reject(error)})
    child.on("close",code=>{clearTimeout(timer);if(code!==0||index!==steps.length)reject(new Error(`wizard exit=${code}, screens=${index}/${steps.length}: ${output.slice(-1200)}`));else resolve(output)})
  })
}

const down="\x1b[B"
test("compiled private WhatsApp CLI resolves a phone to an explicit canonical-LID grant, restarts natively, and cancels pending lookup", {skip:!utilLinux}, async t=>{
  const f=fixture(t)
  await mkdirSync(authDir(f.state),{recursive:true,mode:0o700})
  const auth=await useMultiFileAuthState(authDir(f.state))
  auth.state.creds.me={id:"15550000000@s.whatsapp.net",lid:"55500000000@lid",phoneNumber:"15550000000@s.whatsapp.net"}
  await auth.saveCreds()
  const output=await terminal(f,[["Select listening drivers"," \r"],["WhatsApp: allow only these conversations"," \r"],["Enter an exact LID", "+1 (555) 123-4567\r"],["Optional display label", "Example friend\r"],["881@lid", "\r"],["Save 1 permission choice", "\r"]])
  assert.match(output,/Listener selections saved privately/)
  const settings=readFileSync(directSettings(f.state),"utf8")
  const saved=JSON.parse(settings)
  assert.deepEqual(saved.listeners.map(({driver,account,chats})=>({driver,account,chats})),[{driver:"whatsapp",account:`whatsapp:${(await import("node:crypto")).createHash("sha256").update("namespace\0"+"55500000000@lid").digest("hex")}`,chats:[{kind:"direct",id:"881@lid",label:"Example friend"}]}])
  assert.doesNotMatch(settings,/15551234567|Fixture sender|ALL/)
  const lookupTrace=readFileSync(f.trace,"utf8").trim().split("\n").map(line=>JSON.parse(line))
  assert.deepEqual(lookupTrace.filter(x=>["phone-query","lid-query"].includes(x.kind)).map(x=>x.kind),["phone-query","lid-query"])
  assert.equal(lookupTrace.filter(x=>x.kind==="socket-end").length,2,"list and lookup sockets are finalized")
  assert.deepEqual(lookupTrace.filter(x=>x.kind==="connect").map(x=>x.purpose),["passive","passive"])
  assert.deepEqual(lookupTrace.filter(x=>["history","blocked-io","provider-import","plan","model","history-model","unexpected-model","send","unexpected-send"].includes(x.kind)),[])
  assert.deepEqual(lookupTrace.filter(x=>x.kind==="phone-query").map(x=>x.phone),["15551234567"])
  assert.doesNotMatch(settings,/15551234567/)

  writeFileSync(f.trace,"")
  const later=await terminal(f,[["Select listening drivers","\r"],["[DM] Example friend  (881@lid)","\r"],["Save 1 permission choice","\r"]])
  assert.match(later,/Listener selections saved privately/)
  assert.deepEqual(JSON.parse(readFileSync(directSettings(f.state),"utf8")).listeners[0].chats,[{kind:"direct",id:"881@lid",label:"Example friend"}])
  const laterTrace=readFileSync(f.trace,"utf8")
  assert.doesNotMatch(laterTrace,/phone-query|lid-query|history|contacts|chats-upsert/)

  writeFileSync(f.trace,"")
  const active=await new Promise((resolve,reject)=>{
    const child=f.command([],"start");let stdout="",stderr=""
    child.stdout.on("data",chunk=>stdout+=chunk);child.stderr.on("data",chunk=>stderr+=chunk)
    const timer=setTimeout(()=>{child.kill("SIGKILL");reject(new Error(`compiled listener timeout: ${stderr}`))},15000)
    const stopWhenSent=setInterval(()=>{try{if(readFileSync(f.trace,"utf8").includes('"kind":"send"')){clearInterval(stopWhenSent);child.kill("SIGTERM")}}catch{}},20)
    child.on("error",reject);child.on("close",code=>{clearTimeout(timer);clearInterval(stopWhenSent);if(code!==0)reject(new Error(`listener exit=${code}: ${stderr}`));else resolve(stdout+stderr)})
  })
  void active
  const traceText=readFileSync(f.trace,"utf8").trim()
  assert.notEqual(traceText,"","native adapter produced no fixture trace")
  const records=traceText.split("\n").map(line=>JSON.parse(line))
  assert.deepEqual(records.filter(x=>x.kind==="plan").map(x=>x.text),["hello there"],JSON.stringify(records))
  assert.deepEqual(records.filter(x=>x.kind==="connect").map(x=>x.purpose),["live"])
  assert.deepEqual(records.filter(x=>x.kind==="model").map(x=>x.text),["hello there"])
  assert.deepEqual(records.filter(x=>["blocked-io","history-model","unexpected-model","unexpected-send"].includes(x.kind)),[])
  assert.equal(records.filter(x=>x.kind==="history").length,1,"only the admitted runtime answer may request ambient history")
  assert.equal(records.filter(x=>x.kind==="foreign-body-read").length,0)
  assert.deepEqual(records.filter(x=>x.kind==="send").map(x=>[x.chat,x.quoteChat,x.quoteId,x.text]),[["881@lid","881@lid","allowed-1","🤖 Fixture reply"]])

  writeFileSync(f.trace,"")
  const prior=readFileSync(directSettings(f.state),"utf8")
  const cancelPromise=new Promise((resolve,reject)=>{
    const cmd=[process.execPath,"--import",f.preload,entry,"--list-chats"].map(quote).join(" ")
    const child=spawn("script",["-qfec",cmd,"/dev/null"],{cwd:f.dir,env:{...f.env,WA_MODE:"cancel"},stdio:["pipe","pipe","pipe"]})
    let output="",cursor=0,index=0
    const steps=[["Select listening drivers","\r"],["[DM] Example friend  (881@lid)",down+" \r"],["Enter an exact LID","+1 (555) 123-4567\r"]]
    const timer=setTimeout(()=>{child.kill("SIGKILL");reject(new Error(`cancel lookup timeout ${index}: ${output.slice(-500)}`))},15000)
    child.stdout.on("data",chunk=>{output+=chunk.toString();while(index<steps.length){const [screen,keys]=steps[index],pos=output.indexOf(screen,cursor);if(pos<0)break;cursor=output.length;index++;child.stdin.write(keys)}})
    child.stderr.resume();child.on("error",reject)
    const poll=setInterval(()=>{try{if(readFileSync(f.trace,"utf8").includes('"kind":"lid-query"')){clearInterval(poll);child.stdin.write("\x03")}}catch{}}
    ,20)
    child.on("close",code=>{clearTimeout(timer);clearInterval(poll);if(index!==steps.length)reject(new Error(`cancel wizard did not reach resolver: ${output.slice(-500)}`));else resolve({code,output})})
  })
  const cancelled=await cancelPromise
  assert.equal(cancelled.code,0)
  assert.match(cancelled.output,/Selection cancelled\. Nothing saved\./)
  assert.equal(readFileSync(directSettings(f.state),"utf8"),prior)
  await new Promise(resolve=>setTimeout(resolve,1400))
  assert.equal(readFileSync(directSettings(f.state),"utf8"),prior)
  const cancellationTrace=readFileSync(f.trace,"utf8")
  assert.match(cancellationTrace,/late-lid-result/)
  assert.doesNotMatch(cancellationTrace,/Listener selections saved privately|"kind":"(?:send|blocked-io|provider-import|plan|model|history-model|unexpected-model|unexpected-send|history)"/)
})

test("WhatsApp CLI preload records and blocks I/O even when the caller catches errors", t=>{
  const f=fixture(t)
  const script="import {Socket} from 'node:net'; import {spawn} from 'node:child_process'; try {await fetch('http://127.0.0.1:9')}catch{}; try {new Socket().connect(9,'127.0.0.1')}catch{}; try {spawn(process.execPath,['-e','process.exit(0)'])}catch{}"
  const probe=spawnSync(process.execPath,["--import",f.preload,"--input-type=module","-e",script],{cwd:f.dir,env:f.env,encoding:"utf8",timeout:5000})
  assert.equal(probe.status,0,probe.stderr)
  const records=readFileSync(f.trace,"utf8").trim().split("\n").map(line=>JSON.parse(line))
  assert.deepEqual(records,[{kind:"blocked-io",api:"fetch"},{kind:"blocked-io",api:"node:net:Socket.connect"},{kind:"blocked-io",api:"node:child_process:spawn"}])
})
