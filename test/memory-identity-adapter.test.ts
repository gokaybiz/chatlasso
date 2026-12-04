import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { makeChatDriver } from "../src/core/driver.js"
import type { ChatMessage } from "../src/core/bot.js"

type Native = { id: string; display: string; account?: string; historical?: boolean }
const project = (native: Native) => ({ chatId: "group", id: native.id, timestamp: 1,
  speaker: native.display, text: "hello", fromSelf: false, isDirect: false, historical: native.historical ?? false })

test("portable note ownership is authenticated metadata bound to the exact live receipt, not the display name", async () => {
  const events: Native[] = [
    { id: "one", display: "Alex", account: "account-a" },
    { id: "two", display: "Renamed", account: "account-a" },
    { id: "three", display: "Alex", account: "account-b" },
    { id: "guest", display: "Alex" },
    { id: "old", display: "Alex", account: "account-a", historical: true }
  ]
  const driver = makeChatDriver<Native>({ allowedChats: ["group"],
    subscribe: emit => Effect.sync(() => events.forEach(emit)), normalize: project,
    history: { kind: "none" }, delivery: { kind: "text", send: () => Effect.void },
    memoryIdentity: e => e.account ? { namespace: "fixture-account", author: e.account } : undefined })
  const received: ChatMessage[] = []
  await Effect.runPromise(driver.run(m => received.push(m)))
  assert.equal(received.length, events.length)
  const identity = driver.memoryIdentity!
  const owner = { namespace: "fixture-account", author: "account-a" }
  assert.deepEqual(received.map(identity), [owner, owner, { ...owner, author: "account-b" }, undefined, undefined])
  assert.equal(identity({ ...received[0]! }), undefined, "a clone is not a receipt")

  const first = events[0]!
  first.account = "account-b"
  assert.equal(identity(received[0]!), undefined, "changed native author invalidates the receipt")
  first.account = "account-a"
  first.id = "foreign"
  assert.equal(identity(received[0]!), undefined, "changed native target invalidates the receipt")
})

test("portable drivers omit memory identity unless an authenticator is configured", () => {
  const driver = makeChatDriver<Native>({ allowedChats: ["group"], subscribe: () => Effect.void,
    normalize: project, history: { kind: "none" }, delivery: { kind: "text", send: () => Effect.void } })
  assert.equal(Object.hasOwn(driver, "memoryIdentity"), false)
})
