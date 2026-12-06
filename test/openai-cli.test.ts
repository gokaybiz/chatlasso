import assert from "node:assert/strict"
import { test } from "node:test"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { selectedFixture } from "./selected-fixture.js"

const exec = promisify(execFile)
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url))
test("mocked OpenAI CLI completes finite-feed planning, generation, and native reply without Codex", async t => {
  const home = await mkdtemp(join(tmpdir(), "chat-openai-cli-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const preload = join(home, "fetch.mjs")
  const requests = join(home, "requests.json")
  await writeFile(preload, `import {writeFileSync} from "node:fs"; const seen=[]; globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(String(init.body)); seen.push(request); writeFileSync(${JSON.stringify(requests)}, JSON.stringify(seen)); const properties = request.text.format.schema.properties;
    const value = properties.needle
      ? {kind:"summary",window:"2",text:null,needle:null}
      : properties.participants
        ? {participants:[],events:["mocked OpenAI summary"],discussions:[]}
        : {status:"answered",answer:"Mocked answer"};
    return new Response(JSON.stringify({status:"completed",output:[{type:"message",status:"completed",role:"assistant",content:[{type:"output_text",text:JSON.stringify(value)}]}]}),{status:200});
  };`)
  const driver = fileURLToPath(new URL("../examples/feed.ts", import.meta.url))
  const fixture = await selectedFixture(home, driver)
  const env = { PATH: process.env.PATH, HOME: home, ...fixture, AI_BOT_NAME: "Gokai",
    CHAT_MODEL_TRANSPORT: "openai", CHAT_MODEL: "fixture-model", CHAT_MODEL_EFFORT: "low", OPENAI_API_KEY: "synthetic-test-key",
    CODEX_BIN: join(home, "must-not-exist"), NODE_OPTIONS: `--import=${preload}` }
  const result = await exec(process.execPath, ["--import", import.meta.resolve("tsx"), entry], { cwd: home, env, timeout: 20_000 })
  assert.match(result.stdout, /reply to engineering\/release#3/)
  assert.match(result.stdout, /mocked OpenAI summary/)
  assert.doesNotMatch(result.stdout + result.stderr, /must-not-exist|Codex CLI/)
  const sent = JSON.parse(await (await import("node:fs/promises")).readFile(requests, "utf8")) as Array<{ reasoning?: { effort: string } }>
  assert.ok(sent.length > 0)
  assert.ok(sent.every(request => request.reasoning?.effort === "low"))
})
