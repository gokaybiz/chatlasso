import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type HistoryPage, type SummaryProvider } from "../src/core.js"

const msg = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({ chatId: "chat-a", threadId: "chat-a", id: "cmd", timestamp: Date.UTC(2025, 2, 31, 12), speaker: "alice", text: "/summarize 2", fromSelf: false, isDirect: true, mentionsSelf: false, historical: false, ...overrides })
test("routes direct count command to isolated chronological history and quotes structured result", async () => {
  let notify!: (m: ChatMessage) => void
  let quoted = ""
  let transcript = ""
  const messages = [
    msg({ id: "wrong", chatId: "chat-b", timestamp: 1, speaker: "mallory", text: "secret" }),
    msg({ id: "2", timestamp: 2, speaker: "bob", text: "second" }),
    msg({ id: "1", timestamp: 1, speaker: "alice", text: "first" }),
    msg({ id: "future", timestamp: Date.UTC(2025, 3, 1), speaker: "bob", text: "future" })
  ]
  const driver: ChatDriver = {
    run: (cb) => Effect.sync(() => { notify = cb }),
    history: ({ chatId, threadId, timestamp: before }, { limit }) => Effect.succeed({ messages: messages.filter((m) => m.chatId === chatId && m.threadId === threadId && m.timestamp < before).slice(-limit), complete: true } satisfies HistoryPage),
    reply: ({ id: quote }, text) => Effect.sync(() => { quoted = quote + ":" + text })
  }
  const provider: SummaryProvider = { summarize: (input) => Effect.sync(() => { transcript = input; return { participants: [{ speaker: "alice", contributions: ["first"] }], events: ["event"], discussions: [] } }) }
  await Effect.runPromise(runBot(driver, provider))
  notify(msg())
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(quoted.slice(0, 4), "cmd:")
  assert.match(transcript, /alice: first\n\[.*\] bob: second/)
  const reply = JSON.parse(quoted.slice(4)) as { window: { requested: string; included: number }; coverage: { complete: boolean }; summary: { participants: Array<{ speaker: string }> } }
  assert.equal(reply.window.included, 2)
  assert.equal(reply.coverage.complete, true)
  assert.equal(reply.summary.participants[0]?.speaker, "alice")
  assert.doesNotMatch(transcript, /secret|future/)
})

test("1month selects previous UTC month at clamped request time and reports coverage in JSON", async () => {
  const request = Date.UTC(2025, 2, 31, 12)
  const available = [
    msg({ id: "outside", timestamp: Date.UTC(2025, 1, 28, 11, 59), text: "outside" }),
    msg({ id: "inside", timestamp: Date.UTC(2025, 1, 28, 12), text: "inside", speaker: "bob" })
  ]
  let notify!: (message: ChatMessage) => void
  let reply = ""
  let transcript = ""
  const driver: ChatDriver = {
    run: (cb) => Effect.sync(() => { notify = cb }),
    history: ({ timestamp: before }, { limit }) => Effect.succeed({ messages: available.filter((m) => m.timestamp < before).slice(-limit), complete: false, coverage: "sync incomplete" }),
    reply: (_request, text) => Effect.sync(() => { reply = text })
  }
  const provider: SummaryProvider = { summarize: (text) => Effect.sync(() => { transcript = text; return { participants: [], events: [], discussions: [] } }) }
  await Effect.runPromise(runBot(driver, provider))
  notify(msg({ timestamp: request, text: "/summarize 1month" }))
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.match(transcript, /inside/)
  assert.doesNotMatch(transcript, /outside/)
  const result = JSON.parse(reply) as { window: { requested: string }; coverage: { complete: boolean; note: string } }
  assert.match(result.window.requested, /2025-02-28T12:00:00.000Z/)
  assert.equal(result.coverage.complete, false)
  assert.equal(result.coverage.note, "sync incomplete")
})

test("group requires verified native self mention and ignores historical command", async () => {
  let notify!: (m: ChatMessage) => void
  let called = 0
  const driver: ChatDriver = { run: (cb) => Effect.sync(() => { notify = cb }), history: () => Effect.succeed({ messages: [], complete: true }), reply: () => Effect.sync(() => { called++ }) }
  const provider: SummaryProvider = { summarize: () => Effect.sync(() => { called++; return { participants: [], events: [], discussions: [] } }) }
  await Effect.runPromise(runBot(driver, provider))
  notify(msg({ isDirect: false, text: "/summarize 5" }))
  notify(msg({ id: "past", isDirect: true, historical: true }))
  notify(msg({ id: "mentioned", isDirect: false, text: "@self /summarize 5", mentionsSelf: true, commandText: "/summarize 5" }))
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(called, 1)
})
