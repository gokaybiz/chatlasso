import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const entry = join(root, "dist/index.js")
const { builtinDrivers } = await import(pathToFileURL(join(root, "dist/operator/builtins.js")))
const driverModules = builtinDrivers.flatMap(driver => (driver.modulePaths ?? []).map(path => fileURLToPath(new URL(path, pathToFileURL(join(root, "dist/operator/builtins.js")))).replace(/\.ts$/u, ".js")))
const providerDirectory = new URL("../../dist/adapters/llms/", import.meta.url).href

function tree(path) {
  return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(item => {
    const child = join(path, item.name)
    return item.isDirectory() ? [item.name, tree(child)] : [item.name, readFileSync(child).toString("base64")]
  })
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "chat-lasso-built-cli-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, "home"), state = join(dir, "state")
  mkdirSync(home); mkdirSync(state)
  writeFileSync(join(home, "keep"), "home fixture\n")
  writeFileSync(join(state, "keep"), "state fixture\n")
  const guard = join(dir, "guard.mjs"), marker = join(dir, "attempts.jsonl")
  const forbidden = driverModules.map(pathToFileURL).map(url => url.href)
  writeFileSync(guard, `
import { appendFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { createRequire } from 'node:module'
const marker = process.env.CHAT_GUARD_MARKER
const forbidden = new Set(${JSON.stringify(forbidden)})
function record(kind) { appendFileSync(marker, kind + '\\n') }
function block(kind) { return (...args) => { record(kind); throw new Error('offline guard: ' + kind) } }
globalThis.fetch = block('fetch')
const require = createRequire(import.meta.url)
for (const name of ['node:child_process', 'node:net', 'node:tls', 'node:http', 'node:https']) {
  const api = require(name)
  for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork', 'connect', 'createConnection', 'request', 'get']) if (typeof api[key] === 'function') api[key] = block(name + ':' + key)
}
require('node:net').Socket.prototype.connect = block('node:net:Socket.connect')
syncBuiltinESMExports()
registerHooks({ resolve(specifier, context, nextResolve) {
  const result = nextResolve(specifier, context)
  if (forbidden.has(result.url) || result.url.startsWith(${JSON.stringify(providerDirectory)})) { record('import:' + result.url); throw new Error('offline guard: forbidden adapter import') }
  return result
} })
`)
  const before = [tree(home), tree(state)]
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CHAT_SUMMARIZER_STATE_DIR: state, CHAT_GUARD_MARKER: marker }
  const node = (args, extra = {}) => spawnSync(process.execPath, ["--import", guard, ...args], {
    cwd: dir, env: { ...env, ...extra }, encoding: "utf8", timeout: 15_000
  })
  const run = (args, extra) => node([entry, ...args], extra)
  const assertSafe = result => {
    assert.equal(readFileSync(marker, "utf8"), "", "guard observed an attempted I/O or adapter import")
    assert.deepEqual([tree(home), tree(state)], before, "help/passive commands changed isolated state")
    return result
  }
  writeFileSync(marker, "")
  return { dir, marker, node, run, assertSafe, before }
}

test("build identity is compiled into dist and Git-free builds use unknown", async t => {
  const info = await import(pathToFileURL(join(root, "dist/operator/build-info.js")))
  assert.match(info.commit, /^(?:[0-9a-f]{7,40}|unknown)$/iu)
  assert.match(info.builtAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)

  const dir = mkdtempSync(join(tmpdir(), "chat-lasso-no-git-build-"))
  try {
    mkdirSync(join(dir, "scripts"))
    cpSync(join(root, "scripts/write-build-info.mjs"), join(dir, "scripts/write-build-info.mjs"))
    const result = spawnSync(process.execPath, [join(dir, "scripts/write-build-info.mjs")], { cwd: dir, encoding: "utf8", timeout: 5000 })
    assert.equal(result.status, 0, result.stderr)
    const fallback = readFileSync(join(dir, "dist/operator/build-info.js"), "utf8")
    assert.match(fallback, /commit = "unknown"/u)
    assert.match(fallback, /builtAt = "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("active built CLI logs embedded build identity exactly once", async t => {
  const f = fixture(t)
  const driver = join(f.dir, "driver.mjs"), provider = join(f.dir, "provider.mjs")
  writeFileSync(driver, `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))}; export default {
    withSelection() { return this }, run: () => Effect.never,
    history: () => Effect.die("unused"), reply: () => Effect.die("unused")
  }`)
  writeFileSync(provider, `export default { planIntent: () => ({ kind: "help", text: null, window: null }), summarize: () => { throw Error("unused") } }`)
  const binding = createHash("sha256").update(driver).digest("hex")
  const folder = join(f.dir, "state", "operator")
  mkdirSync(folder, { mode: 0o700 })
  writeFileSync(join(folder, "listeners.json"), JSON.stringify({ version: 1, listeners: [
    { driver: "plugin:fixture", binding, chats: [{ kind: "group", id: "fixture-room" }] }
  ] }), { mode: 0o600 })
  const child = spawn(process.execPath, [entry], { cwd: f.dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(f.dir, "home"), CHAT_SUMMARIZER_STATE_DIR: join(f.dir, "state"),
    CHAT_DRIVER_PLUGINS: JSON.stringify({ fixture: driver }), CHAT_PROVIDER_MODULE: provider,
    AI_BOT_NAME: "Fixture", CHAT_WEATHER: "0", CHAT_CALCULATOR: "0" }, stdio: ["ignore", "ignore", "pipe"] })
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", chunk => { stderr += chunk })
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  const deadline = Date.now() + 10_000
  while (!stderr.includes("[chatlasso] Built:") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  if (!stderr.includes("[chatlasso] Built:")) child.kill("SIGKILL")
  else child.kill("SIGTERM")
  await exited
  const info = await import(pathToFileURL(join(root, "dist/operator/build-info.js")))
  assert.equal(stderr.split(`[chatlasso] Version: ${info.commit}`).length - 1, 1, stderr)
  assert.equal(stderr.split(`[chatlasso] Built: ${info.builtAt}`).length - 1, 1)
})

test("built CLI help and empty no-selection startup stay offline and leave state untouched", t => {
  const f = fixture(t)
  let result = f.assertSafe(f.run(["--help"]))
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ChatLasso/)
  result = f.assertSafe(f.run([]))
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /No conversations selected\. Nothing started\./)
})

test("built CLI does not import configured custom modules before selection", t => {
  const f = fixture(t)
  const driver = join(f.dir, "driver.mjs"), provider = join(f.dir, "provider.mjs")
  const trap = kind => `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(f.marker)}, ${JSON.stringify(kind + "\n")}); throw new Error('unexpected custom module import')`
  writeFileSync(driver, trap("custom-driver-import"))
  writeFileSync(provider, trap("custom-provider-import"))
  const configured = { CHAT_DRIVER_PLUGINS: JSON.stringify({ fixture: driver }), CHAT_PROVIDER_MODULE: provider }
  for (const args of [["--help"], []]) {
    const result = f.assertSafe(f.run(args, configured))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, args.length ? /ChatLasso/ : /No conversations selected\. Nothing started\./)
  }
  const absent = f.assertSafe(f.run([], {
    CHAT_DRIVER_PLUGINS: JSON.stringify({ fixture: join(f.dir, "missing-driver.mjs") }),
    CHAT_PROVIDER_MODULE: join(f.dir, "missing-provider.mjs")
  }))
  assert.equal(absent.status, 0, absent.stderr)
  assert.match(absent.stdout, /No conversations selected\. Nothing started\./)
  // Positive controls: these exact custom modules really would reveal an import, even if caught.
  for (const module of [driver, provider]) {
    const result = f.node(["--input-type=module", "-e", `try { await import(${JSON.stringify(pathToFileURL(module).href)}) } catch {}`])
    assert.equal(result.status, 0, result.stderr)
  }
  assert.equal(readFileSync(f.marker, "utf8"), "custom-driver-import\ncustom-provider-import\n")
})

test("built CLI requires explicit inspection and honors each registered capability offline", t => {
  const f = fixture(t)
  let result = f.assertSafe(f.run(["--session-info"]))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--session-info <driver>/)
  result = f.assertSafe(f.run(["--session-info", "not-registered"]))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not registered/)
  for (const driver of builtinDrivers) {
    result = f.assertSafe(f.run(["--session-info", driver.key]))
    if (driver.inspect) {
      assert.equal(result.status, 0, result.stderr)
      const metadata = JSON.parse(result.stdout)
      assert.ok(metadata !== null && typeof metadata === "object", "inspector must return JSON metadata")
      // Adapter-specific fields and credential-file presence are covered by source-level tests.
    } else {
      assert.equal(result.status, 1)
      assert.match(result.stderr, /does not support offline profile inspection/)
    }
  }
})

test("offline guard positive controls record attempted I/O and block adapter imports before effects", t => {
  const f = fixture(t)
  const io = f.node(["--input-type=module", "-e", "try { await fetch('https://example.invalid') } catch {}"])
  assert.equal(io.status, 0, io.stderr)
  assert.equal(readFileSync(f.marker, "utf8"), "fetch\n")
  const socket = f.node(["--input-type=module", "-e", "import { Socket } from 'node:net'; try { new Socket().connect(9, '127.0.0.1') } catch {}"])
  assert.equal(socket.status, 0, socket.stderr)
  assert.equal(readFileSync(f.marker, "utf8"), "fetch\nnode:net:Socket.connect\n")
  writeFileSync(f.marker, "")
  const adapter = driverModules[0]
  const imported = f.node(["--input-type=module", "-e", `try { await import(${JSON.stringify(adapter)}) } catch {}`])
  assert.equal(imported.status, 0, imported.stderr)
  assert.match(readFileSync(f.marker, "utf8"), /import:file:/)
  assert.equal(readFileSync(f.marker, "utf8").split("\n").length, 2, "forbidden import must be blocked before a second effect")
})
