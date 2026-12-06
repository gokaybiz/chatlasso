import assert from "node:assert/strict"
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { ChatInventory } from "../src/core/ports/chat-selection.js"
import { display, type PrivateTerminal, type Row } from "../src/operator/checkbox.js"
import { configureListeners, type SelectableDriver } from "../src/operator/configure.js"
import { preferences, readPreferences, savePreferences } from "../src/operator/preferences.js"
import { driverCatalog } from "../src/operator/drivers.js"
import { prepareListeners } from "../src/operator/listeners.js"
import { accountDirectory } from "../src/adapters/storage/state-paths.js"
import { loadProvider, providerSelection } from "../src/operator/providers.js"
import type { SummaryProvider } from "../src/core/bot.js"

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "chat-settings-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
function keyboard(choices: readonly number[][], inputs: readonly string[], check?: (rows: readonly Row[], title: string) => void): PrivateTerminal {
  let n = 0, m = 0
  return { choose: async (title, rows) => { check?.(rows, title); return choices[n++]! }, input: async () => {
    if (m >= inputs.length) throw Error("cancelled")
    return inputs[m++]
  } }
}
const entry = (key: string, value: ChatInventory): SelectableDriver => ({ key, label: key, discover: async () => value })
const direct = { kind: "direct", id: "unit", name: "Same" } as const, group = { kind: "group", id: "room", name: "Same" } as const
const manualDirect = { hint: "Exact peer", accepts: (s: string) => /^[1-9]\d*@lid$/u.test(s) }
const groupAuthor = { hint: "Exact authors", accepts: (s: string) => /^[1-9]\d*$/u.test(s) }
const empty = preferences({ version: 1, listeners: [] })

test("shared registries accept future keys and account namespaces safely; missing required account fails before load", async () => {
  const synthetic = {
    key: "synthetic", label: "Synthetic", requiresAccount: true,
    load: async () => { throw new Error("must not load") }
  }
  const catalog = driverCatalog({}, undefined, [synthetic])
  assert.equal(catalog.get("synthetic").key, "synthetic")
  assert.equal(preferences({ version: 1, listeners: [{ driver: "synthetic", chats: [{ kind: "group", id: "room" }] }] }).listeners[0]?.driver, "synthetic")
  const root = "/tmp/private-state"
  assert.equal(accountDirectory("synthetic", root), join(root, "synthetic-account-default"))
  assert.equal(accountDirectory("whatsapp", root), join(root, "whatsapp-account-default"))
  for (const bad of ["", "../x", "/x", "x/y", "x\\\\y", "x\u0000y", "UPPER", "constructor", "prototype"]) assert.throws(() => accountDirectory(bad, root))
  await assert.rejects(prepareListeners(catalog, preferences({ version: 1, listeners: [
    { driver: "synthetic", chats: [{ kind: "group", id: "room" }] }
  ] })), /requires a bound account/)
  let providerLoads = 0
  const providerRegistration = { key: "synthetic", load: async () => {
    providerLoads++
    return { planIntent: () => undefined } as unknown as SummaryProvider
  } }
  const env = { CHAT_MODEL_TRANSPORT: "synthetic", CHAT_MODEL: "fixture" }
  assert.equal(providerSelection(env, [providerRegistration]).kind, "transport")
  assert.equal(providerLoads, 0)
  await loadProvider(env, [providerRegistration])
  assert.equal(providerLoads, 1)

  let first = 0, second = 0
  const duplicate = [
    { key: "same", load: async () => { first++; throw Error("unexpected factory") } },
    { key: "same", load: async () => { second++; throw Error("unexpected factory") } }
  ]
  await assert.rejects(loadProvider({ CHAT_MODEL_TRANSPORT: "same", CHAT_MODEL: "fixture" }, duplicate), /Duplicate provider registration key/)
  assert.deepEqual([first, second], [0, 0])
  for (const invalid of ["", "../bad", "Upper"]) {
    assert.throws(() => providerSelection({ CHAT_PROVIDER_MODULE: "./trusted.mjs" }, [{ key: invalid, load: async () => { throw Error("unexpected") } }]), /Invalid provider registration key/)
  }
  assert.throws(() => providerSelection({ CHAT_PROVIDER_MODULE: "./trusted.mjs" }, [{ key: "valid", load: undefined as never }]), /factory must be callable/)
})

test("driver registries reject duplicate, invalid and noncallable entries before loading", () => {
  let loads = 0
  const registration = (key: string) => ({ key, label: key, load: async () => { loads++; throw Error("unexpected driver load") } })
  assert.throws(() => driverCatalog({}, undefined, [registration("same"), registration("same")]), /Duplicate driver registration key/)
  for (const key of ["", "../bad", "Upper", "constructor", "plugin:alias"]) {
    assert.throws(() => driverCatalog({}, undefined, [registration(key)]), /Invalid driver registration key/)
  }
  assert.throws(() => driverCatalog({}, undefined, [{ key: "valid", label: "Valid", load: undefined as never }]), /factory must be callable/)
  assert.equal(loads, 0)
})

test("checkboxes save exact choices and separate sender grants; changed account cannot inherit an old grant", async t => {
  const dir = await temp(t), tg = entry("telegram", { account: "test-A", chats: [direct, group], groupAuthor })
  const wa = entry("whatsapp", { account: "test-B", chats: [group], manualDirect })
  const settings = await configureListeners([tg, wa], undefined, keyboard([[0, 1], [1], [0, 1], [0, 1]], ["12,21", "99@lid", ""], (rows, title) => {
    if (title.startsWith("telegram:")) assert.deepEqual(rows.map(r => [r.checked, r.label]), [[false, "[DM] Same  (unit)"], [false, "[Group] Same  (room)"]])
  }))
  assert.deepEqual(settings.listeners.map(l => l.chats), [[{ kind: "group", id: "room", authors: ["12", "21"] }],
    [{ kind: "group", id: "room" }, { kind: "direct", id: "99@lid" }]])
  await savePreferences(dir, settings, undefined)
  const stored = join(dir, "operator", "listeners.json")
  assert.equal((await lstat(stored)).mode & 0o777, 0o600)
  assert.equal((await lstat(join(dir, "operator"))).mode & 0o777, 0o700)
  assert.doesNotMatch(await readFile(stored, "utf8"), /Same|Exact peer/)
  const previous = await readPreferences(dir)
  assert.deepEqual(previous, settings)
  const replace = entry("telegram", { account: "replacement", chats: [group], groupAuthor })
  await assert.rejects(configureListeners([replace, wa], previous, keyboard([[0, 1], [0]], ["*"], (rows, title) => {
    if (title.startsWith("telegram:")) assert.equal(rows[0]?.checked, false)
  })), /authorized sender/)
  assert.deepEqual(await readPreferences(dir), previous)
  const revoked = await configureListeners([tg, wa], previous, keyboard([[1], [1]], [""], (rows, title) => {
    if (title.startsWith("whatsapp:")) assert.equal(rows[1]?.checked, true, "exact manual DM remains independently editable")
  }))
  await savePreferences(dir, revoked, previous)
  assert.deepEqual(revoked.listeners.map(l => [l.driver, l.chats]), [["whatsapp", [{ kind: "direct", id: "99@lid" }]]])
  await assert.rejects(savePreferences(dir, settings, previous), /changed/)
  await assert.rejects(configureListeners([], revoked, keyboard([[]], [""])), /cancelled/)
  await savePreferences(dir, await configureListeners([], revoked, keyboard([[]], ["NONE"])), revoked)
  assert.deepEqual(await readPreferences(dir), empty, "an intentionally saved empty list is not absence")
  assert.deepEqual(await readdir(join(dir, "operator")), ["listeners.json"])
})

test("account-wide wildcard is one explicit verified choice; narrowing and account changes never inherit it", async () => {
  const who = (account:string) => entry("telegram",{account, allChats:true, chats:[group]})
  const picked = await configureListeners([who("user:1")],undefined,keyboard([[0],[1]],["ALL",""]))
  assert.deepEqual(picked.listeners[0]?.chats,[{kind:"all",id:"*"}])
  for(const payload of [{chats:[{kind:"all",id:"*"}]}, {account:"user:1",chats:[{kind:"all",id:"*"},group]}, {account:"user:1",chats:[{kind:"all",id:"*",authors:["actor"]}]}])
    assert.throws(()=>preferences({version:1,listeners:[{driver:"plugin:unit",...payload}]}))
  await assert.rejects(configureListeners([who("user:1")],picked,keyboard([[0],[0,1]],[])),/either/)
  await assert.rejects(configureListeners([who("user:1")],picked,keyboard([[0],[1]],[""])),/cancelled/)
  const narrow = await configureListeners([who("user:2")],picked,keyboard([[0],[0]],[""],(rows,title)=>{
    if (title.startsWith("telegram:")) assert.equal(rows.at(-1)?.checked,false)
  }))
  assert.deepEqual(narrow.listeners[0],{driver:"telegram",account:"user:2",chats:[{kind:"group",id:"room"}]})
})

test("invalid/corrupt, linked or nonprivate preferences never become fallback; failed writes keep current grants", async t => {
  const root = await temp(t), dir = join(root, "operator"), file = join(dir, "listeners.json")
  assert.equal(await readPreferences(root), undefined)
  await mkdir(dir, { mode: 0o700 })
  await writeFile(file, "bad-secret", { mode: 0o600 })
  await assert.rejects(readPreferences(root), { message: /invalid or not private/ })
  await assert.rejects(savePreferences(root, empty, undefined))
  assert.equal(await readFile(file, "utf8"), "bad-secret")
  await writeFile(file, JSON.stringify(empty)); await chmod(file, 0o644)
  await assert.rejects(readPreferences(root))
  await rm(file); await symlink(join(dir, "missing"), file)
  await assert.rejects(readPreferences(root)); await assert.rejects(savePreferences(root, empty, undefined))
  await rm(file); await chmod(dir, 0o775); await assert.rejects(readPreferences(root))
  await rm(dir, { recursive: true }); await symlink(root, dir); await assert.rejects(readPreferences(root))
  assert.deepEqual(await readdir(root), ["operator"])
})

test("strict settings, manual peers, duplicate displays and control characters", async () => {
  const chat = { kind: "group", id: "ok" }
  for (const chats of [[{ ...chat, id: "*" }], [chat, chat], [{ ...chat, author: "typo" }], [{ ...chat, authors: [] }],
    [{ ...chat, id: "constructor" }], [{ ...chat, id: "x\u001by" }], [{ ...chat, kind: "direct", authors: ["one"] }]]) {
    assert.throws(() => preferences({ version: 1, listeners: [{ driver: "plugin:demo", chats }] }))
  }
  for (const driver of ["/tmp/module", "plugin:../other", "__proto__"])
    assert.throws(() => preferences({ version: 1, listeners: [{ driver, chats: [chat] }] }))
  assert.throws(() => preferences({ version: 2, listeners: [] }))
  assert.equal(display("X\x1b[2J\n\u202eB"), "X [2J  B")
  await assert.rejects(configureListeners([entry("whatsapp", { account: "a", chats: [], manualDirect })], undefined,
    keyboard([[0], [0]], ["*@lid"])), /Invalid direct/)
  await assert.rejects(configureListeners([entry("plugin:x", { chats: [group, group] })], undefined, keyboard([[0]], [])), /ambiguous/)
  const { get } = driverCatalog({ CHAT_DRIVER_PLUGINS: '{"aux":"./not-installed-example.mjs"}', CHAT_DRIVER_MODULE: "./not-installed-example.mjs" })
  assert.match(get("plugin:aux").binding!, /^[a-f0-9]{64}$/u)
  assert.throws(() => get("../unknown"), /not registered/)
  assert.throws(() => driverCatalog({ CHAT_DRIVER_PLUGINS: '{"a":"./same","b":"./same"}' }), /Duplicate/)
})
