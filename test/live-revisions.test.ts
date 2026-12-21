import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeSqliteMemory } from "../src/adapters/storage/sqlite-note-store.js"
import { runBot, makeReplyReceipt, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import { AskReplies } from "../src/core/conversation/ask-replies.js"
import { prepareListeners } from "../src/operator/listeners.js"

const message = (sequence: number, text: string): ChatMessage => ({ chatId: "fixture-room", threadId: "fixture-thread", id: "source-1", timestamp: 10_000,
  sequence: 7, speaker: "Peer", speakerKey: "authenticated-peer", text, fromSelf: false, historical: false, isDirect: false, mentionsSelf: false,
  revision: { sequence, editedAt: 10_000 + sequence } })
const unused = () => Effect.die("unexpected fixture capability")
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test("a revised confirmed calculation clarification retains the original task and uses the edited baseline", { timeout: 5000 }, async () => {
  const delivered: string[] = [], edited: string[] = []
  const plans: Array<{ utterance: string; parent?: unknown }> = []
  let clarificationSent!: () => void, firstAnswerSent!: () => void, finished!: () => void
  const clarified = new Promise<void>(resolve => { clarificationSent = resolve })
  const answered = new Promise<void>(resolve => { firstAnswerSent = resolve })
  const done = new Promise<void>(resolve => { finished = resolve })
  const receipt = makeReplyReceipt()
  const driver: ChatDriver = {
    run: emit => Effect.promise(async () => {
      emit({ ...message(0, "@Gokai compare two amounts"), id:"comparison", revision:undefined, mentionsSelf:true })
      await clarified
      emit({ ...message(1, "Use USD as the baseline"), id:"baseline-reply", replyToId:"clarification-id", revision:message(1, "").revision })
      await answered
      emit({ ...message(2, "Use EUR as the baseline"), id:"baseline-reply", replyToId:"clarification-id", revision:message(2, "").revision })
      await done
    }),
    history: unused,
    reply: (_request, text, onId, onReceipt) => Effect.sync(() => {
      delivered.push(text)
      onId?.(delivered.length === 1 ? "clarification-id" : "answer-id")
      onReceipt?.(receipt)
      if (delivered.length === 1) clarificationSent()
      else firstAnswerSent()
    }),
    editReply: (_request, text, token) => Effect.sync(() => { assert.equal(token, receipt); edited.push(text); finished() })
  }
  const provider: SummaryProvider = {
    summarize: unused,
    planIntent: text => Effect.succeed(text.includes("compare two amounts")
      ? { kind:"calculate", window:null, text:null, activity:null, needle:null }
      : { kind:"chat", window:null, text:null, activity:null, needle:null }),
    planCalculation: input => {
      plans.push({ utterance:input.utterance, parent:input.parent })
      if (!input.parent) return Effect.succeed({ kind:"clarify", question:"Which amount should be the baseline?", calls:[], more:false })
      const usesEur = input.utterance.includes("EUR")
      return Effect.succeed({ kind:"calculate", calls:[{ expression:usesEur ? "(100 USD / 100 EUR - 1) -> %" : "(1 - 100 EUR / 100 USD) -> %",
        currencies:["EUR", "USD"], final:true }], more:false })
    },
    answerCalculation: input => Effect.succeed({ answer:`${input.utterance}; the comparison is ${input.observations[0]!.result.value}.` }),
    verifyCalculation: () => Effect.succeed(true)
  }
  await Effect.runPromise(runBot(driver, provider, { botName:"Gokai", calculator:{ calculate: request => Effect.succeed({
    value:request.expression.includes("1 - 100 EUR") ? "9.09091 %" : "10 %", rateDate:"2026-01-02"
  }) } }))
  assert.equal(plans.length, 3)
  assert.deepEqual(plans[1]!.parent, { question:"@Gokai compare two amounts", response:"Which amount should be the baseline?", clarifications:[] })
  assert.equal(plans[1]!.utterance, "Use USD as the baseline")
  assert.equal(plans[2]!.utterance, "Use EUR as the baseline")
  assert.deepEqual(plans[2]!.parent, { question:"@Gokai compare two amounts", response:"Which amount should be the baseline?", clarifications:[] })
  assert.match(delivered[1]!, /Use USD as the baseline; the comparison is 9\.09091 %/)
  assert.match(edited[0]!, /Use EUR as the baseline; the comparison is 10 %/)
})

test("adapters without native replacement ignore revisions before body access and retain ordinary replies", { timeout: 5000 }, async t => {
  const plans: string[] = [], sends: string[] = []
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => {
      emit({ ...message(0, "@Gokai one"), revision: undefined })
      emit({ ...message(1, ""), get text(): string { throw new Error("unsupported revision body opened") } })
      emit({ ...message(1, ""), id: "unknown-edited-source", get text(): string { throw new Error("unsupported first edit body opened") } })
      emit({ ...message(0, "@Gokai two"), id: "ordinary-two", revision: undefined })
    }), history: unused,
    reply: (_request, text) => Effect.sync(() => { sends.push(text) })
  }
  await Effect.runPromise(runBot(driver, {
    planIntent: text => Effect.sync(() => { plans.push(text); return { kind: "chat", window: null, text: null } }),
    answerGeneral: text => Effect.succeed({ status: "answered", answer: text }), summarize: unused
  }, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(plans, ["one", "two"])
  assert.deepEqual(sends, ["@Gokai one", "@Gokai two"])
})

test("runBot handles a first edited trigger, replacing the same owned reply; duplicate/out-of-order revisions are inert", { timeout: 5000 }, async t => {
  const emitted: ChatMessage[] = []
  const plans: string[] = [], answers: string[] = [], sends: string[] = [], edits: string[] = []
  const tokens = new WeakMap<object, string>()
  let outgoing: string | undefined
  const driver: ChatDriver = {
    run: emit => Effect.gen(function*() {
      const first = message(1, "@Gokai tell me a short poem")
      emitted.push(first); emit(first)
      emit({ ...message(1, "Poem about something."), id: "manual-copy", revision: undefined, fromSelf: true, selfOrigin: "operator" })
      yield* Effect.sleep("250 millis")
      const update = message(2, "@Gokai tell me a short poem about rain")
      emitted.push(update); emit(update)
      emit(update)
      emit({ ...message(3, "unused"), speakerKey: "different-authenticated-peer", get text(): string { throw new Error("Foreign edit body accessed") } })
      emit(message(1, "@Gokai stale replay"))
    }),
    history: unused,
    reply: (_request, text, onId, onReceipt) => Effect.sync(() => {
      sends.push(text); outgoing = "bot-out-1"; onId?.(outgoing)
      const receipt = makeReplyReceipt(); tokens.set(receipt, outgoing); onReceipt?.(receipt)
    }),
    editReply: (_request, text, receipt, onId) => Effect.sync(() => {
      const id = tokens.get(receipt)
      assert.equal(id, "bot-out-1")
      edits.push(text); onId?.(id!)
    })
  }
  const provider: SummaryProvider = {
    summarize: unused,
    planIntent: question => Effect.sync(() => { plans.push(question); return { kind: "chat", window: null, text: null } }),
    answerGeneral: question => Effect.sync(() => { answers.push(question); return { status: "answered" as const, answer: `Poem about ${question.includes("rain") ? "rain" : "something"}.` } })
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(plans, ["tell me a short poem", "tell me a short poem about rain"])
  assert.deepEqual(answers, ["@Gokai tell me a short poem", "@Gokai tell me a short poem about rain"])
  assert.equal(sends.length, 1)
  assert.equal(edits.length, 1)
  assert.match(edits[0]!, /rain/)
  assert.equal(outgoing, "bot-out-1")
})

test("removing group addressing invalidates an owned response revision; re-adding edits the retained reply", { timeout: 5000 }, async t => {
  let emit!: (message: ChatMessage) => void, finish!: () => void
  const stopped = new Promise<void>(resolve => { finish = resolve })
  const ready = deferred(), sent = deferred(), edited = deferred()
  const plans: string[] = [], sends: string[] = [], edits: string[] = [], receipts = new WeakMap<object, string>()
  const token = makeReplyReceipt()
  const driver: ChatDriver = {
    run: send => Effect.promise(async () => { emit = send; ready.resolve(); await stopped }), history: unused,
    reply: (_request, text, _id, onReceipt) => Effect.sync(() => {
      sends.push(text); onReceipt?.(token); receipts.set(token, "owned-native-id"); sent.resolve()
    }),
    editReply: (_request, text, receipt) => Effect.sync(() => {
      assert.equal(receipts.get(receipt), "owned-native-id"); edits.push(text); edited.resolve()
    })
  }
  const provider: SummaryProvider = { summarize: unused,
    planIntent: text => Effect.sync(() => { plans.push(text); return { kind: "chat", window: null, text: null } }),
    answerGeneral: text => Effect.succeed({ status: "answered" as const, answer: `Answer: ${text}` }) }
  const running = Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  const settled = running.catch(() => {})
  t.after(() => { finish(); return settled })
  await ready.promise
  const edit = (sequence: number, text: string) => emit(message(sequence, text))
  edit(1, "@Gokai first addressed revision")
  await sent.promise
  edit(2, "unaddressed revision")
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(plans, ["first addressed revision"], "removal performs no new semantic work")
  assert.deepEqual(sends, ["Answer: @Gokai first addressed revision"], "the delivered reply stays unchanged")
  assert.deepEqual(edits, [])
  edit(3, "@Gokai addressed again")
  await edited.promise
  assert.deepEqual(plans, ["first addressed revision", "addressed again"])
  assert.deepEqual(sends, ["Answer: @Gokai first addressed revision"])
  assert.deepEqual(edits, ["Answer: @Gokai addressed again"], "re-adding addressing replaces the retained owned reply")
})

test("removing addressing during planning cancels stale work and permits a later addressed edit", { timeout: 5000 }, async t => {
  let emit!: (message: ChatMessage) => void, finish!: () => void, cancelled = 0
  const stopped = new Promise<void>(resolve => { finish = resolve }), ready = deferred(), planning = deferred()
  const plans: string[] = [], sends: string[] = []
  const driver: ChatDriver = { run: send => Effect.promise(async () => { emit = send; ready.resolve(); await stopped }), history: unused,
    reply: (_request, text) => Effect.sync(() => { sends.push(text) }), editReply: unused }
  const provider: SummaryProvider = { summarize: unused,
    planIntent: text => {
      plans.push(text)
      if (text === "blocked addressed request") return Effect.andThen(Effect.sync(planning.resolve), Effect.never).pipe(
        Effect.onInterrupt(() => Effect.sync(() => { cancelled++ })))
      return Effect.succeed({ kind: "chat", window: null, text: null })
    },
    answerGeneral: text => Effect.succeed({ status: "answered" as const, answer: `Answer: ${text}` }) }
  const running = Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  const settled = running.catch(() => {})
  t.after(() => { finish(); return settled })
  await ready.promise
  emit(message(1, "@Gokai blocked addressed request"))
  await planning.promise
  emit(message(2, "unaddressed while planning"))
  for (let i = 0; i < 50 && cancelled === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(cancelled, 1, "route removal interrupts planning")
  assert.deepEqual(plans, ["blocked addressed request"])
  assert.deepEqual(sends, [])
  emit(message(3, "@Gokai restored request"))
  for (let i = 0; i < 50 && sends.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(plans, ["blocked addressed request", "restored request"])
  assert.deepEqual(sends, ["Answer: @Gokai restored request"])
})

test("removal during dispatched native send preserves its receipt for a later addressed revision", { timeout: 5000 }, async t => {
  let emit!: (message: ChatMessage) => void, finish!: () => void, release!: () => void
  const stopped = new Promise<void>(resolve => { finish = resolve }), blocked = new Promise<void>(resolve => { release = resolve })
  const ready = deferred(), dispatched = deferred(), sent = deferred()
  const plans: string[] = [], sends: string[] = [], edits: string[] = [], receipts = new WeakMap<object, string>()
  const token = makeReplyReceipt()
  const driver: ChatDriver = {
    run: send => Effect.promise(async () => { emit = send; ready.resolve(); await stopped }), history: unused,
    reply: (_request, text, _id, onReceipt) => Effect.promise(async () => {
      onReceipt?.(token); receipts.set(token, "issued-native-id"); dispatched.resolve(); await blocked; sends.push(text); sent.resolve()
    }),
    editReply: (_request, text, receipt) => Effect.sync(() => {
      assert.equal(receipts.get(receipt), "issued-native-id"); edits.push(text)
    })
  }
  const provider: SummaryProvider = { summarize: unused,
    planIntent: text => Effect.sync(() => { plans.push(text); return { kind: "chat", window: null, text: null } }),
    answerGeneral: text => Effect.succeed({ status: "answered" as const, answer: `Answer: ${text}` }) }
  const running = Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  const settled = running.catch(() => {})
  t.after(() => { release(); finish(); return settled })
  await ready.promise
  emit(message(1, "@Gokai first addressed revision"))
  await dispatched.promise
  emit(message(2, "unaddressed while native send is in flight"))
  release()
  await sent.promise
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(plans, ["first addressed revision"])
  assert.deepEqual(sends, ["Answer: @Gokai first addressed revision"], "dispatched native I/O settles despite route removal")
  assert.deepEqual(edits, [])
  emit(message(3, "@Gokai addressed again"))
  for (let i = 0; i < 50 && edits.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(plans, ["first addressed revision", "addressed again"])
  assert.deepEqual(sends, ["Answer: @Gokai first addressed revision"])
  assert.deepEqual(edits, ["Answer: @Gokai addressed again"], "later edit reuses dispatched send receipt")
})

test("a revision arriving during native send retains the issued receipt and edits only after send completion", { timeout: 5000 }, async t => {
  let release!: () => void, entered!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  const sends: string[] = [], edits: string[] = [], receipts = new WeakMap<object, string>()
  const token = makeReplyReceipt()
  const driver: ChatDriver = {
    run: emit => Effect.promise(async () => {
      emit(message(1, "@Gokai write a rain poem"))
      await started
      emit(message(2, "@Gokai write a poem about spring"))
      release()
    }),
    history: unused,
    reply: (_request, text, _id, onReceipt) => Effect.promise(async () => {
      onReceipt?.(token); receipts.set(token, "same-outgoing-id"); entered()
      await blocked
      sends.push(text)
    }),
    editReply: (_request, text, receipt) => Effect.sync(() => {
      assert.equal(receipts.get(receipt), "same-outgoing-id"); edits.push(text)
    })
  }
  const provider: SummaryProvider = { summarize: unused,
    planIntent: () => Effect.succeed({ kind: "chat", window: null, text: null }),
    answerGeneral: question => Effect.succeed({ status: "answered" as const, answer: question.includes("spring") ? "Spring poem" : "Rain poem" }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(sends, ["Rain poem"])
  assert.deepEqual(edits, ["Spring poem"])
})

test("a quoted follow-up inherits the edited answer context on the same outgoing ID", { timeout: 5000 }, async t => {
  const original = { ...message(1, "@Gokai draft a picnic plan"), revision: undefined }
  let emit!: (message: ChatMessage) => void, finish!: () => void, firstSent!: () => void
  const complete = new Promise<void>(resolve => { finish = resolve }), initial = new Promise<void>(resolve => { firstSent = resolve })
  const receipt = makeReplyReceipt(), tokens = new WeakSet<object>(), turns: string[][] = [], replacements: string[] = []
  const driver: ChatDriver = {
    run: send => Effect.promise(async () => {
      emit = send; send(original); await initial
      await new Promise(resolve => setTimeout(resolve, 40))
      send({ ...original, revision: { sequence: 1, editedAt: original.timestamp + 1 }, text: "@Gokai draft a picnic plan for rain" })
      await complete
    }),
    history: unused,
    reply: (request, _text, onId, onReceipt) => Effect.sync(() => {
      if (request.id === original.id) { onId?.("edited-answer-id"); tokens.add(receipt); onReceipt?.(receipt); firstSent() }
      else finish()
    }),
    editReply: (_request, text, token) => Effect.sync(() => {
      assert.ok(tokens.has(token)); replacements.push(text)
      emit({ ...original, id: "manual-owner-copy", revision: undefined, text, fromSelf: true, selfOrigin: "operator", speakerKey: "linked-human-account" })
      emit({ ...original, id: "quote-manual-copy", replyToId: "manual-owner-copy", timestamp: 20_000, revision: undefined, text: "and what should I bring?" })
      emit({ ...original, id: "follow-up", replyToId: "edited-answer-id", timestamp: 20_000, revision: undefined, text: "and what should I bring?" })
    })
  }
  const provider: SummaryProvider = {
    summarize: unused,
    planIntent: () => Effect.succeed({ kind: "chat", window: null, text: null }),
    answerGeneral: question => Effect.succeed({ status: "answered" as const, answer: question.includes("rain") ? "Rain-ready picnic plan." : "Sunny picnic plan." }),
    planFollowUp: input => Effect.sync(() => { turns.push(input.dialogue.turns.map(turn => turn.utterance)); return { kind: "context" as const, answer: "Bring a raincoat." } }),
    verifyFollowUp: () => Effect.succeed(true)
  }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(replacements, ["Rain-ready picnic plan."])
  assert.deepEqual(turns, [["@Gokai draft a picnic plan for rain"]])
})

test("an edited summary-scope argument reuses only its consumed prompt and original root cutoff", { timeout: 5000 }, async t => {
  const root: ChatMessage = { ...message(0, "@Gokai summarize the room"), id: "root", timestamp: 100, revision: undefined }
  let emit!: (message: ChatMessage) => void
  let finish!: () => void
  const stopped = new Promise<void>(resolve => { finish = resolve })
  const receipt = makeReplyReceipt(), reads: { anchor: string; limit?: number }[] = [], edits: string[] = []
  const driver: ChatDriver = {
    run: send => Effect.promise(async () => { emit = send; send(root); await stopped }),
    history: (request, query) => Effect.sync(() => { reads.push({ anchor: request.id, limit: query.limit }); return { complete: true, messages: [] } }),
    formatSummary: () => "Synthetic scope summary.",
    reply: (request, _text, onId, onReceipt) => Effect.sync(() => {
      if (request.id === "root") {
        onId?.("scope-prompt-id")
        emit({ ...root, id: "argument", timestamp: 200, replyToId: "scope-prompt-id", text: "3" })
      } else {
        onId?.("same-answer-id"); onReceipt?.(receipt)
        emit({ ...request, revision: { sequence: 1, editedAt: 300 }, text: "5" })
      }
    }),
    editReply: (_request, text, token) => Effect.sync(() => { assert.equal(token, receipt); edits.push(text); finish() })
  }
  const provider: SummaryProvider = { summarize: () => Effect.succeed({ participants: [], events: ["Synthetic event."], discussions: [] }),
    planIntent: () => Effect.succeed({ kind: "summary", window: null, text: null }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(reads.map(row => row.anchor), ["root", "root"])
  assert.deepEqual(reads.map(row => row.limit), [3, 5])
  assert.equal(edits.length, 1)
})

test("a superseded pending note plan cannot mutate the seeded SQLite scope", { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "live-revision-superseded-notes-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const memory = makeSqliteMemory(directory), scope = { namespace: "fixture-account", chatId: "fixture-room", threadId: "fixture-thread" }
  assert.equal(await Effect.runPromise(memory.add(scope, "authenticated-peer", "keep this note")), "added")
  let release!: () => void, started!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve }), planning = new Promise<void>(resolve => { started = resolve })
  const driver: ChatDriver = { run: emit => Effect.promise(async () => {
    emit({ ...message(0, "@Gokai remember a second note"), revision: undefined }); await planning
    emit(message(1, "@Gokai tell me a joke")); release()
  }), history: unused, memoryIdentity: () => ({ namespace: scope.namespace, author: "authenticated-peer" }), reply: () => Effect.void,
    editReply: unused } // Edit-capable fixture; the superseded original must never deliver anything to replace.
  const provider: SummaryProvider = { summarize: unused, answerGeneral: () => Effect.succeed({ status: "answered" as const, answer: "A synthetic joke." }),
    planIntent: text => text.includes("remember") ? Effect.promise(async () => { started(); await blocked; return { kind: "remember", window: null, text: "a second note" } })
      : Effect.succeed({ kind: "chat", window: null, text: null }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", memory }), { signal: t.signal })
  assert.deepEqual(await Effect.runPromise(memory.list(scope)), [{ text: "keep this note" }])
})

test("edited remember/forget requests never mutate a seeded SQLite note scope", { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "live-revision-notes-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const memory = makeSqliteMemory(directory), scope = { namespace: "fixture-account", chatId: "fixture-room", threadId: "fixture-thread" }
  assert.equal(await Effect.runPromise(memory.add(scope, "authenticated-peer", "keep this note")), "added")
  let adds = 0, forgets = 0
  const guardedMemory: typeof memory = { ...memory,
    add: (...args) => Effect.suspend(() => { adds++; return memory.add(...args) }),
    forget: (...args) => Effect.suspend(() => { forgets++; return memory.forget(...args) }) }
  const events = ["@Gokai remember a second note", "@Gokai forget keep this note"].map((text, index): ChatMessage => ({ ...message(1, text), id: `note-${index}` }))
  const replies: string[] = []
  const driver: ChatDriver = { run: emit => Effect.sync(() => events.forEach(emit)), history: unused,
    memoryIdentity: () => ({ namespace: scope.namespace, author: "authenticated-peer" }),
    reply: (_request, text) => Effect.sync(() => { replies.push(text) }),
    editReply: unused } // First edited triggers produce fresh refusals, never native replacements.
  const provider: SummaryProvider = { summarize: unused, planIntent: text => Effect.succeed(text.includes("remember")
    ? { kind: "remember", window: null, text: "a second note" } : { kind: "forget", window: null, text: "keep this note" }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", memory: guardedMemory }), { signal: t.signal })
  assert.deepEqual(await Effect.runPromise(memory.list(scope)), [{ text: "keep this note" }])
  assert.equal(replies.length, 2)
  assert.deepEqual({ adds, forgets }, { adds: 0, forgets: 0 })
  assert.ok(replies.every(text => /edits do not change saved notes/i.test(text)))
})

// Both model phases must yield their lane without waiting for a superseded provider to return.
test("superseded planning and generation are interrupted without interrupting the listener", { timeout: 5000 }, async t => {
  for (const phase of ["plan", "answer"] as const) {
    let entered!: () => void, delivered!: () => void, cancelled = 0
    const started = new Promise<void>(resolve => { entered = resolve }), done = new Promise<void>(resolve => { delivered = resolve })
    const sent: string[] = [], old = { ...message(0, "@Gokai old request"), revision: undefined }
    const stalled = Effect.andThen(Effect.sync(entered), Effect.never).pipe(Effect.onInterrupt(() => Effect.sync(() => { cancelled++ })))
    const driver: ChatDriver = { history: unused,
      run: emit => Effect.promise(async () => { emit(old); await started; emit(message(1, "@Gokai current request")); await done }),
      reply: (_request, text) => Effect.sync(() => { sent.push(text); delivered() }),
      editReply: unused } // The old work must be interrupted before its first native send.
    const provider: SummaryProvider = { summarize: unused,
      planIntent: text => phase === "plan" && text === "old request" ? stalled : Effect.succeed({ kind: "chat", window: null, text: null }),
      answerGeneral: text => phase === "answer" && text === "@Gokai old request" ? stalled : Effect.succeed({ status: "answered" as const, answer: "Current answer." }) }
    await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
    assert.deepEqual(sent, ["Current answer."])
    assert.equal(cancelled, 1, phase)
  }
})

test("edit retention does not cancel an ordinary dispatch burst larger than 128 requests", { timeout: 5000 }, async t => {
  let planned = 0, delivered = 0
  const driver: ChatDriver = { history: unused,
    run: emit => Effect.sync(() => { for (let i = 0; i < 180; i++) emit({ ...message(0, "@Gokai say hello"), id: `request-${i}`, revision: undefined }) }),
    reply: () => Effect.sync(() => { delivered++ }) }
  const provider: SummaryProvider = { summarize: unused,
    planIntent: () => Effect.sync(() => { planned++; return { kind: "chat", window: null, text: null } }),
    answerGeneral: () => Effect.succeed({ status: "answered" as const, answer: "Hello." }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", rateLimit: { userRequests: 200 } }), { signal: t.signal })
  assert.deepEqual({ planned, delivered }, { planned: 180, delivered: 180 })
})

test("an explicitly addressed operator request can be revised without making manual account messages bot origins", { timeout: 5000 }, async t => {
  const original: ChatMessage = { ...message(0, "@Gokai first request"), fromSelf: true, selfOrigin: "operator", revision: undefined }
  let emit!: (m: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve }), token = makeReplyReceipt(), sent: string[] = [], edited: string[] = []
  const driver: ChatDriver = { history: unused,
    run: send => Effect.promise(async () => { emit = send; send(original); await done }),
    reply: (_request, text, _id, onReceipt) => Effect.sync(() => {
      sent.push(text); onReceipt?.(token)
      emit({ ...original, revision: { sequence: 1, editedAt: original.timestamp + 1 }, text: "@Gokai updated request" })
    }),
    editReply: (_request, text, receipt) => Effect.sync(() => { assert.equal(receipt, token); edited.push(text); finish() }) }
  const provider: SummaryProvider = { summarize: unused, planIntent: () => Effect.succeed({ kind: "chat", window: null, text: null }),
    answerGeneral: text => Effect.succeed({ status: "answered" as const, answer: text }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(sent, ["@Gokai first request"])
  assert.deepEqual(edited, ["@Gokai updated request"])
})

test("a failed acknowledgement retains ownership but never confirms the old continuation or retries a fresh send", async () => {
  const replies = new AskReplies(), token = makeReplyReceipt(), original = { ...message(0, "@Gokai first"), revision: undefined }
  let sends = 0, edits = 0
  const origin = { kind: "standalone" as const, language: "en", turns: [] }
  const driver: ChatDriver = { history: unused, run: () => Effect.void,
    reply: (_request, _text, onId, onReceipt) => Effect.gen(function*() {
      sends++; onReceipt?.(token); onId?.("owned-id")
      return yield* Effect.fail(new Error("acknowledgement uncertain"))
    }),
    editReply: (_request, _text, receipt, onId) => Effect.sync(() => { assert.equal(receipt, token); edits++; onId?.("owned-id") }) }
  await assert.rejects(Effect.runPromise(replies.send(driver, original, "old", origin)), /uncertain/)
  assert.equal(replies.lookup(original.chatId, original.threadId, "owned-id"), undefined)
  assert.equal(replies.tracked(original.chatId, original.threadId, "owned-id"), true)
  await Effect.runPromise(replies.send(driver, message(1, "@Gokai new"), "new", origin))
  assert.deepEqual({ sends, edits }, { sends: 1, edits: 1 })
  assert.equal(replies.confirmed(replies.lookup(original.chatId, original.threadId, "owned-id")!), true)
})

test("selected drivers reject cloned, foreign-source and replayed edit receipts even if the backend would accept them", async () => {
  const original = { ...message(0, "@Gokai original"), revision: undefined }, edited = message(1, "@Gokai edited")
  const other = { ...edited, id: "another-source" }, token = makeReplyReceipt()
  let editedCalls = 0
  const base: ChatDriver = { run: emit => Effect.sync(() => [original, edited, other].forEach(emit)), history: unused,
    reply: (_request, _text, _id, onReceipt) => Effect.sync(() => onReceipt?.(token)),
    editReply: () => Effect.sync(() => { editedCalls++ }), withSelection: () => base }
  const binding = "c".repeat(64), key = "plugin:revision-fixture"
  const [listener] = await prepareListeners({ get: () => ({ key, label: "Fixture", binding, load: async () => base }) }, {
    version: 1, listeners: [{ driver: key, binding, account: "fixture-account", chats: [{ kind: "group", id: original.chatId }] }] })
  const driver = listener!.driver
  await Effect.runPromise(driver.run(() => {}))
  await Effect.runPromise(driver.reply(original, "old"))
  for (const [request, receipt] of [[edited, { ...token }], [{ ...edited }, token], [other, token]] as const) {
    await assert.rejects(Effect.runPromise(driver.editReply!(request, "bad", receipt)), /outside the selected/)
  }
  await Effect.runPromise(driver.editReply!(edited, "new", token))
  await assert.rejects(Effect.runPromise(driver.editReply!(edited, "replayed", token)), /outside the selected/)
  assert.equal(editedCalls, 1)
})

test("other rooms cannot evict an in-flight reply receipt or continuation target before its queued replacement", { timeout: 5000 }, async t => {
  const replies = new AskReplies(), original = { ...message(0, "@Gokai original"), revision: undefined }
  let release!: () => void, entered!: () => void, sends = 0, edits = 0
  const blocked = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  const token = makeReplyReceipt()
  const driver: ChatDriver = { history: unused, run: () => Effect.void,
    reply: (request, _text, onId, onReceipt) => Effect.promise(async () => {
      sends++
      onReceipt?.(request.id === original.id ? token : makeReplyReceipt())
      onId?.(`out:${request.id}`)
      if (request.id === original.id) { entered(); await blocked }
    }),
    editReply: (_request, _text, receipt) => Effect.sync(() => { assert.equal(receipt, token); edits++ }) }
  const origin = { kind: "standalone" as const, language: "en", turns: [] }
  const pending = Effect.runPromise(replies.send(driver, original, "old", origin), { signal: t.signal })
  const settled = pending.then(() => undefined, () => undefined)
  t.after(async () => { release(); await settled })
  await started
  for (let i = 0; i < 140; i++) await Effect.runPromise(replies.send(driver, { ...original, id: `other-${i}`, chatId: `room-${i}` }, "other", origin))
  assert.equal(replies.tracked(original.chatId, original.threadId, `out:${original.id}`), true)
  assert.equal(replies.confirmed(replies.lookup(original.chatId, original.threadId, `out:${original.id}`)!), false)
  await assert.rejects(Effect.runPromise(replies.send(driver, message(1, "@Gokai updated"), "new")), /already active/)
  release(); await pending
  assert.equal(replies.confirmed(replies.lookup(original.chatId, original.threadId, `out:${original.id}`)!), true)
  await Effect.runPromise(replies.send(driver, message(1, "@Gokai updated"), "new", origin))
  assert.equal(replies.confirmed(replies.lookup(original.chatId, original.threadId, `out:${original.id}`)!), true)
  assert.deepEqual({ sends, edits }, { sends: 141, edits: 1 })
})

test("expired reply ownership cannot refresh itself or fall back to a duplicate send", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 })
  const replies = new AskReplies(), token = makeReplyReceipt(), original = { ...message(0, "@Gokai original"), revision: undefined }
  let sends = 0, edits = 0
  const driver: ChatDriver = { history: unused, run: () => Effect.void,
    reply: (_request, _text, _onId, onReceipt) => Effect.sync(() => { sends++; onReceipt?.(token) }),
    editReply: () => Effect.sync(() => { edits++ }) }
  await Effect.runPromise(replies.send(driver, original, "old"))
  t.mock.timers.tick(30 * 60_000)
  await Effect.runPromise(replies.send(driver, message(1, "@Gokai updated"), "new"))
  assert.deepEqual({ sends, edits }, { sends: 1, edits: 0 })
})

test("an edited argument cannot revive a scope prompt consumed by another logical source", { timeout: 5000 }, async t => {
  const root = { ...message(0, "@Gokai summarize"), id: "competing-root", timestamp: 100, revision: undefined }
  const losing = { ...root, id: "losing-argument", timestamp: 200, replyToId: "shared-scope", text: "5", speakerKey: "author-a" }
  const winning = { ...losing, id: "winning-argument", speakerKey: "author-b", text: "3" }
  let emit!: (m: ChatMessage) => void, finish!: () => void, plans = 0, edits = 0
  const done = new Promise<void>(resolve => { finish = resolve }), sent: string[] = [], reads: number[] = []
  const driver: ChatDriver = { run: send => Effect.promise(async () => { emit = send; send(root); await done }),
    history: (request, query) => Effect.sync(() => { assert.equal(request, root); reads.push(query.limit); return { messages: [], complete: true } }),
    formatSummary: () => "Winning scope summary.",
    reply: (request, _text, onId, onReceipt) => Effect.sync(() => {
      sent.push(request.id)
      if (request.id === root.id) { onId?.("shared-scope"); emit(winning); emit(losing) }
      else {
        onReceipt?.(makeReplyReceipt())
        emit({ ...losing, revision: { sequence: 1, editedAt: 300 }, text: "7" })
        finish()
      }
    }), editReply: () => Effect.sync(() => { edits++ }) }
  const provider: SummaryProvider = { summarize: unused,
    planIntent: () => Effect.sync(() => { plans++; return { kind: "summary", window: null, text: null } }) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(sent, [root.id, winning.id])
  assert.deepEqual(reads, [3])
  assert.deepEqual({ plans, edits }, { plans: 1, edits: 0 })
})
