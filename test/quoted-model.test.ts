import { intentClockContext } from "../src/core/conversation/windows.js"
import assert from "node:assert/strict"
import test from "node:test"
import { Effect } from "effect"
import { makeModelProvider, type ModelRequest } from "../src/core/model.js"
import type { GenerateIntentText } from "../src/core/model.js"
import { runBot } from "../src/core/bot.js"
import type { ChatMessage } from "../src/core/message.js"

test("default quoted-task phases use distinct strict planIntent schemas without changing transport operation", async () => {
  const requests: ModelRequest<"planIntent" | "pickMemories">[] = []
  const transport: GenerateIntentText = request => Effect.sync(() => {
    requests.push(request)
    return request.instructions.includes("Classify only the current addressed utterance") ? '{"kind":"respond"}' : '{"decision":{"kind":"general","question":"What was asked?","window":null,"activity":null,"text":null}}'
  })
  const provider = makeModelProvider(() => Effect.die("unused"), { generateQuotedTaskText: transport })
  const permission = await Effect.runPromise(provider.planQuotedTask!({ phase: "authorize", utterance: "answer her question" }))
  const resolution = await Effect.runPromise(provider.planQuotedTask!({ phase: "resolve", utterance: "answer her question",
    subject: { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "What is 2+2?", provenance: "authorized-archive" }, permission: "respond" }))
  const rewritePermission = await Effect.runPromise(provider.planQuotedTask!({ phase: "authorize", utterance: "Rewrite that in simpler words" }))
  assert.deepEqual(permission, { kind: "respond" })
  assert.deepEqual(rewritePermission, { kind: "respond" })
  assert.match(requests[0]!.instructions, /quote-dependent casual social reaction authorizes respond/)
  assert.match(requests[0]!.instructions, /Agreement, disagreement or plausibility questions directed at a named participant.*authorize respond even when quote text is withheld/)
  assert.match(requests[2]!.instructions, /translates, simplifies, rewrites, or otherwise transforms the indicated quote/)
  assert.deepEqual(resolution, { kind: "general", question: "What was asked?" })
  const linkProvider = makeModelProvider(() => Effect.die("unused"), { generateQuotedTaskText: request => Effect.succeed(
    request.instructions.includes("Classify only the current addressed utterance") ? '{"kind":"respond"}' :
      '{"decision":{"kind":"link","question":null,"window":null,"activity":null,"text":null}}') })
  const link = await Effect.runPromise(linkProvider.planQuotedTask!({ phase: "resolve", utterance: "what do you think?",
    subject: { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "https://example.invalid/post", provenance: "authorized-archive" }, permission: "respond" }))
  assert.deepEqual(link, { kind: "link" })
  assert.equal(requests.length, 3)
  assert.deepEqual(requests.map(request => request.operation), ["planIntent", "planIntent", "planIntent"])
  const authorizationWire = JSON.parse(requests[0]!.input)
  assert.deepEqual(authorizationWire, { phase: "authorize", utterance: "answer her question" })
  assert.equal(JSON.stringify(authorizationWire).includes("What is 2+2?"), false)
  assert.notDeepEqual(requests[0]!.schema, requests[1]!.schema)
  assert.match(requests[1]!.instructions, /why someone said something.*grounded chat-history asks/s)
  assert.match(requests[1]!.instructions, /brief request for an opinion or comment.*use general/s)
  assert.match(requests[1]!.instructions, /When the user asks whether the bot agrees.*do not reinterpret this as a request to report whether someone else agreed/s)
  assert.match(requests[1]!.instructions, /treating hypotheticals as premises rather than requiring proof/)
  assert.match(requests[1]!.instructions, /Names and provenance labels are not identity evidence/)
  assert.match(requests[1]!.instructions, /Use link only when the user requests a reaction to or contents of an attached URL-only post/)
  assert.match(requests[1]!.instructions, /Normalize calendar scopes as YYYY-MM-DD or YYYY-MM-DD\.\.YYYY-MM-DD/)
  assert.match(requests[1]!.instructions, /host supplies a bounded quote-centered neighborhood/)
  assert.match(requests[1]!.instructions, /quoted subject is an archived human message or context, not a required analysis task/)
  const schema = requests[1]!.schema as { type: string; required: string[]; properties: { decision: { anyOf: unknown[] } } }
  assert.equal(schema.type, "object")
  assert.deepEqual(schema.required, ["decision"])
  assert.equal(schema.properties.decision.anyOf.length, 5)
  assert.match(requests[1]!.instructions, /Return \{decision:\{kind,question,window,activity,text\}\}/)
  const quotedAsk = makeModelProvider(() => Effect.die("unused"), { generateQuotedTaskText: request => Effect.succeed(
    request.instructions.includes("Classify only the current addressed utterance") ? '{"kind":"respond"}' :
      '{"decision":{"kind":"ask","question":"What was discussed?","window":null,"activity":{"top":4,"topics":true},"text":null}}') })
  assert.deepEqual(await Effect.runPromise(quotedAsk.planQuotedTask!({ phase:"resolve", utterance:"What was discussed?",
    subject:{speaker:"Mira",time:"2023-11-14T22:13:20.000Z",text:"Topic",provenance:"authorized-archive"},permission:"respond"})),
    {kind:"ask",question:"What was discussed?",window:null,activity:{top:4,topics:true}})
  const badProvider = makeModelProvider(() => Effect.die("unused"), { generateQuotedTaskText: request => Effect.succeed(
    request.instructions.includes("Classify only the current addressed utterance") ? '{"kind":"respond","subject":"x"}' : '{"decision":{"kind":"remember","question":null,"window":null,"activity":null,"text":"invented","extra":true}}') })
  await assert.rejects(Effect.runPromise(badProvider.planQuotedTask!({ phase: "authorize", utterance: "x" })), /valid quoted-task permission/)
  await assert.rejects(Effect.runPromise(badProvider.planQuotedTask!({ phase: "resolve", utterance: "x",
    subject: { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "What is 2+2?", provenance: "authorized-archive" }, permission: "respond" })), /valid quoted-task resolution/)
  const invalidVariant = makeModelProvider(() => Effect.die("unused"), { generateQuotedTaskText: request => Effect.succeed(
    request.instructions.includes("Classify only the current addressed utterance") ? '{"kind":"respond"}' :
      '{"decision":{"kind":"general","question":"opinion","window":"2025-01-01","activity":null,"text":null}}') })
  await assert.rejects(Effect.runPromise(invalidVariant.planQuotedTask!({ phase: "resolve", utterance: "x",
    subject: { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "A premise", provenance: "authorized-archive" }, permission: "respond" })), /valid quoted-task resolution/)
})

test("a request for the bot's stance on a quoted idea is not a report about another person's agreement", async () => {
  const requests: ModelRequest<"planIntent">[] = []
  const provider = makeModelProvider(() => Effect.die("unused"), { generateQuotedTaskText: request => Effect.sync(() => {
    requests.push(request)
    return request.instructions.includes("Classify only the current addressed utterance") ? '{"kind":"respond"}' :
      '{"decision":{"kind":"general","question":"Do you agree with her?","window":null,"activity":null,"text":null}}'
  }) })
  const permission = await Effect.runPromise(provider.planQuotedTask!({ phase:"authorize", utterance:"Do you agree with her?" }))
  const resolution = await Effect.runPromise(provider.planQuotedTask!({ phase:"resolve", utterance:"Do you agree with her?",
    subject:{ speaker:"Participant", time:"2025-01-01T00:00:00.000Z", text:"A quoted idea.", provenance:"authorized-archive" }, permission:"respond" }))
  assert.deepEqual(permission, { kind:"respond" })
  assert.deepEqual(resolution, { kind:"general", question:"Do you agree with her?" })
  assert.match(requests[1]!.instructions, /Return the user's task as question, not a proposed answer/)
})

test("existing intent transports retain ordinary addressed replies without implicit quote-phase calls", async t => {
  const replies: string[] = [], inputs: unknown[] = []
  const provider = makeModelProvider(() => Effect.die("unexpected grounded call"), {
    generateIntentText: req => Effect.sync(() => { inputs.push(JSON.parse(req.input)); return '{"kind":"chat","window":null,"text":null,"activity":null,"needle":null}' }),
    generateGeneralText: () => Effect.succeed('{"status":"answered","answer":"Legacy hello."}')
  })
  const message: ChatMessage = { id: "request", chatId: "room", threadId: "room", replyToId: "old-human", timestamp: 200,
    text: "Gokai hello", speaker: "Peer", fromSelf: false, historical: false, isDirect: false, mentionsSelf: false }
  await Effect.runPromise(runBot({ run: emit => Effect.sync(() => emit(message)), history: () => Effect.die("unexpected history"),
    quotedOriginal: () => Effect.die("unexpected quote lookup"), reply: (_request, text) => Effect.sync(() => { replies.push(text) })
  }, provider, { botName: "Gokai" }), { signal: t.signal })
  assert.deepEqual(replies, ["Legacy hello."])
  assert.deepEqual(inputs, [{ utterance: "hello", addressedForm: message.text, clock: intentClockContext(message.timestamp) }])
  assert.equal(provider.planQuotedTask, undefined)
})

test("standalone draft revisions use the existing bounded planner and independent check, not the fresh standalone input", async () => {
  const turns = [{ author: "User", utterance: "Make a kite.", reply: "A blue paper kite with a short tail." }]
  const dialogue = { standalone: true as const, currentRequester: "User", latestUtterance: "Give it a longer tail.", turns }
  const ops: string[] = []
  const provider = makeModelProvider(() => Effect.die("not a transcript search"), {
    generateGeneralText: req => Effect.sync(() => {
      assert.deepEqual(JSON.parse(req.input), { question: "Hello!" })
      assert.match(req.instructions, /Informal spelling/); ops.push(req.operation)
      return JSON.stringify({ status: "answered", answer: "Hi!" })
    }),
    generateFollowUpText: req => Effect.sync(() => {
      ops.push(req.operation); assert.deepEqual(JSON.parse(req.input).dialogue, dialogue)
      if (req.operation === "verifyFollowUp") {
        assert.match(req.instructions, /actual usable revision/); return '{"supported":true}'
      }
      assert.match(req.instructions, /Do not recast an informal request .* as a request to search transcripts/)
      assert.match(req.instructions, /revised result itself/); assert.match(req.instructions, /group facts/)
      return JSON.stringify({ decision: { kind: "context", answer: "Give the blue kite a long ribbon tail.", focus: null, top: null, topics: null, question: null } })
    })
  })
  await Effect.runPromise(provider.answerGeneral!("Hello!"))
  const plan = await Effect.runPromise(provider.planFollowUp!({ latestUtterance: dialogue.latestUtterance, dialogue, priorVerifiedSourcesAvailable: false }))
  assert.equal(plan.kind, "context"); if (plan.kind !== "context") return
  assert.ok(await Effect.runPromise(provider.verifyFollowUp!({ kind: "context", question: dialogue.latestUtterance, answer: plan.answer, dialogue })))
  assert.deepEqual(ops, ["answerGeneral", "planFollowUp", "verifyFollowUp"])
})
