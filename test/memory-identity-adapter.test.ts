import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { makeChatDriver } from "../src/core/driver.js"
import type { ChatMessage } from "../src/core/bot.js"

type Native = { id: string; author: string; historical?: boolean }
const project = (native: Native) => ({ chatId: "group", threadId: "group", id: native.id, timestamp: 1,
  speaker: native.author, text: "hello", fromSelf: false as const, isDirect: false as const,
  historical: native.historical ?? false })

test("portable memory identity remains bound to the exact live native receipt", async () => {
  const events: Native[] = [{ id: "one", author: "Alex" }, { id: "two", author: "Alex" }, { id: "old", author: "Alex", historical: true }]
  const driver = makeChatDriver<Native>({ allowedChats: ["group"],
    subscribe: emit => Effect.sync(() => events.forEach(emit)), normalize: project,
    history: { kind: "none" }, delivery: { kind: "text", send: () => Effect.void },
    memoryIdentity: native => ({ namespace: "scope", author: native.author + ":" + native.id }) })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => emitted.push(message)))
  assert.deepEqual(driver.memoryIdentity?.(emitted[0]!), { namespace: "scope", author: "Alex:one" })
  assert.deepEqual(driver.memoryIdentity?.(emitted[1]!), { namespace: "scope", author: "Alex:two" })
  assert.equal(driver.memoryIdentity?.(emitted[2]!), undefined, "historical receipts are not trusted")
  assert.equal(driver.memoryIdentity?.({ ...emitted[0]! }), undefined, "cloned labels do not copy the WeakMap receipt")

  const mutable: Native = { id: "stale", author: "Alex" }
  const staleDriver = makeChatDriver<Native>({ allowedChats: ["group"], subscribe: emit => Effect.sync(() => emit(mutable)),
    normalize: project, history: { kind: "none" }, delivery: { kind: "text", send: () => Effect.void },
    memoryIdentity: native => ({ namespace: "scope", author: native.author }) })
  const received: ChatMessage[] = []
  await Effect.runPromise(staleDriver.run(message => received.push(message)))
  mutable.author = "Someone else"
  assert.equal(staleDriver.memoryIdentity?.(received[0]!), undefined, "changed native author invalidates the receipt")
  mutable.author = "Alex"
  mutable.id = "foreign"
  assert.equal(staleDriver.memoryIdentity?.(received[0]!), undefined, "changed native target invalidates the receipt")
})

test("portable drivers omit memory identity unless an authenticator is configured", () => {
  const driver = makeChatDriver<Native>({ allowedChats: ["group"], subscribe: () => Effect.void,
    normalize: project, history: { kind: "none" }, delivery: { kind: "text", send: () => Effect.void } })
  assert.equal(Object.hasOwn(driver, "memoryIdentity"), false)
})
