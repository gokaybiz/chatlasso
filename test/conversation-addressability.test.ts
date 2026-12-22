import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"

const at = Date.UTC(2025, 0, 10)
const message = (id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, text, chatId: "room", threadId: "thread", speaker: "Reader", timestamp: at,
  historical: false, fromSelf: false, isDirect: false, mentionsSelf: false, ...extra
})

test("a delivered uncertainty reply can address a fresh unaddressed historical creation without reusing the old question", { timeout: 5_000 }, async () => {
  const root = message("root", "@Gokai Will it rain tomorrow?")
  const quote = message("quote", "Write a poem using the recent group messages", { replyToId: "out:root", timestamp: at + 1 })
  const originals = [message("human-1", "We talked about quiet mornings.", { timestamp: at - 2 }), message("human-2", "And the first light on the river.", { timestamp: at - 1 })]
  const replies: { source: string; text: string }[] = [], history: string[] = []
  let emit!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  const driver: ChatDriver = {
    run: push => Effect.promise(async () => { emit = push; push(root); await done }),
    history: (anchor, query) => Effect.sync(() => { history.push(anchor.id); assert.equal(query.limit, 100); return { messages: originals, complete: true } }),
    reply: (request, text, id) => Effect.sync(() => {
      replies.push({ source: request.id, text }); id?.("out:" + request.id)
      setImmediate(() => request === root ? emit(quote) : finish())
    })
  }
  const provider: SummaryProvider = {
    summarize: () => Effect.die("No summary is expected"),
    planIntent: utterance => Effect.succeed(utterance === "Will it rain tomorrow?"
      ? { kind: "chat", window: null, text: null }
      : utterance === quote.text ? { kind: "ask", window: null, text: null } : { kind: "clarify", window: null, text: null }),
    answerGeneral: () => Effect.succeed({ status: "unknown", answer: "" }),
    windowReasoner: {
      plan: () => Effect.succeed("window"),
      write: packet => Effect.sync(() => {
        assert.equal(packet.frame.question, quote.text)
        assert.deepEqual(packet.messages?.map(row => row.text), originals.map(row => row.text))
        return { status: "ok", text: "A poem shaped by quiet morning light and the river." }
      }),
      check: () => Effect.succeed(true)
    }
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: AbortSignal.timeout(4_000) })
  assert.equal(replies.length, 2)
  assert.match(replies[0]!.text, /don't know|cannot|can't/i)
  assert.match(replies[1]!.text, /poem/)
  assert.deepEqual(history, ["root", "quote", "quote"])
})

for (const sameSecond of [false, true]) for (const continuationKind of ["chat", "clarify"] as const) test(`semantic ${continuationKind} uses the confirmed conversation context${sameSecond ? " despite same-second timestamps" : " with honest timestamps"}, while an unparented clarify stays scoped`, { timeout: 5_000 }, async () => {
  const root = message("uncertain", "@Gokai Will it rain tomorrow?")
  const followup = message("why", "Niye?", { replyToId: "out:uncertain", timestamp: at + 1 })
  const unrelated = message("unparented", "@Gokai Niye?", { timestamp: at + 2 })
  const replies: { id: string; text: string }[] = [], generalQuestions: string[] = [], contexts: unknown[] = []
  let intents = 0
  let emit!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  const driver: ChatDriver = {
    run: push => Effect.promise(async () => { emit = push; push(root); await done }), history: () => Effect.succeed({ messages: [], complete: true }),
    reply: (request, text, id) => Effect.sync(() => {
      replies.push({ id: request.id, text }); id?.("out:" + request.id)
      setImmediate(() => {
        if (request.id === root.id) emit({ ...followup, timestamp: sameSecond ? Math.floor(Date.now() / 1000) * 1000 : Date.now() + 1 })
        else if (request.id === followup.id) emit({ ...unrelated, timestamp: Date.now() + 2 })
        else finish()
      })
    })
  }
  const provider: SummaryProvider = {
    summarize: () => Effect.die("No summary is expected"),
    planIntent: utterance => Effect.sync(() => {
      intents++
      return { kind: utterance === "Will it rain tomorrow?" ? "chat" : intents === 2 ? continuationKind : "clarify", window: null, text: null,
        replyLanguage: utterance === "Niye?" ? "tr" : "en" }
    }),
    answerGeneral: (question, _language, _subject, ambient) => Effect.sync(() => {
      generalQuestions.push(question); contexts.push(ambient)
      return generalQuestions.length === 1 ? { status: "unknown", answer: "" }
        : { status: "answered", answer: "I could not verify a forecast in that exchange; that does not establish a technical failure." }
    })
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: AbortSignal.timeout(4_000) })
  assert.deepEqual(generalQuestions, [root.text, followup.text])
  assert.ok(JSON.stringify(contexts[1]).includes("Will it rain tomorrow?"))
  assert.ok(JSON.stringify(contexts[1]).includes(replies[0]!.text))
  assert.match(replies[1]!.text, /could not verify/)
  assert.equal(replies.length, 3)
  assert.equal(replies[2]!.id, unrelated.id)
  assert.doesNotMatch(replies[2]!.text, /could not verify/)
})

test("a standalone answer's native continuation classifies a new scoped history creation", { timeout: 5_000 }, async () => {
  const root = message("draft", "@Gokai Write a short poem about the morning")
  const followup = message("history-task", "Use the last 2 messages to write a new poem", { replyToId: "out:draft", timestamp: at + 1 })
  const originals = [message("source-1", "The group welcomed the sunrise.", { timestamp: at - 2 }), message("source-2", "They heard birds near the river.", { timestamp: at - 1 })]
  const queries: { anchor: string; limit: number }[] = [], intents: string[] = [], followups: string[] = []
  let emit!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  const driver: ChatDriver = {
    run: push => Effect.promise(async () => { emit = push; push(root); await done }),
    history: (anchor, query) => Effect.sync(() => {
      queries.push({ anchor: anchor.id, limit: query.limit })
      return { messages: originals, complete: true }
    }),
    reply: (request, _text, id) => Effect.sync(() => {
      id?.("out:" + request.id)
      setImmediate(() => request === root ? emit(followup) : finish())
    })
  }
  const provider: SummaryProvider = {
    summarize: () => Effect.die("No summary is expected"),
    planIntent: utterance => Effect.sync(() => {
      intents.push(utterance)
      return utterance === root.text.replace("@Gokai ", "")
        ? { kind: "chat", window: null, text: null }
        : { kind: "ask", window: "2", text: null }
    }),
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "A quiet morning poem." }),
    planFollowUp: input => Effect.sync(() => {
      followups.push(input.latestUtterance)
      return { kind: "search", question: input.latestUtterance }
    }),
    verifyFollowUp: () => Effect.succeed(true),
    windowReasoner: {
      plan: () => Effect.succeed("window"),
      write: packet => Effect.sync(() => {
        assert.equal(packet.frame.question, followup.text)
        return { status: "ok", text: "A new poem about sunrise and birds." }
      }),
      check: () => Effect.succeed(true)
    }
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: AbortSignal.timeout(4_000) })
  assert.deepEqual(intents, ["Write a short poem about the morning", followup.text])
  assert.deepEqual(followups, [followup.text])
  assert.ok(queries.some(query => query.anchor === followup.id && query.limit === 2))
})
