import assert from "node:assert/strict"
import { test } from "node:test"
import { EventEmitter } from "node:events"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Effect, Fiber } from "effect"
import { USyncQuery, USyncUser, initAuthCreds, encodeBinaryNode, decodeBinaryNode, getBinaryNodeChild, type BinaryNode } from "@whiskeysockets/baileys"
import { lookupContactLid } from "../src/adapters/msgplatforms/whatsapp/contact-lookup.js"
import { makeWhatsAppDriver } from "../src/adapters/msgplatforms/whatsapp/index.js"
import { verifiedContactLid } from "../src/adapters/msgplatforms/whatsapp/identity.js"
import type { Socket } from "../src/adapters/msgplatforms/whatsapp/transport.js"
import type { ChatMessage } from "../src/core/message.js"

const me = { id: "15550000000:4@s.whatsapp.net", phoneNumber: "15550000000@s.whatsapp.net", lid: "9999:4@lid" }
const phone = "15551112222", pn = phone + "@s.whatsapp.net"
const forbidden = () => { throw new Error("Unexpected history, message send or pairing") }
function deferred<A>() {
  let resolve!: (value: A) => void, reject!: (error: Error) => void
  const promise = new Promise<A>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}
type MutableSocket = { -readonly [K in keyof Socket]: Socket[K] }
function socket(): MutableSocket {
  return { user: me, ev: new EventEmitter(), groupFetchAllParticipating: async () => ({}), end: async () => {},
    sendMessage: forbidden, fetchMessageHistory: forbidden, requestPairingCode: forbidden,
    onWhatsApp: async () => [{ jid: pn, exists: true }],
    executeUSyncQuery: async () => ({ list: [{ id: pn, lid: "881@lid" }], sideList: [] }) }
}

// The native socket's executeUSyncQuery framing, with only the network response replaced.
// Protocol elements, binary encoding/decoding and response interpretation are the installed SDK's code.
async function wire(query: USyncQuery, response: BinaryNode, inspect: (request: BinaryNode) => void) {
  const request: BinaryNode = { tag: "iq", attrs: { to: "s.whatsapp.net", type: "get", xmlns: "usync" }, content: [{
    tag: "usync", attrs: { context: query.context, mode: query.mode, sid: "synthetic", last: "true", index: "0" }, content: [
      { tag: "query", attrs: {}, content: query.protocols.map(protocol => protocol.getQueryElement()) },
      { tag: "list", attrs: {}, content: query.users.map((user): BinaryNode => ({ tag: "user", attrs: user.phone ? {} : { jid: user.id! },
        content: query.protocols.map(protocol => protocol.getUserElement(user)).filter((node): node is BinaryNode => node !== null) })) }
    ]
  }] }
  inspect(await decodeBinaryNode(encodeBinaryNode(request)))
  return query.parseUSyncQueryResult(await decodeBinaryNode(encodeBinaryNode(response)))
}
function response(protocol: string, attrs: Record<string, string>): BinaryNode {
  return { tag: "iq", attrs: { type: "result" }, content: [{ tag: "usync", attrs: {}, content: [{ tag: "list", attrs: {},
    content: [{ tag: "user", attrs: { jid: pn }, content: [{ tag: protocol, attrs }] }] }] }] }
}

test("phone lookup uses real SDK query elements, binary codecs and contact/LID response parsers", async () => {
  const native = socket(), requests: string[] = []
  native.onWhatsApp = async value => {
    assert.equal(value, phone)
    const query = new USyncQuery().withContactProtocol().withUser(new USyncUser().withPhone("+" + value))
    const result = await wire(query, response("contact", { type: "in" }), request => {
      const usync = getBinaryNodeChild(request, "usync")!
      assert.equal(usync.attrs.context, "interactive")
      assert.equal(getBinaryNodeChild(getBinaryNodeChild(usync, "query")!, "contact")?.tag, "contact")
      const user = getBinaryNodeChild(getBinaryNodeChild(usync, "list")!, "user")!
      assert.equal(Buffer.from(getBinaryNodeChild(user, "contact")!.content as Uint8Array).toString(), "+" + phone)
      requests.push("contact")
    })
    return result?.list.map(row => ({ jid: row.id, exists: row.contact === true }))
  }
  native.executeUSyncQuery = query => wire(query, response("lid", { val: "881@lid" }), request => {
    const usync = getBinaryNodeChild(request, "usync")!
    assert.equal(usync.attrs.context, "background")
    assert.equal(getBinaryNodeChild(getBinaryNodeChild(usync, "query")!, "lid")?.tag, "lid")
    assert.equal(getBinaryNodeChild(getBinaryNodeChild(usync, "list")!, "user")?.attrs.jid, pn)
    requests.push("lid")
  })
  assert.equal(await lookupContactLid(native, phone, "9999@lid", new AbortController().signal, () => {}), "881@lid")
  assert.deepEqual(requests, ["contact", "lid"])
})

test("fresh lookup rejects absent, ambiguous, conflicting, self and service metadata", async () => {
  const cases: Array<(native: Socket) => void> = [
    native => { native.onWhatsApp = async () => [] },
    native => { native.onWhatsApp = async () => [{ jid: pn, exists: true }, { jid: pn, exists: true }] },
    native => { native.onWhatsApp = async () => [{ jid: "17770000000@s.whatsapp.net", exists: true }] },
    native => { native.executeUSyncQuery = async () => ({ list: [], sideList: [] }) },
    native => { native.executeUSyncQuery = async () => ({ list: [{ id: pn, lid: "881@lid" }, { id: pn, lid: "882@lid" }], sideList: [] }) },
    native => { native.executeUSyncQuery = async () => ({ list: [{ id: "17770000000@s.whatsapp.net", lid: "881@lid" }], sideList: [] }) },
    native => { native.executeUSyncQuery = async () => ({ list: [{ id: pn, lid: "881:invalid@lid" }], sideList: [] }) },
    native => { native.executeUSyncQuery = async () => ({ list: [{ id: pn, lid: "status@broadcast" }], sideList: [] }) },
    native => { native.executeUSyncQuery = async () => ({ list: [{ id: pn, lid: "9999@lid" }], sideList: [] }) }
  ]
  for (const change of cases) {
    const native = socket(); change(native)
    await assert.rejects(lookupContactLid(native, phone, "9999@lid", new AbortController().signal, () => {}))
  }
  const own = socket(); own.onWhatsApp = forbidden
  await assert.rejects(lookupContactLid(own, "15550000000", "9999@lid", new AbortController().signal, () => {}), /Invalid/)
})

test("lookup aborts either query, observes late rejection, and rejects account replacement", async () => {
  for (const stage of ["registration", "mapping"] as const) {
    const native = socket(), controller = new AbortController(), pending = deferred<never>()
    const started = deferred<void>()
    const query = () => { started.resolve(); return pending.promise }
    if (stage === "registration") native.onWhatsApp = query
    else native.executeUSyncQuery = query
    const result = lookupContactLid(native, phone, "9999@lid", controller.signal, () => {})
    await started.promise; controller.abort()
    await assert.rejects(result)
    pending.reject(new Error("Late SDK failure must be observed"))
    await new Promise(resolve => setImmediate(resolve))
  }
  const native = socket(); let account = "9999@lid"
  native.onWhatsApp = async () => { account = "7777@lid"; return [{ jid: pn, exists: true }] }
  await assert.rejects(lookupContactLid(native, phone, "9999@lid", new AbortController().signal, () => {
    if (account !== verifiedContactLid(me)) throw new Error("Account replaced")
  }), /Account replaced/)
})

test("native lookup lifecycle rejects close, abort and account replacement during either query", { timeout: 10000 }, async () => {
  for (const stage of ["registration", "mapping"] as const) for (const failure of ["close", "abort", "replace"] as const) {
    const root = await mkdtemp(join(tmpdir(), "wa-lookup-lifetime-"))
    const pending = deferred<void>(), started = deferred<void>(), controller = new AbortController()
    let connections = 0, ended = 0, saved = 0, active: MutableSocket | undefined
    const driver = makeWhatsAppDriver({ stateDir: root }, {
      discoveryWaitMs: 1,
      auth: async () => {
        const creds = initAuthCreds(); creds.me = { ...me }
        return { state: { creds, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => { saved++ } }
      },
      connect() {
        const native = socket(), ev = native.ev as EventEmitter
        native.end = async () => { ended++ }
        if (++connections === 2) {
          active = native
          if (stage === "registration") native.onWhatsApp = async () => {
            started.resolve(); await pending.promise; return [{ jid: pn, exists: true }]
          }
          else native.executeUSyncQuery = async () => {
            started.resolve(); await pending.promise; return { list: [{ id: pn, lid: "881@lid" }], sideList: [] }
          }
        }
        setImmediate(() => ev.emit("connection.update", { connection: "open" }))
        return native
      }
    })
    try {
      const inventory = await Effect.runPromise(driver.discoverChats)
      const lookup = inventory.manualDirect!.resolve!(phone, controller.signal)
      await started.promise
      const ev = active!.ev as EventEmitter
      if (failure === "close") ev.emit("connection.update", { connection: "close" })
      else if (failure === "abort") controller.abort()
      else {
        active!.user = { id: "17770000000@s.whatsapp.net", lid: "7777@lid" }
        ev.emit("creds.update", {})
      }
      await assert.rejects(lookup)
      pending.resolve()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(saved, 0, `${stage}/${failure}: unverified credentials saved`)
      assert.equal(ended, 2)
      assert.equal(ev.listenerCount("connection.update"), 0)
      assert.equal(ev.listenerCount("creds.update"), 0)
    } finally { pending.resolve(); await rm(root, { recursive: true, force: true }) }
  }
})

test("default history wait accepts an eligible page later than the discovery grace regression", { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-default-history-")); t.after(() => rm(root, { recursive: true, force: true }))
  const native = socket(), ev = native.ev as EventEmitter, ready = deferred<ChatMessage>()
  const room = "synthetic@g.us"
  const message = (id: string, timestamp: number, text: string) => ({ key: { remoteJid: room, participant: "881@lid", id, fromMe: false },
    messageTimestamp: timestamp, message: { conversation: text } })
  native.fetchMessageHistory = async () => {
    const timer = setTimeout(() => ev.emit("messaging-history.set", {
      messages: [message("original", 299, "Eligible original")], chats: [], contacts: [], peerDataRequestSessionId: "page"
    }), 350)
    t.after(() => clearTimeout(timer))
    return "page"
  }
  const driver = makeWhatsAppDriver({ stateDir: root }, {
    auth: async () => {
      const creds = initAuthCreds(); creds.me = me
      return { state: { creds, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {} }
    },
    connect() { setImmediate(() => { ev.emit("connection.update", { connection: "open" }); ev.emit("messages.upsert", {
      type: "notify", messages: [message("request", 300, "@Gokai summarize")]
    }) }); return native }
  }, { account: "whatsapp:" + createHash("sha256").update("namespace\0" + "9999@lid").digest("hex"), chats: [{ kind: "group", id: room }] })
  const fiber = Effect.runFork(driver.run(ready.resolve))
  try {
    const request = await ready.promise
    assert.deepEqual((await Effect.runPromise(driver.history(request, { limit: 1 }))).messages.map(row => row.id), ["original"])
  } finally { await Effect.runPromise(Fiber.interrupt(fiber)) }
})
