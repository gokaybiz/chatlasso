import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const exec = promisify(execFile)
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url))
const cli = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) => exec(process.execPath,
  ["--import", import.meta.resolve("tsx"), entry, ...args], { cwd, env: { PATH: process.env.PATH, HOME: cwd, ...extra }, timeout: 15_000 })
const temp = async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "chat-public-cli-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test("--session-info resolves the active profile offline, without creating or reading credentials", async t => {
  const cwd = await temp(t)
  const defaults = JSON.parse((await cli(cwd, ["--session-info"])).stdout)
  assert.equal(defaults.authDir, join(cwd, ".chat-summarizer", "account-default", "auth"))
  assert.equal(defaults.credentialsFileStatus, "missing")
  assert.deepEqual(await readdir(cwd), [])
  const dir = join(cwd, "override", "account-default", "auth")
  await mkdir(dir, { recursive: true })
  const file = join(dir, "creds.json")
  // Deliberately not valid JSON. The CLI must report presence, not inspect or re-save identity data.
  await writeFile(file, "private-marker", { mode: 0o000 })
  const { stdout, stderr } = await cli(cwd, ["--session-info"], { CHAT_SUMMARIZER_STATE_DIR: "override" })
  assert.equal(JSON.parse(stdout).credentialsFile, file)
  assert.equal(JSON.parse(stdout).credentialsFileStatus, "present")
  assert.doesNotMatch(stdout + stderr, /private-marker|SQLite/)
  assert.deepEqual(await readdir(dir), ["creds.json"])
})

test("a key alone leaves Codex selected; explicit responses uses only the one-shot API", async t => {
  const cwd = await temp(t), codex = join(cwd, "codex-fixture"), mock = join(cwd, "offline-fetch.mjs")
  const value = (event: string) => ({ participants: [], events: [event], discussions: [] })
  await writeFile(codex, `#!/usr/bin/env node\nconst a=process.argv;require('node:fs').writeFileSync(a[a.indexOf('--output-last-message')+1],${JSON.stringify(JSON.stringify(value("subscription fixture")))})`, { mode: 0o700 })
  await writeFile(mock, `globalThis.fetch=async (url,init)=>{
    const b=JSON.parse(init.body);if(url!=="https://api.openai.com/v1/responses"||b.tools.length||b.tool_choice!=="none")throw Error("unexpected request");
    return new Response(JSON.stringify({status:"completed",output:[{type:"message",role:"assistant",status:"completed",
      content:[{type:"output_text",text:${JSON.stringify(JSON.stringify(value("response-only fixture")))} }]}]}))
  }`)
  const run = (override: NodeJS.ProcessEnv) => exec(process.execPath, ["--import", mock, "--import", import.meta.resolve("tsx"), entry], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, CHAT_DRIVER_MODULE: fileURLToPath(new URL("../examples/feed.ts", import.meta.url)),
      OPENAI_API_KEY: "synthetic-only", CODEX_BIN: codex, ...override }, timeout: 15_000
  })
  const defaultRun = await run({})
  assert.match(defaultRun.stdout, /subscription fixture/); assert.doesNotMatch(defaultRun.stdout, /response-only fixture/)
  const strict = await run({ CHAT_MODEL_TRANSPORT: "responses", CODEX_BIN: join(cwd, "does-not-exist") })
  assert.match(strict.stdout, /response-only fixture/); assert.doesNotMatch(strict.stdout, /subscription fixture/)
})

test("a legacy allow-all flag cannot activate WhatsApp, even with one listed group", async t => {
  const cwd = await temp(t)
  await assert.rejects(cli(cwd, [], { WHATSAPP_ALLOW_ALL: "1", WHATSAPP_ALLOWED_CHATS: "123456@g.us" }),
    { code: 1, stderr: /WHATSAPP_ALLOW_ALL is no longer supported/ })
  assert.deepEqual(await readdir(cwd), [])
})

test("CLI accepts a provider independently of its driver and never loads providers for passive commands", async t => {
  const cwd = await temp(t)
  const file = join(cwd, "provider.mjs")
  await writeFile(file, `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};\nexport default { summarize: transcript => Effect.succeed({ participants: [], discussions: [], events: ['records=' + JSON.parse(transcript).length] }) }`)
  const env = { CHAT_DRIVER_MODULE: fileURLToPath(new URL("../examples/feed.ts", import.meta.url)), CHAT_PROVIDER_MODULE: file, CODEX_BIN: "does-not-exist" }
  const { stdout, stderr } = await cli(cwd, [], env)
  assert.match(stdout, /engineering\/release#3/)
  assert.match(stdout, /records=2/)
  assert.doesNotMatch(stderr, /SQLite|WhatsApp/)
  const invalid = { ...env, CHAT_PROVIDER_MODULE: join(cwd, "broken.mjs") }
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize: false }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, answer: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await writeFile(invalid.CHAT_PROVIDER_MODULE, "export default { summarize() {}, selectEvidence: true }")
  await assert.rejects(cli(cwd, [], invalid), { code: 1, stderr: /SummaryProvider/ })
  await assert.rejects(cli(cwd, [], { ...env, CHAT_MAX_TIME_MESSAGES: "no-limit" }), { code: 1, stderr: /CHAT_MAX_TIME_MESSAGES/ })
  const result = await cli(cwd, ["setup"], { ...invalid, CHAT_PROVIDER_MODULE: "./not-installed.mjs", CHAT_MODEL_TRANSPORT: "responses" })
  assert.match(result.stdout, /does not require interactive setup/)
  const help = await cli(cwd, ["--help"], { CHAT_MODEL_TRANSPORT: "responses" })
  assert.match(help.stdout, /externally billed/)
  const active = { CHAT_DRIVER_MODULE: env.CHAT_DRIVER_MODULE, CHAT_MODEL_TRANSPORT: "responses" }
  await assert.rejects(cli(cwd, [], active), { code: 1, stderr: /requires OPENAI_API_KEY/ })
  await assert.rejects(cli(cwd, [], { ...active, CHAT_PROVIDER_MODULE: file, OPENAI_API_KEY: "synthetic" }), { code: 1, stderr: /cannot be combined/ })
  await assert.rejects(cli(cwd, [], { ...active, CHAT_MODEL_TRANSPORT: "typo" }), { code: 1, stderr: /must be codex or responses/ })
})
