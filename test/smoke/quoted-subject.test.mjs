import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Effect } from "effect"
import { runBot } from "../../dist/core/bot.js"
import { makeSqliteMemory } from "../../dist/adapters/storage/sqlite-note-store.js"

const source = { id: "source-only-native-id", chatId: "room", threadId: "room", timestamp: 1_700_000_000_000,
  speaker: "Mira", speakerKey: "private-key", text: "What is 2+2?", fromSelf: false, isDirect: false, mentionsSelf: false, historical: true }
const request = text => ({ id: "request-root", chatId: "room", threadId: "room", timestamp: source.timestamp + 1_000,
  speaker: "Requester", text, fromSelf: false, isDirect: false, mentionsSelf: false, historical: false, replyToId: source.id })
const baseDriver = (message, reply) => ({ run: emit => Effect.sync(() => emit(message)), history: () => Effect.die("unexpected history"),
  quotedOriginal: () => Effect.succeed(source), memoryIdentity: () => ({ namespace: "dist-synthetic", author: "requester" }), reply })
const unused = () => Effect.die("unexpected model operation")

test("fresh DIST runBot answers a verified quoted subject without history or native identifiers", async t => {
  const replies = [], phases = []
  const driver = baseDriver(request("@Gokai answer her question"), (_request, text) => Effect.sync(() => replies.push(text)))
  const provider = { summarize: unused, planIntent: unused,
    planQuotedTask: input => Effect.sync(() => { phases.push(input.phase); return input.phase === "authorize" ? { kind: "respond" } : { kind: "general", question: "Answer the quoted question." } }),
    answerGeneral: (_question, _language, subject) => Effect.sync(() => {
      assert.deepEqual(subject, { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "What is 2+2?", provenance: "authorized-archive" })
      assert.equal("id" in subject, false); return { status: "answered", answer: "4" }
    }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(phases, ["authorize", "resolve"]); assert.deepEqual(replies, ["4"])
})

test("fresh DIST contextual quote reads both source bounds before grounding", async t => {
  const quote = { ...source, timestamp: 1_600_000_000_000, text: "Hazır yemeği kendine göre seç bakalim" }
  const root = { ...request("@Gokai why did Mira say that?"), timestamp: 1_800_000_000_000 }
  const before = { ...quote, id: "before", timestamp: quote.timestamp - 5 * 60_000, text: "Işıl suggested choosing the ready meal." }
  const after = { ...quote, id: "after", timestamp: quote.timestamp + 5 * 60_000, text: "Mira was answering Işıl's menu question." }
  const later = { ...quote, id: "later", timestamp: root.timestamp - 1_000, text: "Dinner is at eight." }
  const queries = [], replies = [], phases = []
  const driver = { ...baseDriver(root, (_request, text) => Effect.sync(() => replies.push(text))), history: (requestMessage, query) => Effect.sync(() => {
    assert.equal(requestMessage, root)
    queries.push(query)
    return { complete: true, messages: [before, after, later].filter(row => row.timestamp < root.timestamp &&
      (query.since === undefined || row.timestamp >= query.since) && (query.until === undefined || row.timestamp < query.until)) }
  }), quotedOriginal: () => Effect.succeed(quote) }
  const provider = { summarize: unused, planIntent: unused,
    planQuotedTask: input => Effect.sync(() => { phases.push(input.phase); return input.phase === "authorize" ? { kind: "respond" } :
      { kind: "ask", question: "Why did Mira say this?", window: null } }),
    windowReasoner: {
      plan: frame => Effect.sync(() => { assert.equal(frame.scope.neighborhood.sourceTime, quote.timestamp); return "window" }),
      write: packet => Effect.sync(() => { assert.deepEqual(packet.messages.map(row => row.text), [before.text, after.text]); return { status: "ok", text: "Mira was answering Işıl's question about the menu." } }),
      check: () => Effect.succeed(true)
    } }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }))
  assert.deepEqual(phases, ["authorize", "resolve"])
  assert.deepEqual(queries.map(({ since, until, limit }) => [since, until, limit]), [
    [undefined, undefined, 100],
    [quote.timestamp - 30 * 60_000, quote.timestamp, 25], [quote.timestamp, quote.timestamp + 30 * 60_000, 25]
  ])
  assert.match(replies[0], /Mira was answering/)
})

test("fresh DIST runBot persists a literal quoted note under requester identity only", async t => {
  const directory = await mkdtemp(join(tmpdir(), "dist-quoted-notes-")); t.after(() => rm(directory, { recursive: true, force: true }))
  const store = makeSqliteMemory(directory), replies = [], owners = []
  const memory = { list: store.list, forget: store.forget, add: (scope, owner, text) => { owners.push(owner); return store.add(scope, owner, text) } }
  const driver = baseDriver(request("@Gokai remember this for me"), (_request, text) => Effect.sync(() => replies.push(text)))
  const provider = { summarize: unused, planIntent: unused,
    planQuotedTask: input => Effect.succeed(input.phase === "authorize" ? { kind: "remember" } : { kind: "remember", text: "What is 2+2?" }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", memory }), { signal: t.signal })
  assert.deepEqual(await Effect.runPromise(store.list({ namespace: "dist-synthetic", chatId: "room", threadId: "room" })), [{ text: "What is 2+2?" }])
  assert.deepEqual(owners, ["requester"]); assert.equal(replies.length, 1)
})
