import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

test("one-shot CLI exits after driver cleanup even with a referenced SDK timer", async t => {
  const dir = await mkdtemp(join(tmpdir(), "summarizer-lifecycle-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const module = join(dir, "driver.mjs")
  await writeFile(module, `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
    const setup = Effect.promise(async () => { setInterval(() => {}, 60000); await new Promise(r => setTimeout(r, 10)); console.log('saved') });
    export default { setup, listChats: Effect.as(setup,[{id:'one',name:'test'}]), run(){}, history(){}, reply(){} }`)
  const env = { PATH: process.env.PATH, HOME: dir, CHAT_DRIVER_MODULE: module }
  // An older driver cannot accidentally fall through to active mode.
  await assert.rejects(exec(process.execPath, ["--import", "tsx", "src/index.ts"], {
    env: { ...env, CHAT_LISTEN_ONLY: "1" }, timeout: 15_000
  }), { code: 1, stderr: /does not implement listen-only mode/ })
  for (const [command, output] of [["--setup", /saved[\s\S]*Driver setup complete/], ["--list-chats", /"id": "one"/]] as const) {
    const { stdout } = await exec(process.execPath, ["--import", "tsx", "src/index.ts", command], { env, timeout: 15_000, killSignal: "SIGKILL" })
    assert.match(stdout, output)
  }
})
