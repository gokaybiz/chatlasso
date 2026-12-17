import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"

const fx = intentFixture()

const message = (id: string, text: string, replyToId?: string): ChatMessage => ({ chatId: "room", threadId: "thread", id, replyToId,
  timestamp: Date.UTC(2025, 0, 1) + Number(id), speaker: "Private Person", speakerKey: "private-account-id", senderHash: "5ea1babe",
  text, fromSelf: false, isDirect: false, mentionsSelf: false, historical: false })

test("verified standalone quotes chain through natural chat and scoped contextual revisions without private identity", async () => {
  const requests = [message("1", fx.chat("Plan a picnic")), message("2", fx.chat("Make it cheaper"), "bot-1"), message("3", fx.ask("5", "Make this version rainproof"), "bot-2")]
  const inputs: unknown[] = [], verifications: unknown[] = [], replies: string[] = []
  let history = 0, sent = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"),
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "Picnic plan: bring sandwiches." }),
    planFollowUp: input => Effect.sync(() => {
      inputs.push(input)
      return { kind: "context", answer: `Revision ${inputs.length}: ${input.latestUtterance}` }
    }),
    verifyFollowUp: input => Effect.sync(() => { verifications.push(input); return true })
  }
  const driver: ChatDriver = {
    run: emit => Effect.gen(function* () { for (const request of requests) { emit(request); yield* Effect.sleep("30 millis") } }),
    history: () => Effect.sync(() => { history++; return { complete: true, messages: [] } }),
    reply: (_request, text, delivered) => Effect.sync(() => { replies.push(text); delivered?.(`bot-${++sent}`) })
  }
  await Effect.runPromise(fx.run(driver, provider))
  assert.deepEqual(replies, ["Picnic plan: bring sandwiches.", "Revision 1: @Gokai Make it cheaper", "Revision 2: @Gokai Make this version rainproof"])
  assert.equal(history, 2) // Recent ambient reads do not become scoped transcript searches.
  assert.equal(inputs.length, 2)
  const dialogue = (inputs[1] as { dialogue: { turns: unknown[]; standalone?: true; currentRequester: string } }).dialogue
  assert.equal(dialogue.standalone, true)
  assert.equal(dialogue.currentRequester, "user")
  assert.equal(dialogue.turns.length, 2)
  assert.equal(JSON.stringify([...inputs, ...verifications]).includes("private-account-id"), false)
  assert.equal(JSON.stringify([...inputs, ...verifications]).includes("5ea1babe"), false)
  assert.equal(JSON.stringify([...inputs, ...verifications]).includes("Private Person"), true) // Public speaker labels are now intentional conversational context.
  assert.equal(verifications.length, 2)
})

test("a quoted clarification of an ordinary answer searches the group archive instead of reusing the draft", { timeout: 8_000 }, async t => {
  const topic = "The group chose enamel badges for the spring fair."
  const requests = [message("1", fx.chat("What is this conversation?")),
    message("2", fx.ask(null, "I mean the discussion in the group—what is it about?"), "native:1")]
  const replies: string[] = [], searched: number[] = []
  let citedRemoteSource = false
  let release!: () => void
  const firstSent = new Promise<void>(resolve => { release = resolve })
  let historyCall = 0, followups = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"),
    answerGeneral: () => Effect.succeed({ status: "answered", answer: "This is a conversation about the bot." }),
    planFollowUp: () => Effect.sync(() => { followups++; return { kind: "context", answer: "The conversation is about the bot." } }),
    verifyFollowUp: () => Effect.succeed(true),
    answer: input => Effect.sync(() => {
      assert.equal(input.question, requests[1]!.text)
      const position = input.messages.findIndex(row => row.text === topic)
      citedRemoteSource ||= position >= 0
      return position >= 0
        ? { found: true, language: "en", answer: topic, evidence: [{ message: position + 1, quote: topic }] }
        : { found: false, language: "en", answer: "", evidence: [] }
    }),
    verifyAnswer: check => Effect.succeed(check.evidence.some(row => row.text === topic))
  }
  const driver: ChatDriver = {
    run: emit => Effect.promise(async () => { emit(requests[0]!); await firstSent; emit(requests[1]!) }),
    history: (anchor, query) => Effect.sync(() => {
      historyCall++
      if (anchor.id === requests[0]!.id) return { complete: true, messages: [] }
      // Each search pass has a bounded ambient read followed by its actual evidence window.
      if (historyCall % 2 === 0) return { complete: true, messages: [] }
      searched.push(query.limit)
      const messages = Array.from({ length: query.limit }, (_, index) => ({
        ...requests[0]!, id: `archive-${index}`, timestamp: requests[1]!.timestamp - 1_000 - (query.limit - index),
        text: index === query.limit - 1 && query.limit >= 200 ? topic : `Unrelated filler ${index}`,
        speaker: index === query.limit - 1 && query.limit >= 200 ? "Mira" : "Filler", historical: true, mentionsSelf: false
      }))
      return { complete: false, messages }
    }),
    reply: (request, text, nativeId) => Effect.sync(() => {
      replies.push(text); nativeId?.(`native:${request.id}`)
      if (request.id === requests[0]!.id) release()
    })
  }
  await Effect.runPromise(fx.run(driver, provider, { maxMessages: 500 }), { signal: t.signal })
  assert.deepEqual(searched, [100, 200])
  assert.equal(followups, 0, "the prior ordinary answer cannot redirect an admitted fresh history task")
  assert.equal(citedRemoteSource, true, "the answer provider received the remote archive hit")
  assert.equal(replies.length, 2)
  assert.match(replies[1]!, /enamel badges/)
  assert.doesNotMatch(replies[1]!, /conversation is about the bot/)
})

test("switching from a draft to a factual question searches the new window and binds ‘I’ only to actual originals", async () => {
  const fact = "I suggested the garden venue.", decoy = "I suggested the river venue.", q = "Which venue did I suggest?"
  const root = message("1", fx.chat("Plan a picnic")), current = message("2", fx.ask("5", q), "bot-1")
  let historyAnchor = "", historyLimit = 0, emit!: (m: ChatMessage) => void, finish!: () => void
  const replies: string[] = [], done = new Promise<void>(r => { finish = r })
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"), answerGeneral: () => Effect.succeed({ status: "answered", answer: "Here is an invented picnic draft." }),
    planFollowUp: input => Effect.sync(() => {
      assert.equal(input.dialogue.turns.length, 1)
      assert.doesNotMatch(JSON.stringify(input), /private-account-id|5ea1babe/)
      return { kind: "search", question: q }
    }),
    verifyFollowUp: () => Effect.succeed(true),
    answer: input => Effect.sync(() => {
      assert.equal(input.question, q)
      assert.deepEqual(input.messages.map(m => [m.text, m.byCurrentRequester]), [[decoy, undefined], [fact, true]])
      assert.ok(!JSON.stringify(input).includes("private-account-id"))
      return { found:true, language:"en", answer:"You suggested the garden venue.", evidence:[{ message:2, quote:fact }] }
    }),
    verifyAnswer: check => Effect.succeed(check.evidence[0]?.text === fact && !!check.evidence[0].byCurrentRequester)
  }
  const driver: ChatDriver = {
    run: send => Effect.promise(async () => { emit=send; send(root); await done }),
    history: (anchor, query) => Effect.sync(() => {
      historyAnchor = anchor.id; historyLimit = query.limit
      return { complete:true, messages:[{ ...message("-1",decoy), speakerKey:"different-account", senderHash:"1234cafe" }, message("0",fact)] }
    }),
    reply: (req, text, delivered) => Effect.sync(() => {
      replies.push(text); delivered?.("bot-" + req.id)
      if (req === root) emit(current); else finish()
    })
  }
  await Effect.runPromise(fx.run(driver, provider))
  assert.equal(historyAnchor, "2"); assert.equal(historyLimit, 5)
  assert.equal(replies.length, 2); assert.match(replies[1]!, /You suggested the garden venue/); assert.doesNotMatch(replies[1]!, /river|invented/)
})

test("a failed semantic verifier does not publish an unverified standalone revision", async () => {
  const requests = [message("1", fx.chat("Plan a picnic")), message("2", fx.chat("Make it cheaper"), "bot-1")]
  const replies: string[] = []
  let sent = 0
  const provider: SummaryProvider = {
    summarize: () => Effect.die("unexpected"), answerGeneral: () => Effect.succeed({ status: "answered", answer: "Picnic plan." }),
    planFollowUp: () => Effect.succeed({ kind: "context", answer: "unverified revision" }),
    verifyFollowUp: () => Effect.succeed(false)
  }
  const driver: ChatDriver = { run: emit => Effect.gen(function* () { for (const request of requests) { emit(request); yield* Effect.sleep("30 millis") } }), history: () => Effect.die("unexpected archive read"),
    reply: (_request, text, delivered) => Effect.sync(() => { replies.push(text); delivered?.(`bot-${++sent}`) }) }
  await Effect.runPromise(fx.run(driver, provider))
  assert.equal(replies[0], "Picnic plan.")
  assert.notEqual(replies[1], "unverified revision")
})

test("after a quoted search, the next plain reply uses its new grounded window; a fresh addressed chat does not inherit it", { timeout: 8_000 }, async t => {
  const cmds = [fx.chat("Draw a boat"), fx.ask("5", "What venue did the group pick?"), "Which original says so?",
    fx.ask("2", "Where are we meeting now?"), "Repeat the evidence", fx.chat("Create a fresh painting"), fx.chat("Revise the painting")]
  fx.chat(cmds[2]!)
  fx.chat(cmds[4]!)
  const roomFact = "The group booked Birch Studio.", searches: [string,number][] = [], deliveries: string[] = [], fresh: string[] = []
  let push!: (r: ChatMessage) => void, finish!: () => void
  const done = new Promise<void>(r => { finish = r })
  const driver: ChatDriver = {
    run: emit => Effect.promise(async () => { push=emit; emit(message("10",cmds[0]!)); await done }),
    history: (anchor,q) => Effect.sync(() => { searches.push([anchor.id,q.limit]); return {complete:true,messages:[message("0",roomFact)]} }),
    reply: (req,text,register) => Effect.sync(() => {
      const i = deliveries.length; deliveries.push(text); const id="bot-"+req.id; register?.(id)
      if (i+1<cmds.length) push(message(String(11+i),cmds[i+1]!,i === 4 ? undefined : id)); else finish()
    })
  }
  const provider: SummaryProvider = { summarize: () => Effect.die("not a summary"),
    answerGeneral: q => Effect.sync(() => {fresh.push(q);return {status:"answered" as const,answer:q.includes("boat")?"A blue sail.":"A green painting."}}),
    planFollowUp: input => Effect.sync(() => {
      const q=input.latestUtterance
      if (q.includes("painting")) {
        assert.equal(input.dialogue.standalone,true)
        assert.deepEqual(input.dialogue.turns.map(t=>t.reply),["A green painting."])
        assert.ok(!JSON.stringify(input.dialogue).includes(roomFact));return {kind:"context" as const,answer:"The green painting now has a silver frame."}
      }
      if (q.includes("Which original") || q.startsWith("Repeat")) {
        assert.equal(input.dialogue.standalone,undefined);assert.equal(input.priorVerifiedSourcesAvailable,true)
        return {kind:"reuse" as const}
      }
      assert.equal(input.priorVerifiedSourcesAvailable,false);return {kind:"search" as const,question:q}
    }),
    verifyFollowUp: () => Effect.succeed(true),
    answer: () => Effect.succeed({found:true,language:"en",answer:roomFact,evidence:[{message:1,quote:roomFact}]}),
    verifyAnswer: () => Effect.succeed(true)
  }
  await Effect.runPromise(fx.run(driver,provider,{botName:"Gokai"}), { signal: t.signal })
  assert.deepEqual(searches.filter(([,limit])=>limit !== 100),[["11",5],["11",5],["13",2],["13",2]])
  assert.deepEqual(searches.filter(([,limit])=>limit === 100).map(([id])=>id),["10","11","12","13","14","15","16"])
  assert.deepEqual(fresh,["@Gokai Draw a boat","@Gokai Create a fresh painting"])
  assert.equal(deliveries.length,7);assert.match(deliveries[6]!,/silver frame/)
})
