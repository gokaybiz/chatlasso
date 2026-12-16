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
import type { SummaryProvider, ChatDriver, ChatMessage } from "../src/core/bot.js"
import { Effect } from "effect"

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

test("scoped listeners preserve optional quote support and reject clones and foreign archived targets", async () => {
  const request: ChatMessage = { chatId: "room", threadId: "room", id: "2", replyToId: "1", timestamp: 200, sequence: 2,
    speaker: "Human", speakerKey: "author", text: "follow-up", fromSelf: false, isDirect: false, mentionsSelf: false, historical: false }
  const original: ChatMessage = { ...request, id: "1", replyToId: undefined, timestamp: 100, sequence: 1,
    speaker: "Human", text: "archived original", historical: true }
  let result: ChatMessage = original, calls = 0
  const base = {
    run: (emit: (message: ChatMessage) => void) => Effect.sync(() => emit(request)),
    history: () => Effect.succeed({ messages: [], complete: false }),
    reply: () => Effect.void,
    quotedOriginal: () => Effect.sync(() => { calls++; return result }),
    withSelection: () => base
  } as unknown as ChatDriver
  const trace: Array<{ stage: string; outcome: string; driverKey?: string }> = []
  const entry = { key: "fake", label: "fake", load: async () => base }
  const listeners = await prepareListeners({ get: () => entry }, preferences({ version: 1, listeners: [{ driver: "fake", chats: [{ kind: "group", id: "room" }] }] }), event => trace.push(event))
  const scoped = listeners[0]!.driver
  const emitted: ChatMessage[] = []
  await Effect.runPromise(scoped.run(message => emitted.push(message)))
  assert.deepEqual(trace.map(event => [event.stage, event.outcome, event.driverKey]), [["scope-guard", "admitted", "fake"]])
  assert.equal(typeof scoped.quotedOriginal, "function")
  assert.equal((await Effect.runPromise(scoped.quotedOriginal!(emitted[0]!)))?.text, "archived original")
  assert.equal(calls, 1)
  await assert.rejects(Effect.runPromise(scoped.quotedOriginal!({ ...emitted[0]! })), /outside the selected conversation/)
  assert.equal(calls, 1)
  let bodyReads = 0
  result = { ...original, chatId: "foreign", threadId: "foreign" }
  Object.defineProperty(result, "text", { get() { bodyReads++; throw Error("foreign body opened") } })
  await assert.rejects(Effect.runPromise(scoped.quotedOriginal!(emitted[0]!)), /outside the selected conversation/)
  assert.equal(bodyReads, 0)

  let absentBase: ChatDriver
  absentBase = { ...base, quotedOriginal: undefined, withSelection: () => absentBase } as unknown as ChatDriver
  const absentEntry = { key: "absent", label: "absent", load: async () => absentBase }
  const absent = await prepareListeners({ get: () => absentEntry }, preferences({ version: 1, listeners: [{ driver: "absent", chats: [{ kind: "group", id: "room" }] }] }))
  assert.equal(absent[0]!.driver.quotedOriginal, undefined)
})

test("driver registries bind optional trace observers to their registration key", async () => {
  let observed: unknown
  const catalog = driverCatalog({}, undefined, [{ key: "fake", label: "fake", load: async (_env, _name, trace) => {
    trace?.({ stage: "native-ingress", outcome: "accepted" })
    return {} as ChatDriver
  } }], event => { observed = event })
  await catalog.get("fake").load()
  assert.deepEqual(observed, { stage: "native-ingress", outcome: "accepted", driverKey: "fake" })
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
  const settings = await configureListeners([tg, wa], undefined, keyboard([[0, 1], [1], [0, 1], [0, 1]], ["12,21", "99@lid", "", ""], (rows, title) => {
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

test("manual resolvers add only validated canonical direct grants and honor cancellation", async () => {
  const account = "verified-account", resolved = { kind: "direct" as const, id: "881@lid", name: "Verified peer" }
  let queries = 0
  const lookup = entry("whatsapp", { account, chats: [], manualDirect: {
    hint: "Phone or LID", accepts: value => /^[1-9]\d*@lid$/u.test(value),
    resolve: async (value, signal) => { signal?.throwIfAborted(); queries++; assert.equal(value, "+15551234567"); return resolved }
  } })
  const saved = await configureListeners([lookup], undefined, keyboard([[0], [0], [0]], ["+15551234567", "", "" ]))
  assert.deepEqual(saved.listeners[0]?.chats, [{ kind: "direct", id: "881@lid" }])
  assert.equal(queries, 1)
  const invalid = entry("whatsapp", { account, chats: [], manualDirect: { hint: "Phone", accepts: () => true,
    resolve: async () => ({ kind: "group", id: "room@g.us", name: "foreign" }) } })
  await assert.rejects(configureListeners([invalid], undefined, keyboard([[0], [0]], ["123", ""])), /Invalid resolved direct/)
  const controller = new AbortController(); controller.abort()
  const cancelledLookup = entry("whatsapp", { account, chats: [], manualDirect: { hint: "Phone", accepts: () => true,
    resolve: async (_value, signal) => { signal?.throwIfAborted(); return resolved } } })
  await assert.rejects(configureListeners([cancelledLookup], undefined, keyboard([[0], [0]], ["123", ""]), controller.signal), /abort/i)
  const late = new AbortController()
  const lateLookup = entry("whatsapp", { account, chats: [], manualDirect: { hint: "Phone", accepts: () => true,
    resolve: async () => { setTimeout(() => late.abort(), 1); await new Promise(resolve => setTimeout(resolve, 10)); return resolved } } })
  await assert.rejects(configureListeners([lateLookup], undefined, keyboard([[0], [0]], ["123", ""]), late.signal), /abort/i,
    "a resolver that completes after cancellation must not reach final save")
})

test("manual direct labels repeat, save only canonical peers, and reload only on the same account", async t => {
  const dir = await temp(t), account = "verified-account"
  let resolved = 0
  const manual = { hint: "Phone or LID", accepts: (value: string) => /^[1-9]\d*@lid$/u.test(value),
    resolve: async () => ({ kind: "direct" as const, id: ++resolved === 1 ? "101@lid" : "102@lid", name: "Canonical peer" }) }
  const resolver = entry("whatsapp", { account, chats: [], manualDirect: manual })
  const saved = await configureListeners([resolver], undefined, keyboard([[0], [0], [0, 1], [0, 1]],
    ["+46 70 123 45 67", "First friend", "+46 70 765 43 21", "Second friend", ""]))
  assert.deepEqual(saved.listeners[0]?.chats, [
    { kind: "direct", id: "101@lid", label: "First friend" },
    { kind: "direct", id: "102@lid", label: "Second friend" }
  ])
  await savePreferences(dir, saved, undefined)
  const disk = await readFile(join(dir, "operator", "listeners.json"), "utf8")
  assert.doesNotMatch(disk, /46 70|123 45|765 43/)
  const previous = await readPreferences(dir)
  const reloaded = await configureListeners([entry("whatsapp", { account, chats: [], manualDirect: manual })], previous,
    keyboard([[0], [0, 1]], [""], (rows, title) => {
      if (!title.startsWith("whatsapp:")) return
      assert.deepEqual(rows.slice(0, 2).map(row => row.label), ["[DM] First friend  (101@lid)", "[DM] Second friend  (102@lid)"])
      assert.equal(rows[0]?.checked, true); assert.equal(rows[1]?.checked, true)
    }))
  assert.deepEqual(reloaded.listeners[0]?.chats, saved.listeners[0]?.chats)
  const duplicate = entry("whatsapp", { account, chats: [], manualDirect: { ...manual,
    resolve: async () => ({ kind: "direct" as const, id: "101@lid", name: "Canonical peer" }) } })
  const readded = await configureListeners([duplicate], previous, keyboard([[0], [0, 1, 2], [0, 1]],
    ["+46 70 123 45 67", "First friend", "" ]))
  assert.deepEqual(readded.listeners[0]?.chats, saved.listeners[0]?.chats, "re-adding the same resolved LID updates one grant rather than duplicating it")
  const changedAccount = await configureListeners([entry("whatsapp", { account: "different-account", chats: [], manualDirect: manual })], previous,
    keyboard([[0], []], ["NONE"], (rows, title) => { if (title.startsWith("whatsapp:")) assert.deepEqual(rows.map(row => row.label), ["+ Add an exact direct conversation…"]) }))
  assert.deepEqual(changedAccount.listeners[0]?.chats, [], "a different account inherits neither peers nor their labels")
  for (const grant of [
    { kind: "group", id: "room", label: "Group" },
    { kind: "all", id: "*", label: "Everyone" },
    { kind: "direct", id: "101@lid", label: " " },
    { kind: "direct", id: "101@lid", label: " padded " },
    { kind: "direct", id: "101@lid", label: "bad\nlabel" },
    { kind: "direct", id: "101@lid", label: "x".repeat(101) },
    { kind: "direct", id: "101@lid", label: "x\u007f" }
  ]) assert.throws(() => preferences({ version: 1, listeners: [{ driver: "whatsapp", account, chats: [grant] }] }))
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
