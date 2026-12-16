import assert from "node:assert/strict"
import test from "node:test"
import { Effect } from "effect"
import { runBot, type ChatMessage } from "../src/core/bot.js"
import { AskReplies } from "../src/core/conversation/ask-replies.js"
import type { RoutingTraceEvent } from "../src/core/ports/routing-trace.js"
import { makeRoutingTrace } from "../src/operator/routing-trace.js"

test("routing trace pseudonymizes identifiers, bounds events, and isolates sink failures", () => {
  const lines: string[] = []
  const trace = makeRoutingTrace(line => lines.push(line))
  trace({ stage: "core-received", outcome: "accepted", chatId: "PRIVATE_PHONE", threadId: "ROOM_PRIVATE", sourceId: "BODY_PRIVATE", parentId: "SAVED_NOTE" })
  const line = lines.at(-1)!
  for (const secret of ["PRIVATE_PHONE", "ROOM_PRIVATE", "BODY_PRIVATE", "SAVED_NOTE"]) assert.equal(line.includes(secret), false)
  assert.match(line, /"chatId":"[a-f0-9]{20}"/u)
  for (let i = 0; i < 2010; i++) trace({ stage: "quota", outcome: "admitted" })
  assert.equal(lines.length, 2002) // startup marker, 2000 events, one cap marker
  assert.equal(lines.filter(item => item.includes('"outcome":"capped"')).length, 1)
  const throwing = makeRoutingTrace(() => { throw new Error("SAVED_NOTE") })
  assert.doesNotThrow(() => throwing({ stage: "delivery-settled", outcome: "failed" }))
})

test("routing references are correlated only inside the same driver/chat/thread scope", () => {
  const lines: string[] = []
  const trace = makeRoutingTrace(line => lines.push(line))
  const base = { driverKey: "whatsapp", chatId: "room-secret", threadId: "thread-secret" }
  trace({ ...base, stage: "delivery-issued", outcome: "accepted", sourceId: "shared-native-id", outgoingId: "shared-native-id" })
  trace({ ...base, stage: "parent", outcome: "found", parentId: "shared-native-id" })
  trace({ ...base, chatId: "other-room", stage: "parent", outcome: "found", parentId: "shared-native-id" })
  trace({ ...base, driverKey: "other-driver", stage: "parent", outcome: "found", parentId: "shared-native-id" })
  const rows = lines.slice(1).map(line => JSON.parse(line.slice("[chatlasso:trace] ".length)))
  assert.equal(rows[0].sourceId, rows[0].outgoingId)
  assert.equal(rows[0].outgoingId, rows[1].parentId)
  assert.notEqual(rows[1].parentId, rows[2].parentId)
  assert.notEqual(rows[1].parentId, rows[3].parentId)
  for (const secret of ["shared-native-id", "room-secret", "thread-secret", "whatsapp"]) {
    assert.equal(lines.join("\n").includes(secret), false)
  }
})

test("routing renderer whitelists scalar fields, accepts 20,000 counts, and ignores protected extras", () => {
  const lines: string[] = []
  const trace = makeRoutingTrace(line => lines.push(line))
  let opened = false
  const event = { stage: "history", outcome: "success", count: 20_000, limit: 20_001, historyPhase: "window", complete: false,
    kind: "UNTRUSTED_MODEL_JSON", error: "PRIVATE_EXCEPTION", get body() { opened = true; throw new Error("PRIVATE_BODY") } }
  trace(event as never)
  const output = lines.at(-1)!
  assert.equal(opened, false)
  assert.match(output, /"count":20000/u)
  assert.match(output, /"limit":20001/u)
  assert.match(output, /"historyPhase":"window"/u)
  assert.match(output, /"complete":false/u)
  for (const secret of ["PRIVATE_BODY", "UNTRUSTED_MODEL_JSON", "PRIVATE_EXCEPTION", "body", "error"]) assert.equal(output.includes(secret), false)
  assert.match(output, /"kind":"unknown"/u)
  trace({ stage: "history", outcome: "failed", limit: 1234567890, historyPhase: "PRIVATE_BODY" } as never)
  assert.equal(lines.at(-1)!.includes("1234567890"), false)
  assert.equal(lines.at(-1)!.includes("PRIVATE_BODY"), false)
})

test("valid clarification and invalid intent remain distinct and never log proposal contents", async () => {
  const requests: ChatMessage[] = ["valid-request", "invalid-request"].map(id => ({ id, text: "@Gokai help me", chatId: "fixture-chat", threadId: "fixture-thread",
    timestamp: Date.UTC(2025, 0, 1), speaker: "Reader", fromSelf: false, isDirect: false, mentionsSelf: true, historical: false }))
  const events: RoutingTraceEvent[] = []
  let planned = 0
  await Effect.runPromise(runBot({
    run: emit => Effect.sync(() => requests.forEach(emit)), history: () => Effect.succeed({ messages: [], complete: true }), reply: () => Effect.void
  }, {
    summarize: () => Effect.die("unexpected"),
    planIntent: () => Effect.sync(() => ++planned === 1
      ? { kind: "clarify" as const, window: null, text: null }
      : { kind: "ask" as const, window: null, text: "SECRET_MODEL_JSON" })
  }, { botName: "Gokai", routingTrace: event => events.push(event) }))
  assert.ok(events.some(event => event.stage === "intent" && event.outcome === "valid" && event.kind === "clarify"))
  assert.ok(events.some(event => event.stage === "intent" && event.outcome === "invalid" && event.kind === "unknown"))
  assert.equal(JSON.stringify(events).includes("SECRET_MODEL_JSON"), false)
})

test("delivery state is settled before diagnostic observers run", async () => {
  const request: ChatMessage = { id: "request", text: "hello", chatId: "room", threadId: "thread", timestamp: 1,
    speaker: "Reader", fromSelf: false, isDirect: false, mentionsSelf: false, historical: false }
  const seen: { state: string | undefined; owned: string | undefined }[] = []
  const replies = new AskReplies(event => {
    if (event.stage === "delivery-settled") seen.push({ state: replies.lookup("room", "thread", "outgoing")?.state,
      owned: replies.ambientReplies("room", "thread").at(-1)?.id })
  })
  await Effect.runPromise(replies.send({ reply: (_request: ChatMessage, _text: string, onId?: (id: string) => void) => Effect.sync(() => onId?.("outgoing")) } as never, request, "hello"))
  assert.deepEqual(seen, [{ state: "delivered", owned: "outgoing" }])
})

test("task-runner sends share delivery tracing and failed sends never confirm ownership", async () => {
  const request: ChatMessage = { id: "source-secret", text: "@Gokai hello", chatId: "chat-secret", threadId: "thread-secret",
    timestamp: Date.UTC(2025, 0, 1), speaker: "Reader", fromSelf: false, isDirect: false, mentionsSelf: true, historical: false }
  for (const { fail, issueId } of [{ fail: false, issueId: true }, { fail: true, issueId: true }, { fail: false, issueId: false }]) {
    const events: RoutingTraceEvent[] = []
    const trace = (event: RoutingTraceEvent) => events.push(event)
    const driver = {
      run: (emit: (message: ChatMessage) => void) => Effect.sync(() => emit(request)),
      history: () => Effect.succeed({ messages: [], complete: true }),
      reply: (_message: ChatMessage, _text: string, onId?: (id: string) => void) => Effect.sync(() => {
        if (issueId) onId?.("outgoing-secret")
        if (fail) throw new Error("PRIVATE_EXCEPTION")
      })
    }
    await Effect.runPromise(runBot(driver, {
      summarize: () => Effect.die("unexpected"),
      planIntent: () => Effect.succeed({ kind: "chat", window: null, text: null }),
      answerGeneral: () => Effect.succeed({ status: "answered", answer: "A safe answer." })
    }, { botName: "Gokai", routingTrace: trace }))
    assert.equal(events.some(event => event.stage === "delivery-issued" && event.outcome === "accepted"), issueId)
    assert.ok(events.some(event => event.stage === "delivery-settled" && event.outcome === (fail ? "failed" : "success")))
    assert.equal(events.some(event => event.stage === "delivery-owned" && event.outcome === "confirmed"), !fail && issueId)
    assert.ok(events.some(event => event.stage === "history" && event.outcome === "success"))
  }
  const stale: RoutingTraceEvent[] = []
  await Effect.runPromise(new AskReplies(event => stale.push(event)).send({ reply: () => Effect.void } as never, request, "not sent", undefined, () => false))
  assert.deepEqual(stale.map(event => [event.stage, event.outcome]), [["delivery-settled", "current-drop"]])
})
