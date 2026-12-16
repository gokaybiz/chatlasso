import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { selectedFixture } from "./selected-fixture.js"

const exec = promisify(execFile)
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url))
const cli = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) => exec(process.execPath,
  ["--import", import.meta.resolve("tsx"), entry, ...args], { cwd, env: { PATH: process.env.PATH, HOME: cwd, AI_BOT_NAME: "Gokai", ...extra }, timeout: 15_000 })
const temp = async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "chat-public-cli-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test("CLI help identifies ChatLasso, not a hardcoded bot account", async t => {
  const cwd = await temp(t)
  const { stdout } = await cli(cwd, ["--help"], { AI_BOT_NAME: "" })
  assert.match(stdout, /^ChatLasso — /)
  assert.match(stdout, /AI_BOT_NAME sets the public handle/)
  assert.deepEqual(await readdir(cwd), [])
})

test("--session-info requires an explicitly registered inspection capability and reads metadata only", async t => {
  const cwd = await temp(t)
  await assert.rejects(cli(cwd, ["--session-info"]), { code: 1, stderr: /--session-info <driver>/ })
  await assert.rejects(cli(cwd, ["--session-info", "telegram"]), { code: 1, stderr: /does not support offline profile inspection/ })
  const defaults = JSON.parse((await cli(cwd, ["--session-info", "whatsapp"])).stdout)
  assert.equal(defaults.authDir, join(cwd, ".chat-summarizer", "whatsapp-account-default", "auth"))
  assert.equal(defaults.credentialsFileStatus, "missing")
  assert.deepEqual(await readdir(cwd), [])
  const dir = join(cwd, "override", "whatsapp-account-default", "auth")
  await mkdir(dir, { recursive: true })
  const file = join(dir, "creds.json")
  // Deliberately not valid JSON. The CLI must report presence, not inspect or re-save identity data.
  await writeFile(file, "private-marker", { mode: 0o000 })
  const { stdout, stderr } = await cli(cwd, ["--session-info", "whatsapp"], { CHAT_SUMMARIZER_STATE_DIR: "override" })
  assert.equal(JSON.parse(stdout).credentialsFile, file)
  assert.equal(JSON.parse(stdout).credentialsFileStatus, "present")
  assert.doesNotMatch(stdout + stderr, /private-marker|SQLite/)
  assert.deepEqual(await readdir(dir), ["creds.json"])
  assert.deepEqual(await readdir(dir), ["creds.json"])
  const legacy = join(cwd, "override", "account-default")
  await mkdir(legacy, { mode: 0o700 })
  await writeFile(join(legacy, "marker"), "untouched", { mode: 0o600 })
  const afterLegacy = JSON.parse((await cli(cwd, ["--session-info", "whatsapp"], { CHAT_SUMMARIZER_STATE_DIR: "override" })).stdout)
  assert.equal(afterLegacy.credentialsFile, join(cwd, "override", "whatsapp-account-default", "auth", "creds.json"))
  assert.deepEqual(await readdir(legacy), ["marker"])
})

test("custom driver and provider are independent; ambiguous transports fail closed before dispatch", async t => {
  const cwd = await temp(t)
  const driver = fileURLToPath(new URL("../examples/feed.ts", import.meta.url))
  const provider = join(cwd, "provider.mjs")
  await writeFile(provider, `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))}; export default { planIntent: () => Effect.succeed({kind:"summary",window:"2",text:null}), summarize: () => Effect.succeed({ participants: [], discussions: [], events: ["offline plugin"] }) }`)
  const env = { ...await selectedFixture(cwd, driver), CHAT_PROVIDER_MODULE: provider, CODEX_BIN: join(cwd, "does-not-exist"), OPENAI_API_KEY: "synthetic-only" }
  const result = await cli(cwd, [], env)
  assert.match(result.stdout, /offline plugin/)
  const marker = join(cwd, "driver-loaded")
  const sideEffectDriver = join(cwd, "driver.mjs")
  await writeFile(sideEffectDriver, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "loaded"); export default { run(){}, history(){}, reply(){} }`)
  await assert.rejects(cli(cwd, [], { ...env, CHAT_DRIVER_PLUGINS: JSON.stringify({ fixture: sideEffectDriver }), CHAT_MODEL_TRANSPORT: "responses" }), { code: 1, stderr: /not both/ })
  assert.equal((await readdir(cwd)).includes("driver-loaded"), false)
  await assert.rejects(cli(cwd, [], { ...env, CHAT_PROVIDER_MODULE: undefined, CHAT_MODEL_TRANSPORT: "openai", CHAT_MODEL: "fixture", OPENAI_API_KEY: "" }), { code: 1, stderr: /OPENAI_API_KEY is required/ })
  const moduleMarker = join(cwd, "provider-loaded")
  const markedProvider = join(cwd, "marked-provider.mjs")
  await writeFile(markedProvider, `import {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(moduleMarker)},"loaded");export default {summarize(){},planIntent(){}}`)
  await assert.rejects(cli(cwd, [], { ...env, CHAT_PROVIDER_MODULE: markedProvider, CHAT_MODEL_EFFORT: "high" }), { code: 1, stderr: /custom modules own effort/ })
  assert.equal((await readdir(cwd)).includes("provider-loaded"), false)
  assert.equal((await readdir(cwd)).includes("driver-loaded"), false)
  const help = await cli(cwd, ["--help"], { CHAT_MODEL_TRANSPORT: "responses" })
  assert.match(help.stdout, /Provider adapters may require their own credentials/)
})

test("CLI passes the configured persona to a name-addressed standalone chat, rejecting invalid active configs before plugins load", async t => {
  const cwd = await temp(t), driver = join(cwd,"driver.mjs"), provider = join(cwd,"provider.mjs")
  const imports = `import {Effect} from ${JSON.stringify(import.meta.resolve("effect"))};`
  await writeFile(driver, imports + `export default {withSelection(){return this},run:emit=>Effect.sync(()=>emit({id:"q",chatId:"room",threadId:"room",timestamp:1,
    speaker:"Peer",text:"@gOkAi 4+4=?",historical:false,fromSelf:false,isDirect:false,mentionsSelf:false})),history:()=>Effect.die("unexpected history"),
    reply:(r,text)=>Effect.sync(()=>console.log(JSON.stringify({replyTo:r.id,text})))}`)
  await writeFile(provider, imports + `export default {summarize:()=>Effect.die("unexpected summary"),
    planIntent:()=>Effect.succeed({kind:"chat",window:null,text:null}), answerGeneral:(q,ctx)=>Effect.succeed({status:"answered",answer:[ctx.botName,ctx.mood,q].join(" | ")})}`)
  const env = {AI_BOT_NAME:"@Gokai",MOOD:"playful",...await selectedFixture(cwd,driver,"room"),CHAT_PROVIDER_MODULE:provider,CODEX_BIN:"no-real-model"}
  const active = await cli(cwd,[],env)
  assert.deepEqual(JSON.parse(active.stdout),{replyTo:"q",text:"Gokai | playful | @gOkAi 4+4=?"})
  const invalid = {...env,CHAT_DRIVER_PLUGINS:JSON.stringify({fixture:join(cwd,"must-not-load.mjs")})}
  await assert.rejects(cli(cwd,[],{...invalid,MOOD:"invented"}),{code:1,stderr:/MOOD must be one of/})
  await assert.rejects(cli(cwd,[],{...invalid,AI_BOT_NAME:"@not a handle"}),{code:1,stderr:/AI_BOT_NAME/})
  await assert.rejects(cli(cwd,[],{...invalid,CHAT_PROVIDER_MODULE:undefined,CHAT_MODEL_TRANSPORT:"openai",CHAT_MODEL:"fixture",OPENAI_API_KEY:"synthetic",CHAT_MODEL_EFFORT:""}),{code:1,stderr:/CHAT_MODEL_EFFORT/})
  assert.match((await cli(cwd,["--help"],{...invalid,MOOD:"invented"})).stdout,/AI_BOT_NAME/)
})

test("a legacy allow-all flag cannot activate WhatsApp, even with one listed group", async t => {
  const cwd = await temp(t)
  const {stdout} = await cli(cwd, [], { WHATSAPP_ALLOW_ALL: "1", WHATSAPP_ALLOWED_CHATS: "123456@g.us",
    CHAT_DRIVER_MODULE: "./must-not-load.mjs", TELEGRAM_ALLOWED_GROUPS: '{"chat:44":["72"]}', CHAT_PROVIDER_MODULE: "./must-not-load.mjs", CHAT_MODEL_EFFORT: "not-an-effort" })
  assert.match(stdout, /Nothing started.*--list-chats/)
  assert.deepEqual(await readdir(cwd), [])
  const passive = await cli(cwd, [], { CHAT_LISTEN_ONLY: "1", CHAT_MODEL_EFFORT: "not-an-effort", CHAT_PROVIDER_MODULE: "./not-installed.mjs" })
  assert.match(passive.stdout, /Nothing started/)
  const help = await cli(cwd, ["--help"], { CHAT_MODEL_EFFORT: "not-an-effort" })
  assert.match(help.stdout, /CHAT_MODEL_EFFORT/)
})

test("CLI accepts a provider independently of its driver and never loads providers for passive commands", async t => {
  const cwd = await temp(t)
  const file = join(cwd, "provider.mjs")
  await writeFile(file, `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};\nexport default { planIntent: () => Effect.succeed({kind:"summary",window:"2",text:null}), summarize: transcript => Effect.succeed({ participants: [], discussions: [], events: ['records=' + JSON.parse(transcript).length] }) }`)
  const env = { ...await selectedFixture(cwd, fileURLToPath(new URL("../examples/feed.ts", import.meta.url))), CHAT_PROVIDER_MODULE: file, CODEX_BIN: "does-not-exist", CHAT_MAX_TIME_MESSAGES: "20000" }
  const { stdout, stderr } = await cli(cwd, [], env)
  assert.match(stdout, /engineering\/release#3/)
  assert.match(stdout, /records=2/)
  assert.doesNotMatch(stderr, /SQLite|WhatsApp/)
  await assert.rejects(cli(cwd, [], { ...env, CHAT_LISTEN_ONLY: "1", CHAT_MODEL_EFFORT: "not-an-effort" }), { code: 1, stderr: /does not implement listen-only mode/ })
  const invalid = { ...env, CHAT_PROVIDER_MODULE: join(cwd, "broken.mjs") }
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize: false }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, answer: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, selectEvidence: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, answerExamples: 1 }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /answerExamples/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, reviewAnswer: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, windowReasoner: { plan() {}, write() {} } }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /windowReasoner requires plan, write and check/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, answerGeneral: false }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /answerGeneral/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, planFollowUp: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, verifyFollowUp: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, planIntent: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, pickMemories: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await assert.rejects(cli(cwd, [], { ...env, CHAT_MAX_TIME_MESSAGES: "no-limit" }), { code: 1, stderr: /CHAT_MAX_TIME_MESSAGES/ })
  await assert.rejects(cli(cwd, [], { ...env, CHAT_MAX_TIME_MESSAGES: "20001" }), { code: 1, stderr: /no greater than 20000/ })
  const result = await cli(cwd, ["--setup","plugin:fixture"], { ...invalid, CHAT_PROVIDER_MODULE: "./not-installed.mjs", CHAT_MODEL_TRANSPORT: "responses" })
  assert.match(result.stdout, /does not require interactive setup/)
  const help = await cli(cwd, ["--help"], { CHAT_MODEL_TRANSPORT: "responses" })
  assert.match(help.stdout, /Active listeners require explicit CHAT_MODEL_TRANSPORT/)
  assert.match(help.stdout, /@Gokai catch me up/)
  assert.doesNotMatch(help.stdout, /CHAT_INTERACTION_MODE|\/ask\b|\/summarize\b/)
  await assert.rejects(cli(cwd, [], { ...env, AI_BOT_NAME: "", CHAT_DRIVER_PLUGINS: '{"fixture":"./not-loaded.mjs"}' }), { code: 1, stderr: /AI_BOT_NAME/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default {summarize(){}}")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /planIntent/ })
  const malformedDriver = join(cwd, "malformed-driver.mjs")
  await writeFile(malformedDriver, "export default { run() {}, history() {}, reply() {}, memoryIdentity: true }")
  await assert.rejects(cli(cwd, [], { ...await selectedFixture(cwd,malformedDriver), CHAT_PROVIDER_MODULE: file }), { code: 1, stderr: /ChatDriver/ })
  assert.match(help.stdout, /Counts 1-20000/)
  await assert.rejects(cli(cwd, [], { ...env, CHAT_PROVIDER_MODULE: undefined, CHAT_MODEL_TRANSPORT: "typo", CHAT_MODEL: "fixture" }), { code: 1, stderr: /CHAT_MODEL_TRANSPORT=codex or openai/ })
})
