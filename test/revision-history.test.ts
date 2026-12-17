import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { makeChatDriver } from "../src/core/driver.js"
import { addressedText } from "../src/core/interaction/bot-name.js"
import type { ChatMessage } from "../src/core/message.js"

const original = (id: string, timestamp: number, text: string): ChatMessage => ({ chatId: "fixture-room", threadId: "fixture-room", id,
  timestamp, sequence: timestamp, text, speaker: "Peer", speakerKey: "verified-peer", fromSelf: false, historical: false, isDirect: false, mentionsSelf: false })

for (const kind of ["observed", "platform"] as const) test(`${kind} history excludes edited originals and old replays without reading stale bodies`, async () => {
  const changed = original("changed", 10, "Old text"), keep1 = original("keep-1", 11, "Keep first"), keep2 = original("keep-2", 12, "Keep second")
  const edit = { ...changed, text: "Edited ordinary text", revision: { sequence: 1, editedAt: 20 } }
  const request = original("request", 30, "Please summarize, Gokai\nnow")
  const stale = { ...changed, get text(): string { throw new Error("Stale body was read") } }
  const driver = makeChatDriver<ChatMessage>({ allowedChats: [request.chatId], normalize: row => row,
    subscribe: emit => Effect.sync(() => [changed, keep1, edit, keep2, changed, request].forEach(emit)),
    history: kind === "observed" ? { kind, capacity: 2 } : { kind, read: () => Effect.succeed({ messages: [stale, keep1, keep2], complete: true }) },
    delivery: { kind: "text", send: () => Effect.void } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(m => emitted.push(m), undefined, text => addressedText("Gokai", text) !== undefined))
  const page = await Effect.runPromise(driver.history(emitted.at(-1)!, { limit: 2 }))
  assert.deepEqual(page.messages.map(row => [row.id, row.text]), [["keep-1", "Keep first"], ["keep-2", "Keep second"]])
  assert.equal(page.complete, false)
})
