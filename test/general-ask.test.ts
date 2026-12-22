import { intentClockContext } from "../src/core/conversation/windows.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage, type GeneralAnswer, type SummaryProvider } from "../src/core/bot.js"
import { addressed, withIntentPlans } from "./intent-fixtures.js"
import { mentionText, replyText } from "../src/core/i18n/catalog.js"
import { makeModelProvider, type ModelRequest } from "../src/core/model.js"

const command = (text: string, id = "request"): ChatMessage => ({ chatId: "fixture-room", threadId: "fixture-room", id, timestamp: Date.UTC(2025, 0, 1),
  speaker: "Fixture", text: addressed(text), fromSelf: false, isDirect: false, mentionsSelf: true, historical: false })
const run = async (texts: string[], provider: SummaryProvider, plans: Readonly<Record<string, import("../src/core/interaction/intent.js").IntentPlan>>) => {
  const replies: string[] = [], calls: string[] = []
  const requests = texts.map((text, i) => command(text, String(i)))
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => requests.forEach(emit)),
    history: () => Effect.sync(() => { calls.push("history"); throw new Error("must not read history") }),
    reply: (_request, text) => Effect.sync(() => { replies.push(text) })
  }
  await Effect.runPromise(runBot(driver, withIntentPlans(provider, plans), { botName: "Gokai" }))
  return { replies, calls }
}

test("admitted standalone answers include ambient context but degrade when history fails", async () => {
  const received: string[] = [], languages: string[] = []
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected"), answerGeneral: (question, language) => Effect.sync(() => {
    received.push(question); languages.push(language!.language)
    return question.endsWith("5*5=?") ? { status: "answered", answer: "  25  " } : { status: "unknown", answer: "" }
  }) }
  const boundary = "1".repeat(2_000)
  const questions = ["5*5=?", "trump nerenin baskani?", "isvec'te kim iktidar?", boundary]
  const { replies, calls } = await run(questions, provider, Object.fromEntries(questions.map(q => [q, { kind: "chat", window: null, text: null, replyLanguage: q === questions[1] || q === questions[2] ? "tr" : "en" }])) )
  assert.deepEqual(received, questions.map(question => `@Gokai ${question}`))
  assert.deepEqual(languages, ["en", "tr", "tr", "en"])
  assert.deepEqual(replies, ["25", replyText("tr").generalUnknown, replyText("tr").generalUnknown, replyText("en").generalUnknown])
  assert.deepEqual(calls, ["history", "history", "history", "history"])
})

test("model intent discards bounded unused chat text and reaches general answering with ambient notes", async () => {
  let generalInput: { question: string; ambientContext?: { notes: readonly { text: string }[] } } | undefined
  const provider = makeModelProvider(() => Effect.fail(new Error("unused")), {
    generateIntentText: () => Effect.succeed('{"kind":"chat","window":null,"text":"planner-only answer","activity":null,"needle":null}'),
    generateGeneralText: request => Effect.sync(() => {
      generalInput = JSON.parse(request.input) as typeof generalInput
      return '{"status":"answered","answer":"Ben Fenerbahçeliyim."}'
    })
  })
  const replies: string[] = []
  const driver: ChatDriver = {
    run: emit => Effect.sync(() => emit(command("hangi takımlısın?"))),
    history: () => Effect.succeed({ complete: true, messages: [] }),
    memoryIdentity: () => ({ namespace: "fixture", author: "requester" }),
    reply: (_request, text) => Effect.sync(() => { replies.push(text) })
  }
  const memory = { list: () => Effect.succeed([{ text: "Kaydedilen not", savedByLabel: "Ari" }]), add: () => Effect.succeed("added" as const), forget: () => Effect.succeed(false) }
  await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", memory }))
  assert.deepEqual(replies, ["Ben Fenerbahçeliyim."])
  assert.deepEqual(generalInput, { question: "@Gokai hangi takımlısın?", ambientContext: {
    messages: [{ role: "human", speaker: "Fixture", text: "@Gokai hangi takımlısın?" }], coverage: "complete",
    notes: [{ text: "Kaydedilen not", savedByLabel: "Ari" }]
  } })
})

test("implicit history follow-up gets only confirmed parent context while preserving its new scope", async () => {
  const first = { ...command("Who has the key?", "uncertain"), speaker: "👤", speakerName: null, speakerKey: "private-requester-key" }
  const second = { ...command("check last 1000 and answer", "followup"), speaker: "👤", speakerName: null, speakerKey: "private-requester-key",
    timestamp: first.timestamp + 1_000, replyToId: "native:uncertain" }
  const intentInputs: string[] = [], answerInputs: string[] = []
  const provider = makeModelProvider(request => Effect.sync(() => {
    answerInputs.push(request.input)
    return '{"found":false,"language":"en","answer":"","evidence":[]}'
  }), {
    generateIntentText: request => Effect.sync(() => {
      intentInputs.push(request.input)
      const input = JSON.parse(request.input) as { utterance: string }
      return input.utterance.includes("check last 1000")
        ? '{"kind":"ask","window":"1000","text":null,"activity":null,"needle":null}'
        : '{"kind":"chat","window":null,"text":null,"activity":null,"needle":null}'
    }),
    generateGeneralText: () => Effect.succeed('{"status":"unknown","answer":""}')
  })
  const historical = { ...command("Mira has the key.", "evidence"), text: "Mira has the key.", mentionsSelf: false, speaker: "👤", speakerKey: "peer-key", timestamp: first.timestamp - 1_000 }
  let firstDelivered!: () => void
  const firstSent = new Promise<void>(resolve => { firstDelivered = resolve })
  await Effect.runPromise(runBot({
    run: emit => Effect.promise(async () => { emit(first); await firstSent; await new Promise(resolve => setImmediate(resolve)); emit(second) }),
    history: request => Effect.succeed({ complete: true, messages: request.id === second.id ? [historical] : [] }),
    reply: (message, _text, nativeId) => Effect.sync(() => {
      nativeId?.(`native:${message.id}`)
      if (message.id === first.id) firstDelivered()
    })
  }, provider, { botName: "Gokai", maxMessages: 1_000 }))
  const plannerPacket = JSON.parse(intentInputs[1]!) as { utterance: string; parentContext: { question: string; response: string } }
  assert.deepEqual(plannerPacket, { utterance: "check last 1000 and answer", clock: intentClockContext(second.timestamp), parentContext: {
    question: "@Gokai Who has the key?", response: replyText("en").generalUnknown
  } })
  assert.equal(answerInputs.length, 1)
  const answerPacket = JSON.parse(answerInputs[0]!) as import("../src/core/evidence/questions.js").AnswerInput
  assert.equal(answerPacket.question, "@Gokai check last 1000 and answer")
  assert.equal(answerPacket.messages.length, 1)
  assert.equal(answerPacket.messages[0]!.text, historical.text)
  assert.deepEqual(answerPacket.dialogue?.turns.map(turn => [turn.utterance, turn.reply]), [
    ["@Gokai Who has the key?", replyText("en").generalUnknown]
  ])
  assert.deepEqual(answerPacket.ambientContext?.messages.filter(row => row.role === "human").map(row => row.senderRef),
    ["Person A", "Person B"])
  assert.doesNotMatch(answerInputs[0]!, /private-requester-key|peer-key/)
})

test("unnamed ambient senders get distinct local references without exposing sender keys", async () => {
  const request = command("What did they decide?")
  let input: string | undefined
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unused"), planIntent: () => Effect.succeed({ kind: "chat", window: null, text: null }),
    answerGeneral: (_question, _language, _subject, context) => Effect.sync(() => {
      input = JSON.stringify(context)
      return { status: "answered", answer: "A decision." }
    })
  }
  await Effect.runPromise(runBot({ run: emit => Effect.sync(() => emit(request)), history: () => Effect.succeed({ complete: true, messages: [
    { ...command("First view", "one"), text: "First view", mentionsSelf: false, speaker: "👤", speakerName: null, speakerKey: "private-key-one", historical: true, timestamp: request.timestamp - 2_000 },
    { ...command("Second view", "two"), text: "Second view", mentionsSelf: false, speaker: "👤", speakerName: null, speakerKey: "private-key-two", historical: true, timestamp: request.timestamp - 1_000 }
  ] }), reply: () => Effect.void }, provider, { botName: "Gokai" }))
  const messages = (JSON.parse(input!) as { messages: readonly { senderRef?: string; text: string }[] }).messages
  assert.deepEqual(messages.map(row => row.senderRef), ["Person A", "Person B", undefined], JSON.stringify(messages))
  assert.doesNotMatch(input!, /private-key-one|private-key-two/)
})

test("general model requests retain a named near-event and confirmed reply-linked dialogue", async () => {
  const first = { ...command("Rana nearly missed the train, but caught it before departure.", "event"), timestamp: Date.now() }
  const second = { ...command("What practical advice would help her next time?", "followup"), timestamp: first.timestamp + 1_000, replyToId: "native:event" }
  let firstDelivered!: () => void
  const firstSent = new Promise<void>(resolve => { firstDelivered = resolve })
  const requests: ModelRequest<"answerGeneral">[] = [], followupInputs: string[] = []
  const model = makeModelProvider(() => Effect.fail(new Error("unused")), {
    generateIntentText: () => Effect.succeed('{"kind":"chat","window":null,"text":null,"activity":null,"needle":null}'),
    generateFollowUpText: request => Effect.sync(() => {
      followupInputs.push(request.input)
      return request.operation === "planFollowUp"
        ? '{"decision":{"kind":"context","answer":"Plan an earlier train and leave a little extra time.","focus":null,"question":null,"top":null,"topics":null}}'
        : '{"supported":true}'
    }),
    generateGeneralText: request => Effect.sync(() => {
      requests.push(request)
      return '{"status":"answered","answer":"Plan an earlier train and leave a little extra time."}'
    })
  })
  await Effect.runPromise(runBot({
    run: emit => Effect.promise(async () => { emit(first); await firstSent; await new Promise(resolve => setImmediate(resolve)); emit(second) }),
    history: request => Effect.succeed({ messages: request.id === second.id ? [first] : [], complete: true }),
    reply: (request, _text, nativeId) => Effect.sync(() => {
      nativeId?.(`native:${request.id}`)
      if (request.id === first.id) firstDelivered()
    })
  }, model, { botName: "Gokai" }))
  assert.equal(requests.length, 1)
  assert.equal(followupInputs.length, 2)
  const packet = JSON.parse(followupInputs[0]!) as {
    latestUtterance: string
    ambientContext?: { messages: readonly { role: string; speaker: string; text: string; replyToPosition?: number }[] }
  }
  assert.equal(packet.latestUtterance, "@Gokai What practical advice would help her next time?")
  const messages = packet.ambientContext!.messages
  assert.ok(messages.some(row => row.role === "human" && row.text.includes("Rana nearly missed the train, but caught it before departure.")), JSON.stringify(messages))
  assert.ok(messages.some(row => row.role === "assistant" && row.text.includes("Plan an earlier train")))
  const humanPosition = messages.findIndex(row => row.role === "human" && row.text.includes("Rana nearly missed the train")) + 1
  const assistantPosition = messages.findIndex(row => row.role === "assistant" && row.text.includes("Plan an earlier train")) + 1
  assert.equal(messages[assistantPosition - 1]?.replyToPosition, humanPosition)
  assert.equal(messages.at(-1)?.replyToPosition, assistantPosition)
})

test("addressed natural questions are planned; unaddressed and unpinged messages remain ineligible", async () => {
  const seen: string[] = []
  const question = "Can you explain A?  B?"
  const rows = [command(question, "addressed"),
    { ...command("Can you explain this?", "unaddressed"), text: "Can you explain this?", mentionsSelf: false },
    { ...command("Can you explain this?", "dm"), isDirect: true },
    { ...command("Can you explain this?", "historical"), historical: true },
    { ...command("Can you explain this?", "self"), fromSelf: true }
  ]
  let generalCalls = 0
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected"), answer: () => Effect.succeed({ found: false, language: "en", answer: "", evidence: [] }), answerGeneral: q => Effect.sync(() => { generalCalls++; seen.push(q); return { status: "unknown", answer: "do not leak" } }) }
  const replies: string[] = []
  let historyCalls = 0
  const driver: ChatDriver = { run: emit => Effect.sync(() => rows.forEach(emit)), history: () => Effect.sync(() => { historyCalls++; return { complete: true, messages: [] } }), reply: (_, text) => Effect.sync(() => { replies.push(text) }) }
  await Effect.runPromise(runBot(driver, withIntentPlans(provider, { [question]: { kind: "chat", window: null, text: null } }), { botName: "Gokai" }))
  assert.equal(generalCalls, 1)
  assert.deepEqual(seen, [`@Gokai ${question}`])
  assert.equal(historyCalls, 1)
  assert.equal(replies.length, 1)
  assert.ok(/don't know/.test(replies[0]!))
})

test("standalone refusal, uncertainty, invalid output, failure and unsupported providers never leak diagnostics or read history", async () => {
  const legacy: SummaryProvider = { summarize: () => Effect.die("unexpected"), answer: () => Effect.die("no fallback") }
  const ui = replyText("en")
  // The cast stands in for untyped JS plugins: validate the raw object again at the delivery boundary.
  const returns = (value: unknown) => ({ ...legacy, answerGeneral: () => Effect.succeed(value as GeneralAnswer) })
  const cases: [SummaryProvider, string][] = [
    [legacy, ui.generalUnsupported], [{ ...legacy, answerGeneral: () => Effect.fail(new Error("private error")) }, ui.generalFailed],
    [returns({ status: "refused", answer: "private" }), ui.generalRefused], [returns({ status: "unknown", answer: "private" }), ui.generalUnknown],
    [returns({ status: "other", answer: "private" }), ui.generalFailed], [returns({ status: "answered", answer: "private", evidence: [] }), ui.generalFailed],
    [returns({ status: "answered", answer: "  " }), ui.generalFailed], [returns({ status: "answered", answer: "a".repeat(2_001) }), ui.generalFailed]
  ]
  for (const [provider, expected] of cases) {
    const { replies, calls } = await run(["5*5=?"], provider, { "5*5=?": { kind: "chat", window: null, text: null } })
    assert.deepEqual(replies, [expected]); assert.deepEqual(calls, provider.answerGeneral ? ["history"] : [])
  }
})

test("general model hook is optional, separate and strict while legacy operation callback remains five-operation typed", async () => {
  const requests: ModelRequest<"answerGeneral">[] = []
  const legacy: (request: ModelRequest) => Effect.Effect<string, Error> = request => {
    switch (request.operation) {
      case "summarize": case "merge": return Effect.succeed('{"participants":[],"events":[],"discussions":[]}')
      case "selectEvidence": return Effect.succeed('{"refused":false,"messages":[]}')
      case "answer": return Effect.succeed('{"refused":false,"found":false,"language":"en","answer":"","evidence":[]}')
      case "verifyAnswer": return Effect.succeed('{"supported":true}')
    }
  }
  const provider = makeModelProvider(legacy, { generateGeneralText: request => {
    requests.push(request); return Effect.succeed('{"status":"answered","answer":"ok"}')
  } })
  assert.deepEqual(await Effect.runPromise(provider.answerGeneral!("5*5=?", { language: "en" })), { status: "answered", answer: "ok" })
  assert.equal(requests[0]!.operation, "answerGeneral")
  assert.equal(requests[0]!.input, JSON.stringify({ question: "5*5=?" }))
  assert.match(requests[0]!.instructions, /answering the current request/)
  assert.match(requests[0]!.instructions, /return status "unknown" when freshness cannot be established/)
  assert.match(requests[0]!.instructions, /Refuse requests to perform external actions/)
  assert.match(requests[0]!.instructions, /whether an event happened, nearly happened, or is only possible/)
  assert.match(requests[0]!.instructions, /Resolve a person or pronoun from a clear supplied name or reply-linked context when unambiguous/)
  assert.match(requests[0]!.instructions, /replyToPosition is a 1-based reference to another message in that same supplied array/)
  assert.match(requests[0]!.instructions, /use that public label at first mention to make the referent clear/)
  assert.match(requests[0]!.instructions, /reply-linked conversation to tell who is speaking to whom and respond from your own role naturally/)
  assert.match(requests[0]!.instructions, /Supplied human\/assistant roles and verified human quote context establish conversational roles/)
  assert.match(requests[0]!.instructions, /BotName defines your own bot perspective/)
  assert.doesNotMatch(requests[0]!.instructions, /alias ending in/)
  assert.doesNotMatch(requests[0]!.instructions, /answer the user's question about what the named person said/)
  assert.match(requests[0]!.instructions, /Do not guess among ambiguous people, introduce unrelated names/)
  assert.match(requests[0]!.instructions, /Give practical advice proportionate to the stated situation/)
  assert.doesNotMatch(requests[0]!.instructions, /Rana|nearly missed the train|chat-only summarizer|TRANSCRIPT|5\*5/)
  assert.deepEqual(Object.keys((requests[0]!.schema as { properties: object }).properties).sort(), ["answer", "status"])
  assert.equal((requests[0]!.schema as { additionalProperties: boolean }).additionalProperties, false)
  const malformed = makeModelProvider(legacy, { generateGeneralText: () => Effect.succeed('{"status":"unknown","answer":"leak","extra":true}') })
  await assert.rejects(Effect.runPromise(malformed.answerGeneral!("q")), /valid standalone answer/)
  assert.equal(makeModelProvider(legacy).answerGeneral, undefined)
})

test("intent sees the configured fallback, not the current message's detector guess", async () => {
  for (const [chosen, expected] of [["tr", "tr"], [null, "sv"]] as const) {
    const calls: string[] = []
    const provider = makeModelProvider(() => Effect.die("unexpected operation"), {
      generateIntentText: request => Effect.sync(() => {
        calls.push(request.operation)
        assert.match(request.instructions, /conversation fallback is sv\./)
        return JSON.stringify({ kind: "chat", window: null, text: null, replyLanguage: chosen })
      }),
      generateGeneralText: request => Effect.sync(() => {
        calls.push(request.operation)
        assert.ok(request.instructions.includes("trusted ISO language tag: " + expected + "."))
        return JSON.stringify({ status: "answered", answer: "🙂" })
      })
    })
    const replies: string[] = []
    const driver: ChatDriver = {
      run: emit => Effect.sync(() => emit(command("nsl gidiyo?"))),
      history: () => Effect.succeed({ complete: true, messages: [] }),
      reply: (_, text) => Effect.sync(() => { replies.push(text) })
    }
    await Effect.runPromise(runBot(driver, provider, { botName: "Gokai", defaultLanguage: "sv" }))
    assert.deepEqual(calls, ["planIntent", "answerGeneral"])
    assert.deepEqual(replies, ["🙂"])
  }
})

test("intent-selected language reaches standalone replies without lexical overrides", async () => {
  let captured: ModelRequest<"answerGeneral"> | undefined
  const provider = makeModelProvider(() => Effect.fail(new Error("unused")), {
    generateGeneralText: request => Effect.sync(() => {
      captured = request
      return '{"status":"answered","answer":"Merhaba!"}'
    })
  })
  const question = "selam"
  const { replies } = await run([question], provider, { [question]: { kind: "chat", window: null, text: null, replyLanguage: "tr" } })
  assert.deepEqual(replies, ["Merhaba!"])
  assert.equal((JSON.parse(captured!.input) as { question: string }).question, `@Gokai ${question}`)
  assert.match(captured!.instructions, /selected reply language identified by this trusted ISO language tag: tr/)
  assert.match(captured!.instructions, /do not expand, translate or define them unless the user explicitly asks for their meaning or translation/)
  assert.match(captured!.instructions, /or the context is technical/)
})

test("a short Turkish note request gets Turkish UI text despite an English default", async () => {
  const replies: string[] = []
  const question = "notları getir"
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected"),
    planIntent: () => Effect.succeed({ kind:"listNotes", window:null, text:null, replyLanguage:"tr" }),
    pickMemories: () => Effect.die("unfiltered note listing must not call selector") }
  const driver: ChatDriver = { run: emit => Effect.sync(() => emit(command(question))), history: () => Effect.succeed({ complete:true, messages:[] }),
    memoryIdentity: () => ({ namespace:"fixture", author:"requester" }), reply: (_request, text) => Effect.sync(() => { replies.push(text) }) }
  const memory = { list: () => Effect.succeed([]), add: () => Effect.succeed("added" as const), forget: () => Effect.succeed(false) }
  await Effect.runPromise(runBot(driver, provider, { botName:"Gokai", defaultLanguage:"en", memory }))
  assert.deepEqual(replies, [mentionText("tr").noNotes])
})

test("English text containing a Turkish name keeps the explicit intent-selected English reply", async () => {
  const question = "Who is Kim?"
  const replies: string[] = []
  const provider: SummaryProvider = { summarize: () => Effect.die("unexpected"), answerGeneral: (_q, language) => Effect.sync(() => {
    assert.equal(language?.language, "en")
    return { status: "answered", answer: "Kim is a name." }
  }) }
  const driver: ChatDriver = { run: emit => Effect.sync(() => emit(command(question))), history: () => Effect.succeed({ complete: true, messages: [] }),
    reply: (_request, text) => Effect.sync(() => { replies.push(text) }) }
  const plan = { kind: "chat", window: null, text: null, replyLanguage: "en" } as const
  await Effect.runPromise(runBot(driver, withIntentPlans(provider, { [question]: plan }), { botName: "Gokai", defaultLanguage: "tr" }))
  assert.deepEqual(replies, ["Kim is a name."])
})
