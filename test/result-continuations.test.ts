import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type HistoryQuery, type SummaryProvider } from "../src/core/bot.js"

const cutoff = Date.UTC(2025, 0, 10)
const message = (id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, text, chatId: "room", threadId: "thread", speaker: "Reader", speakerKey: "reader", timestamp: cutoff,
  historical: false, fromSelf: false, isDirect: false, mentionsSelf: false, ...extra
})
const rows = Array.from({ length: 10 }, (_, i) => message(`source-${i}`, `Word discussion ${i}.`, { timestamp: cutoff - 20 + i }))
const creative = "Son 10 mesajı dahil ederek benzer minvalde Osmanlıca/Arapça kelimelerden bahsedip şaşırt bizi."
type Mode = "summary" | "empty" | "error" | "no-content" | "count" | "recall" | "ack"

async function exchange(mode: Mode, quotes: readonly ChatMessage[], options: { fail?: boolean; noId?: boolean; expire?: boolean } = {}) {
  const root = message("root", "@Gokai " + (mode === "count" ? 'Count the words in "one two"' : mode === "recall" ? "What do you remember?" : "Summarize last 10 messages"))
  const replies: { id: string; text: string }[] = [], reads: { anchor: ChatMessage; query: HistoryQuery }[] = []
  const questions: string[] = [], summaries: string[][] = []
  let push!: (m: ChatMessage) => void, finish!: () => void, next = 0
  const done = new Promise<void>(r => { finish = r }), actualNow = Date.now
  const driver: ChatDriver = {
    run: emit => Effect.promise(async () => { push = emit; emit(root); await done }),
    history: (anchor, query) => Effect.sync(() => { reads.push({ anchor, query }); return { complete: true, messages: mode === "empty" ? [] : rows } }),
    memoryIdentity: () => ({ namespace: "account", author: "reader" }),
    formatSummary: () => "The group discussed words.",
    reply: (request, text, id) => Effect.gen(function* () {
      replies.push({ id: request.id, text }); if (!options.noId) id?.("out:" + request.id)
      setImmediate(() => {
        if (options.expire) Date.now = () => actualNow() + 31 * 60_000
        const quote = quotes[next++]
        if (quote) { push(quote); setTimeout(finish, 100) } else finish()
      })
      if (options.fail) return yield* Effect.fail(new Error("synthetic delivery failure"))
    })
  }
  const provider: SummaryProvider = {
    planIntent: q => Effect.succeed(q === "Make this shorter" || q === "What did they discuss?" ? { kind: "chat", window: null, text: null }
      : mode === "count" ? { kind: "countWords", text: "one two", window: null } : mode === "recall"
      ? { kind: "recall", text: null, window: null } : mode === "ack" ? { kind: "help", text: null, window: null } : { kind: "summary", text: null, window: "10" }),
    pickMemories: () => Effect.succeed([1]),
    summarize: input => mode === "error" ? Effect.fail(new Error("synthetic model failure")) : Effect.sync(() => {
      summaries.push(JSON.parse(input).map((m: { text: string }) => m.text))
      return { participants: [], events: mode === "no-content" ? [] : ["A word discussion."], discussions: [] }
    }),
    planFollowUp: input => Effect.sync(() => {
      questions.push(input.latestUtterance)
      assert.ok(input.dialogue.turns.length > 0)
      return input.latestUtterance === "What did they discuss?" ? { kind: "search", question: input.latestUtterance } : { kind: "context", answer: "A shorter version." }
    }),
    verifyFollowUp: () => Effect.succeed(true),
    answer: () => Effect.succeed({ found: true, language: "en", answer: "They discussed words.", evidence: [{ message: 1, quote: rows[0]!.text }] }),
    verifyAnswer: () => Effect.succeed(true)
  }
  try {
    await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", memory: {
      list: () => Effect.succeed([{ text: "A shared word note.", savedByLabel: "Ada" }]),
      add: () => Effect.die("No writes"), forget: () => Effect.die("No deletes")
    } }), { signal: AbortSignal.timeout(4_000) })
  } finally { Date.now = actualNow }
  return { replies, reads, questions, summaries, root }
}
const quote = (id = "quote", extra: Partial<ChatMessage> = {}) => message(id, "Make this shorter", { timestamp: cutoff + 100, replyToId: "out:root", ...extra })

test("delivered summary supports native draft revision and rereads its original window for new historical claims", { timeout: 5_000 }, async () => {
  const result = await exchange("summary", [quote(), quote("history", { text: "What did they discuss?", replyToId: "out:quote" })])
  assert.deepEqual(result.replies.map(r => r.id), ["root", "quote", "history"])
  assert.equal(result.replies[1]!.text, "A shorter version.")
  assert.deepEqual(result.questions, ["Make this shorter", "What did they discuss?"])
  const historical = result.reads.filter(r => r.query.limit === 10)
  assert.equal(historical.length, 2)
  assert.ok(historical.every(r => r.anchor === result.root))
})
for (const mode of ["count", "recall"] as const) test(`successful ${mode} result uses the common verified continuation path`, { timeout: 5_000 }, async () => {
  const result = await exchange(mode, [quote()])
  assert.equal(result.replies.length, 2)
  assert.equal(result.replies[1]!.text, "A shorter version.")
  assert.equal(result.replies[0]!.text, mode === "count" ? "2" : "• A shared word note. (saved by Ada)")
})
test("grounded continuation reclassifies an explicit summary at the current request anchor", { timeout: 5_000 }, async () => {
  const root = message("root", "@Gokai Summarize last 10 messages")
  const rephrase = message("rephrase", "Make this shorter", { timestamp: cutoff + 100, replyToId: "out:root" })
  const fresh = message("fresh", "Summarize last 300 messages", { timestamp: cutoff + 200, replyToId: "out:rephrase" })
  const historyRows = Array.from({ length: 300 }, (_, i) => message(`long-${i}`, `Discussion ${i}.`, { timestamp: cutoff - 400 + i }))
  const reads: { anchor: ChatMessage; limit: number }[] = [], replies: string[] = [], summaries: number[] = []
  let emit!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  const driver: ChatDriver = {
    run: push => Effect.promise(async () => { emit = push; push(root); await done }),
    history: (anchor, query) => Effect.sync(() => { reads.push({ anchor, limit: query.limit }); return { complete: true, messages: historyRows } }),
    reply: (request, _text, id) => Effect.sync(() => {
      replies.push(request.id); id?.(`out:${request.id}`)
      setImmediate(() => request === root ? emit(rephrase) : request === rephrase ? emit(fresh) : finish())
    })
  }
  const provider: SummaryProvider = {
    planIntent: utterance => Effect.succeed(utterance === root.text.slice("@Gokai ".length)
      ? { kind: "summary", text: null, window: "10" }
      : utterance === "Make this shorter" ? { kind: "chat", text: null, window: null }
      : { kind: "summary", text: null, window: "300" }),
    summarize: input => Effect.sync(() => {
      const messages = JSON.parse(input) as string[]
      summaries.push(messages.length)
      return { participants: [], events: ["A recap."], discussions: [] }
    }),
    planFollowUp: input => Effect.succeed({ kind: "context", answer: `Rephrased: ${input.latestUtterance}` }),
    verifyFollowUp: () => Effect.succeed(true)
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: AbortSignal.timeout(4_000) })
  assert.deepEqual(replies, ["root", "rephrase", "fresh"])
  assert.equal(reads.some(read => read.anchor === fresh && read.limit === 300), true)
  assert.equal(summaries.includes(300), true)
})

test("an unaddressed new summary cannot outlive its native parent during intent planning", { timeout: 5_000 }, async () => {
  const realNow = Date.now
  let now = 1_000
  Date.now = () => now
  const root = message("expiry-root", "@Gokai Summarize last 10 messages")
  const fresh = message("expiry-fresh", "Summarize last 300 messages", { replyToId: "expiry-output", timestamp: cutoff + 100 })
  let delivered!: () => void
  const ready = new Promise<void>(resolve => { delivered = resolve })
  const reads: number[] = [], sent: string[] = []
  try {
    await Effect.runPromise(runBot({
      run: emit => Effect.promise(async () => { emit(root); await ready; await new Promise(resolve => setImmediate(resolve)); emit(fresh) }),
      history: (_request, query) => Effect.sync(() => { reads.push(query.limit); return { complete: true, messages: rows } }),
      reply: (request, _text, id) => Effect.sync(() => { sent.push(request.id); id?.("expiry-output"); delivered() })
    }, {
      planIntent: utterance => Effect.sync(() => {
        if (utterance === fresh.text) now += 31 * 60_000
        return { kind: "summary", text: null, window: utterance === fresh.text ? "300" : "10" }
      }),
      summarize: () => Effect.succeed({ participants: [], events: ["A recap."], discussions: [] })
    }, { botName: "Gokai" }))
  } finally { Date.now = realNow }
  assert.deepEqual(sent, [root.id])
  assert.deepEqual(reads, [10])
})

for (const mode of ["empty", "error", "no-content", "ack"] as const) test(`${mode} result is addressable without inheriting historical evidence`, { timeout: 5_000 }, async () => {
  const result = await exchange(mode, [quote()])
  assert.equal(result.replies.length, 2)
  assert.deepEqual(result.questions, [])
  assert.ok(result.reads.every(read => read.anchor.id === "root"))
})
for (const [name, options, current] of [
  ["failed delivery", { fail: true }, quote()], ["no native ID", { noId: true }, quote()],
  ["expired", { expire: true }, quote()], ["foreign chat", {}, quote("quote", { chatId: "other" })],
  ["foreign thread", {}, quote("quote", { threadId: "other" })], ["forged ID", {}, quote("quote", { replyToId: "copied" })],
  ["copied text", {}, quote("quote", { replyToId: undefined, text: "The group discussed words." })]
] as const) test(`${name} cannot borrow a summary's continuation authority`, { timeout: 5_000 }, async () => {
  const result = await exchange("summary", [current], options)
  assert.equal(result.replies.length, 1)
  assert.deepEqual(result.questions, [])
})

for (const addressed of [true, false]) test(`${addressed ? "addressed new task" : "unaddressed non-argument"} preserves pending-scope routing and cutoff`, { timeout: 5_000 }, async () => {
  const root = message("root", "@Gokai Summarize our conversation"), fresh = message("fresh", (addressed ? "@Gokai " : "") + creative, { replyToId: "out:root", timestamp: cutoff + 1000 })
  const scope = message("scope", "10", { replyToId: addressed ? "out:root" : "out:fresh", timestamp: cutoff + 2000 })
  let emit!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(r => { finish = r }), replies: string[] = [], reads: { id: string; limit: number }[] = [], questions: string[] = []
  let summaries = 0
  const driver: ChatDriver = {
    run: push => Effect.promise(async () => { emit = push; push(root); await done }),
    history: (anchor, query) => Effect.sync(() => { reads.push({ id: anchor.id, limit: query.limit }); return { complete: true, messages: rows } }),
    reply: (request, _text, id) => Effect.sync(() => {
      replies.push(request.id); id?.("out:" + request.id)
      setImmediate(() => request === root ? emit(fresh) : request === fresh ? emit(scope) : finish())
    })
  }
  const provider: SummaryProvider = {
    planIntent: q => Effect.succeed(q === "Summarize our conversation" ? { kind: "summary", window: null, text: null }
      : { kind: "ask", window: "10", text: null }),
    summarize: () => Effect.sync(() => { summaries++; return { participants: [], events: ["A recap."], discussions: [] } }),
    windowReasoner: { plan: () => Effect.succeed("window"), write: packet => Effect.sync(() => {
      questions.push(packet.frame.question); assert.equal(packet.messages?.length, 10)
      return { status: "ok", text: "A NEW playful vocabulary piece." }
    }), check: () => Effect.succeed(true) }
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: AbortSignal.timeout(4_000) })
  assert.deepEqual(replies, ["root", "fresh", "scope"])
  assert.deepEqual(questions, addressed ? [`@Gokai ${creative}`] : [])
  assert.equal(summaries, 1) // Only the later genuine scope answer completed the old summary.
  assert.deepEqual(reads.filter(r => r.limit === 10), [...(addressed ? [{ id: "fresh", limit: 10 }] : []), { id: "root", limit: 10 }])
})
