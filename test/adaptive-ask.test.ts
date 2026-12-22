import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type HistoryQuery, type SummaryProvider } from "../src/core/bot.js"
import { replyText } from "../src/core/i18n/catalog.js"

const now = Date.UTC(2025, 0, 10)
const user: ChatMessage = { id: "request", text: "@Gokai Where did Neri say the brass key was kept?", chatId: "fixture", threadId: "fixture",
  timestamp: now, speaker: "Reader", speakerKey: "reader-key", fromSelf: false, isDirect: false, mentionsSelf: true, historical: false }
const note = "Neri said the brass key was in the blue cabinet beside the workshop door."
const archive = Array.from({ length: 600 }, (_, i): ChatMessage => ({ ...user, id: `old-${i}`, timestamp: now - 60_000 - (600 - i),
  historical: true, mentionsSelf: false, speaker: i === 150 ? "Neri" : "Mira", text: i === 150 ? note : `Unrelated garden note ${i}.` }))

async function ask({ hit, near = false, explicit = false, scope, max = 500, continuation = false, refused = false, rejectSupport = false, historyMode = "normal" }: { hit: boolean; near?: boolean; explicit?: boolean; scope?: string; max?: number; continuation?: boolean; refused?: boolean; rejectSupport?: boolean; historyMode?: "normal" | "partial" | "stagnant" | "short" | "unavailable" }) {
  const taskReads: number[] = [], replies: string[] = []
  let firstSent!: () => void
  const firstDelivery = new Promise<void>(resolve => { firstSent = resolve })
  const rowsForChat = archive.map(row => ({ ...row }))
  if (!hit) rowsForChat[150] = { ...rowsForChat[150]!, text: "A different garden detail." }
  if (near) rowsForChat[599] = { ...rowsForChat[599]!, speaker: "Neri", text: note }
  let calls = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected summary"),
    planIntent: () => Effect.succeed({ kind: "ask", window: scope ?? (explicit ? "50" : null), text: null }),
    answer: input => Effect.sync(() => {
      if (refused) return { found: false, language: "en", answer: "", evidence: [], refused: true }
      const found = input.messages.findIndex(row => row.text === note)
      return found >= 0
        ? { found: true, language: "en", answer: note, evidence: [{ message: found + 1, quote: note }] }
        : { found: false, language: "en", answer: "", evidence: [] }
    }),
    verifyAnswer: check => Effect.succeed(!rejectSupport && check.answer === note)
  }
  const driver: ChatDriver = {
    run: emit => Effect.promise(async () => {
      emit(user)
      if (continuation) {
        await firstDelivery
        emit({ ...user, id: "followup", replyToId: "native:request", text: "@Gokai who said this?", timestamp: now + 1 })
      }
    }),
    history: (_anchor, query: HistoryQuery) => Effect.suspend(() => {
      calls++
      // The first history read in each report is ambient context; the next is selected evidence.
      if (calls % 2 === 1) return Effect.succeed({ complete: true, messages: [] })
      taskReads.push(query.limit)
      if (historyMode === "unavailable") return Effect.fail(new Error("offline history unavailable"))
      const rows = historyMode === "stagnant" ? rowsForChat.slice(-100) : historyMode === "short" ? rowsForChat.slice(-10) : rowsForChat.slice(-query.limit)
      return Effect.succeed({ complete: historyMode !== "partial", messages: rows })
    }),
    reply: (request, text, nativeId) => Effect.sync(() => {
      replies.push(text)
      nativeId?.(`native:${request.id}`)
      if (request.id === user.id) firstSent()
    })
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", maxMessages: max, maxMonthMessages: 500 }))
  return { taskReads, replies }
}

test("unscoped historical asks widen to the verified original and retain the final window for native follow-up", async () => {
  const result = await ask({ hit: true, continuation: true })
  assert.deepEqual(result.taskReads, [100, 200, 400, 500, 500])
  assert.equal(result.replies.length, 2)
  assert.match(result.replies[0]!, /blue cabinet/)
})

test("recent-speaker insufficiency widens only until target originals appear; rejected checks and no progress stop", async () => {
  const targetKey = "stable:neri"
  const targeted: ChatMessage = { ...user, mentionedSpeakerKeys: [targetKey] }
  const rows = archive.map((row, i) => ({ ...row, speakerKey: i === 150 ? targetKey : `other:${i}` }))
  const taskReads: number[] = [], replies: string[] = []
  let reads = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected summary"),
    planIntent: () => Effect.succeed({ kind: "ask", window: null, text: null }),
    windowReasoner: {
      plan: () => Effect.succeed("recentSpeaker"),
      write: packet => Effect.sync(() => packet.messages?.some(row => row.isRecentSpeakerOriginal)
        ? { status: "ok" as const, text: "Neri said the key was in the blue cabinet." }
        : { status: "insufficient" as const, text: "" }),
      check: () => Effect.succeed(true)
    }
  }
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => emit(targeted)),
    history: (_anchor, query) => Effect.sync(() => {
      if (reads++ % 2 === 0) return { complete: true, messages: [] }
      taskReads.push(query.limit)
      return { complete: true, messages: rows.slice(-query.limit) }
    }),
    reply: (_request, text) => Effect.sync(() => { replies.push(text) })
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", maxMessages: 500, maxMonthMessages: 500 }))
  assert.deepEqual(taskReads, [100, 200, 400, 500])
  assert.match(replies[0]!, /blue cabinet/)

  const noProgressReads: number[] = []
  let noProgressCalls = 0
  const noProgressDriver: ChatDriver = { ...driver, history: (_anchor, query) => Effect.sync(() => {
    if (noProgressCalls++ % 2 === 0) return { complete: true, messages: [] }
    noProgressReads.push(query.limit); return { complete: false, messages: rows.slice(-100) }
  }) }
  await Effect.runPromise(runBot(noProgressDriver, provider, { botName: "Gokai", defaultLanguage: "en", maxMessages: 500, maxMonthMessages: 500 }))
  assert.deepEqual(noProgressReads, [100, 200])
  assert.equal(replies.at(-1), replyText("neutral").whichRemarks)

  const rejectedReads: number[] = []
  let rejectedCalls = 0
  const rejectedRows = rows.map((row, i) => i === rows.length - 1 ? { ...row, speakerKey: targetKey, speaker: "Neri", text: note } : row)
  const rejectedProvider: SummaryProvider = { ...provider, windowReasoner: { ...provider.windowReasoner!,
    write: () => Effect.succeed({ status: "ok", text: "Unsupported claim." }), check: () => Effect.succeed(false) } }
  const rejectedDriver: ChatDriver = { ...driver, history: (_anchor, query) => Effect.sync(() => {
    if (rejectedCalls++ % 2 === 0) return { complete: true, messages: [] }
    rejectedReads.push(query.limit); return { complete: true, messages: rejectedRows.slice(-query.limit) }
  }) }
  await Effect.runPromise(runBot(rejectedDriver, rejectedProvider, { botName: "Gokai", maxMessages: 500, maxMonthMessages: 500 }))
  assert.deepEqual(rejectedReads, [100], "a rejected independent check is not a reason to widen the archive")
})

test("a recent match stops immediately; explicit scopes and configured caps are never widened", async () => {
  assert.deepEqual((await ask({ hit: true, near: true })).taskReads, [100])
  assert.deepEqual((await ask({ hit: false, explicit: true })).taskReads, [50])
  assert.deepEqual((await ask({ hit: false, scope: "12" })).taskReads, [12], "a fresh explicit 12-message evidence scope is not widened to the 100-message default")
  assert.deepEqual((await ask({ hit: false, scope: "1 hour" })).taskReads, [501])
  assert.deepEqual((await ask({ hit: false, scope: "2025-01-10" })).taskReads, [501])
  assert.deepEqual((await ask({ hit: true, near: true, rejectSupport: true })).taskReads, [100])
  assert.deepEqual((await ask({ hit: false, refused: true })).taskReads, [100])
  assert.deepEqual((await ask({ hit: false, max: 120 })).taskReads, [100, 120])
})

test("partial pages can grow to verified evidence, but no-progress, exhaustion, and unavailable history stop safely", async () => {
  const partial = await ask({ hit: true, historyMode: "partial" })
  assert.deepEqual(partial.taskReads, [100, 200, 400, 500])
  assert.match(partial.replies[0]!, /blue cabinet/)
  const stagnant = await ask({ hit: true, historyMode: "stagnant" })
  assert.deepEqual(stagnant.taskReads, [100, 200])
  assert.doesNotMatch(stagnant.replies[0]!, /blue cabinet/)
  const exhausted = await ask({ hit: false, historyMode: "short" })
  assert.deepEqual(exhausted.taskReads, [100])
  assert.doesNotMatch(exhausted.replies[0]!, /blue cabinet/)
  const unavailable = await ask({ hit: true, historyMode: "unavailable" })
  assert.deepEqual(unavailable.taskReads, [100])
  assert.deepEqual(unavailable.replies, [replyText("en").askFailed])
})

test("an unscoped ambiguous participant clarifies once without answering or expanding", async () => {
  const reads: number[] = [], replies: string[] = []
  let histories = 0, answers = 0
  const rows = [
    { ...archive[598]!, speaker: "Neri Vale [a1234567]", speakerKey: "neri-vale", senderHash: "a".repeat(64), text: "I moved the key yesterday." },
    { ...archive[599]!, speaker: "Neri Brook [b1234567]", speakerKey: "neri-brook", senderHash: "b".repeat(64), text: "I took a different key." }
  ]
  await Effect.runPromise(runBot({
    run: emit => Effect.sync(() => emit(user)),
    history: (_anchor, query) => Effect.sync(() => {
      if (++histories === 1) return { complete: true, messages: [] }
      reads.push(query.limit)
      return { complete: false, messages: rows }
    }),
    reply: (_request, text) => Effect.sync(() => { replies.push(text) })
  }, {
    summarize: () => Effect.die("unexpected summary"),
    planIntent: () => Effect.succeed({ kind: "ask", window: null, text: null }),
    answer: () => Effect.sync(() => { answers++; return { found: false, language: "en", answer: "", evidence: [] } })
  }, { botName: "Gokai", maxMessages: 2_000 }))
  assert.deepEqual(reads, [100])
  assert.equal(answers, 0)
  assert.equal(replies.length, 1)
  assert.match(replies[0]!, /Which participant/)
  assert.match(replies[0]!, /Neri Vale/)
  assert.match(replies[0]!, /Neri Brook/)
  assert.doesNotMatch(replies[0]!, /blue cabinet/)
})

test("failed history delivers one safe notice and its native reply is conversational, not grounded", async () => {
  const reads: { id: string; limit: number }[] = [], replies: string[] = []
  let sent!: () => void
  const delivered = new Promise<void>(resolve => { sent = resolve })
  let rootReads = 0, intents = 0, answers = 0, followups = 0, general = 0
  const driver: ChatDriver = {
    run: (emit, tracked) => Effect.promise(async () => {
      emit(user)
      await delivered
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(tracked?.(user.chatId, user.threadId, "native:request"), true, "safe notice is still conversationally addressable")
      emit({ ...user, id: "notice-followup", replyToId: "native:request", text: "What did you mean?", timestamp: now + 1 })
    }),
    history: (request, query) => Effect.suspend(() => {
      reads.push({ id: request.id, limit: query.limit })
      if (request.id === user.id && ++rootReads === 2) return Effect.fail(new Error("offline history unavailable"))
      return Effect.succeed({ complete: true, messages: [] })
    }),
    reply: (request, text, native) => Effect.sync(() => {
      replies.push(text)
      native?.(`native:${request.id}`)
      if (request.id === user.id) sent()
    })
  }
  await Effect.runPromise(runBot(driver, {
    summarize: () => Effect.die("unexpected summary"),
    planIntent: () => Effect.sync(() => ({ kind: ++intents === 1 ? "ask" as const : "chat" as const, window: null, text: null, replyLanguage: "en" })),
    answer: () => Effect.sync(() => { answers++; return { found: false, language: "en", answer: "", evidence: [] } }),
    planFollowUp: () => Effect.sync(() => { followups++; return { kind: "reuse" as const } }),
    answerGeneral: () => Effect.sync(() => { general++; return { status: "answered" as const, answer: "The history read failed; no historical answer was established." } })
  }, { botName: "Gokai", maxMessages: 2_000 }))
  assert.deepEqual(reads, [{ id: user.id, limit: 100 }, { id: user.id, limit: 100 }, { id: "notice-followup", limit: 100 }])
  assert.deepEqual(replies, [replyText("en").askFailed, "The history read failed; no historical answer was established."])
  assert.deepEqual({ answers, followups, general }, { answers: 0, followups: 0, general: 1 })
})

test("a no-match search stops at the independent automatic 500-message cap", async () => {
  const result = await ask({ hit: false, max: 2_000 })
  assert.deepEqual(result.taskReads, [100, 200, 400, 500])
  assert.equal(result.replies.length, 1)
  assert.match(result.replies[0]!, /500/, "the final response identifies the inspected-window cap")
  assert.deepEqual((await ask({ hit: false, max: 2_000, scope: "700" })).taskReads, [700], "the automatic cap does not reduce supported explicit counts")
})

test("a request revision interrupts an in-flight expansion and only the replacement can deliver", async () => {
  let searching!: () => void
  const searchStarted = new Promise<void>(resolve => { searching = resolve })
  const results: { id: string; revision?: number; text: string }[] = []
  let historyCall = 0, intentCall = 0, interrupted = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected summary"),
    planIntent: () => Effect.sync(() => ++intentCall === 1
      ? { kind: "ask" as const, window: null, text: null }
      : { kind: "chat" as const, window: null, text: null }),
    answer: () => Effect.succeed({ found: false, language: "en", answer: "", evidence: [] }),
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "Replacement only." })
  }
  const driver: ChatDriver = {
    run: emit => Effect.promise(async () => {
      emit(user)
      await searchStarted
      emit({ ...user, text: "@Gokai replacement", revision: { sequence: 1, editedAt: now + 1 } })
    }),
    history: (_anchor, _query) => {
      historyCall++
      if (historyCall === 2) return Effect.andThen(Effect.sync(searching), Effect.never).pipe(
        Effect.onInterrupt(() => Effect.sync(() => { interrupted++ })))
      return Effect.succeed({ complete: true, messages: archive.slice(-100) })
      return Effect.succeed({ complete: true, messages: [] })
    },
    reply: (request, text) => Effect.sync(() => results.push({ id: request.id,
      ...(request.revision && { revision: request.revision.sequence }), text })),
    editReply: () => Effect.die("no original result should need editing")
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }))
  assert.equal(historyCall >= 3, true)
  assert.equal(interrupted, 1)
  assert.deepEqual(results, [{ id: user.id, revision: 1, text: "Replacement only." }])
})
