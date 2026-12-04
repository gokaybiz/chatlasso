import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import type { ChatMessage } from "../src/core/bot.js"
import { makeIrcDriver, parseIrcMessage, type IrcEvent } from "../src/adapters/msgplatforms/irc.js"

const channel = "#demo"
function packet(id: string, nick: string, account?: string, target = channel): IrcEvent {
  return { line: `:${nick}!client@fixture PRIVMSG ${target} :a message`, id, account, timestamp: 100, historical: false, fromSelf: false }
}

test("IRC-shaped adapter separates the channel and nickname from authenticated note ownership", async () => {
  const events = [packet("1", "Lee", "member"), packet("2", "NewNick", "member"), packet("3", "Lee", "different"),
    packet("4", "Lee", "*"), packet("5", "Lee", undefined), packet("6", "Lee", "member", "Person"),
    packet("7", "Lee", "member", "#elsewhere"), { ...packet("8", "Lee", "member"), fromSelf: true }]
  const driver = makeIrcDriver({ allowedChannels: [channel], connectionIdentity: { network: "offline", account: "fixture-bot" },
    subscribe: emit => Effect.sync(() => events.forEach(emit)), sendText: () => Effect.void })
  const received: ChatMessage[] = []
  await Effect.runPromise(driver.run(m => received.push(m)))
  assert.deepEqual(received.map(m => m.id), ["1", "2", "3", "4", "5"])
  assert.ok(received.every(m => m.chatId === channel && m.threadId === channel && !m.speaker.includes("!")))
  const identities = received.map(m => driver.memoryIdentity?.(m))
  assert.ok(identities[0])
  assert.deepEqual(identities[1], identities[0])
  assert.notDeepEqual(identities[2], identities[0])
  assert.deepEqual(identities.slice(3), [undefined, undefined])
  assert.equal(driver.memoryIdentity?.({ ...received[0]! }), undefined)
  assert.equal(parseIrcMessage({ ...events[0]!, line: events[0]!.line + "\r\nJOIN #other" }), undefined)
  assert.equal(parseIrcMessage({ ...events[0]!, line: "PING :server" }), undefined)
})
