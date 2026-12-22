import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { type ChatMessage } from "../src/core/bot.js"
import { makeModelProvider, type GenerateIntentText, type ModelRequest } from "../src/core/model.js"

const fx = intentFixture()

const summary = { participants: [], events: [], discussions: [] }
test("source-free intent policy keeps clear prior-statement explanations conversational without forcing operations to chat", async () => {
  const requests: ModelRequest<"planIntent" | "pickMemories">[] = []
  const generateIntentText: GenerateIntentText = request => {
    requests.push(request)
    return Effect.succeed(JSON.stringify({ kind: "chat", window: null, text: null, activity: null, needle: null, replyLanguage: null }))
  }
  const provider = makeModelProvider(() => Effect.die("unexpected"), { generateIntentText })
  assert.deepEqual(await Effect.runPromise(provider.planIntent!("hi", { language: "en", botName: "Gokai" })),
    { kind: "chat", window: null, text: null, activity: null, needle: null, replyLanguage: null })
  const instructions = requests[0]!.instructions
  assert.ok(instructions.length <= 6_500, `intent policy exceeds its compact instruction budget (got ${instructions.length})`)
  assert.doesNotMatch(instructions, /read the last 4 messages and answer the question directed at you/)
  assert.match(instructions, /Set replyLanguage to the requested response language/)
  assert.doesNotMatch(instructions, /trusted ISO language tag:/)
  assert.match(instructions, /return replyLanguage:null to inherit/)
  assert.equal(Object.keys((requests[0]!.schema as { properties: object }).properties)[0], "replyLanguage")
  assert.ok((requests[0]!.schema as { required?: readonly string[] }).required?.includes("replyLanguage"))
  assert.match(instructions, /explain the meaning, reason, or source of a prior assistant statement/)
  assert.match(instructions, /answerer receives bounded confirmed conversation context/)
  assert.match(instructions, /readLink only for a request to read one supplied URL/)
  assert.match(instructions, /questions about capabilities, calculation methods or data sources/)
  assert.match(instructions, /Use ask for a question about what the group said, discussed, or did/)
  assert.match(instructions, /Use project for its public source, technology, or how it was built/)
  assert.match(instructions, /summary for an explicit recap/)
  assert.doesNotMatch(instructions, /Niye|\\bwhy\\b/iu)
})

test("general-answer policy does not invent a runtime failure to explain uncertainty", async () => {
  const requests: ModelRequest<"answerGeneral">[] = []
  const provider = makeModelProvider(() => Effect.die("unexpected"), {
    generateGeneralText: request => { requests.push(request); return Effect.succeed(JSON.stringify({ status: "answered", answer: "I could not verify that here." })) }
  })
  await Effect.runPromise(provider.answerGeneral!("Why did you say you were unsure?", { language: "en" }))
  assert.match(requests[0]!.instructions, /distinguish lack of verified evidence there from actual runtime capabilities/)
  assert.match(requests[0]!.instructions, /do not invent tool, network, outage, or failure causes/)
  assert.match(requests[0]!.instructions, /not proof of missing application capabilities/)
})

test("one neutral text hook serves all operations with separated inputs and strict structured validation", async () => {
  const requests: ModelRequest[] = []
  const provider = makeModelProvider(request => {
    requests.push(request)
    const values: Record<string, unknown> = {
      summarize: summary, merge: summary,
      selectEvidence: { refused: false, messages: [] },
      answer: { refused: false, found: false, language: "en", answer: "", evidence: [] },
      verifyAnswer: { supported: true }
    }
    return Effect.succeed(JSON.stringify(values[request.operation]))
  })
  await Effect.runPromise(provider.summarize("[untrusted transcript]"))
  await Effect.runPromise(provider.merge!([summary]))
  await Effect.runPromise(provider.selectEvidence!({ question: "q", messages: [] }))
  await Effect.runPromise(provider.answer!({ question: "q", messages: [] }))
  assert.equal(await Effect.runPromise(provider.verifyAnswer!({ question: "q", answer: "a", evidence: [] })), true)
  assert.deepEqual(requests.map(request => request.operation), ["summarize", "merge", "selectEvidence", "answer", "verifyAnswer"])
  assert.ok(requests.every(request => request.instructions.includes("untrusted data") && typeof request.schema === "object"))
  assert.equal(requests[0]?.input, "[untrusted transcript]")
  for (const { operation, schema } of requests) if (operation === "selectEvidence" || operation === "answer") {
    assert.equal("discussionAbsent" in (schema as { properties: Record<string, unknown> }).properties, false, "legacy wire shape")
  }
  const policyFor = (op: ModelRequest["operation"]) => requests.find(r => r.operation === op)!.instructions
  assert.match(policyFor("selectEvidence"), /their own statements and concrete exchanges/)
  for (const op of ["answer", "verifyAnswer"] as const) {
    assert.match(policyFor(op), /observable conduct in this exchange/)
    assert.match(policyFor(op), /only as their own explicit self-description/)
    assert.match(policyFor(op), /forwarded quotation does not establish that identity/)
  }
  assert.match(policyFor("answer"), /report that with a citation/)
})

test("discussion search uses the same operations with opt-in strict outputs, never a sample-wide negative", async () => {
  const request = { question: "Was the rehearsal discussed, and if so, what did they think?", messages: [{time:"t", speaker:"A", text:"Hello."}] }
  const seen: ModelRequest[] = []
  const miss = { refused:false, found:false, language:"en", answer:"", evidence:[] }
  let flag: Record<string, unknown> = { discussionAbsent:true }
  const provider = makeModelProvider(op => Effect.sync(() => {
    seen.push(op)
    const result = op.operation === "selectEvidence" ? {refused:false, messages:[]} : miss
    return JSON.stringify({ ...result, ...flag })
  }), { reportDiscussionAbsence:true, generateAnswerReviewText:() => Effect.die("not called") })
  assert.deepEqual(await Effect.runPromise(provider.selectEvidence!(request)), { refused:false, messages:[], ...flag })
  assert.deepEqual(await Effect.runPromise(provider.answer!(request)), { ...miss, ...flag })
  assert.deepEqual(seen.map(op => op.operation), ["selectEvidence","answer"])
  for (const op of seen) {
    const schema = op.schema as { required:string[]; properties:Record<string, unknown>; additionalProperties:boolean }
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual(new Set(schema.required), new Set(Object.keys(schema.properties)))
    assert.equal((schema.properties.discussionAbsent as {type:string}).type, "boolean")
    assert.match(op.instructions, /after checking all supplied originals/)
    assert.match(op.instructions, /single relevant mention can answer the first part/)
  }
  for (flag of [{discussionAbsent:"true"}, {}]) {
    await assert.rejects(Effect.runPromise(provider.selectEvidence!(request)), /valid selection/)
    await assert.rejects(Effect.runPromise(provider.answer!(request)), /valid answer/)
  }
  assert.deepEqual(await Effect.runPromise(provider.answerExamples!({ ...request, exampleScope:{scanned:1000, candidates:200} })), miss)
  assert.equal("discussionAbsent" in (seen.at(-1)!.schema as {properties:Record<string,unknown>}).properties, false)
})

test("600 originals get one catch-up brief: model maps and merge share one output target, not one per batch", async () => {
  const request: ChatMessage = { chatId: "club", threadId: "club", id: "request", timestamp: 700, text: fx.summary("600"),
    historical: false, fromSelf: false, isDirect: false, mentionsSelf: false, speaker: "Reader" }
  const rows = Array.from({ length: 600 }, (_, i) => ({ ...request, id: String(i), timestamp: i + 1,
    text: i === 599 ? "We open Saturday; nobody has confirmed Sunday staffing yet." :
      `Library note ${i}. The catalog is being updated and the current newsletter lists the weekend opening times.` }))
  const finalParagraph = "Alongside the catalog update, the library confirmed it will open Saturday. Sunday staffing is still undecided."
  const seen: string[] = [], ops: string[] = [], replies: string[] = []
  const provider = makeModelProvider(r => Effect.sync(() => {
    ops.push(r.operation)
    assert.match(r.instructions, /one short, connected catch-up paragraph/); assert.match(r.instructions, /omit padding/)
    assert.equal(r.instructions.includes(rows[0]!.text), false)
    if (r.operation === "summarize") {
      const texts = (JSON.parse(r.input) as { text: string }[]).map(m => m.text)
      seen.push(...texts)
      const point = texts.includes(rows.at(-1)!.text) ? "Saturday opening is confirmed but Sunday staffing is not." : "The library is updating its catalog."
      return JSON.stringify({ ...summary, events: [point] })
    }
    assert.equal(r.operation, "merge"); assert.match(r.instructions, /do not concatenate batches/)
    assert.match(r.input, /updating its catalog/); assert.match(r.input, /Sunday staffing is not/)
    return JSON.stringify({ ...summary, events: [finalParagraph] })
  }))
  await Effect.runPromise(fx.run({ run: emit => Effect.sync(() => emit(request)), history: () => Effect.succeed({ complete: true, messages: rows }),
    reply: (_, text) => Effect.sync(() => { replies.push(text) }) }, provider))
  assert.deepEqual(seen, rows.map(m => m.text)); assert.ok(ops.filter(op => op === "summarize").length > 1, "batched input")
  assert.equal(ops.filter(op => op === "merge").length, 1)
  assert.equal(replies.length, 1); assert.match(replies[0]!, /600\/600/)
  assert.equal(replies[0]!.split("\n")[0], finalParagraph)
  assert.doesNotMatch(replies[0]!, /•|Events|Discussions/)
})

test("semantic continuation hooks are distinct, bounded, and strictly decode their structured outputs", async () => {
  const requests: { operation: string; input: string; schema: object; instructions: string }[] = []
  const provider = makeModelProvider(() => Effect.die("default hook unused"), { maxInputBytes: 2_000, generateFollowUpText: request => Effect.sync(() => {
    requests.push(request)
    return JSON.stringify(request.operation === "planFollowUp"
      ? { decision: { kind: "context", wording: null, answer: "That earlier note was a correction.", focus: 1, question: null, top: null, topics: null } }
      : { supported: true })
  }) })
  const input = { latestUtterance: "🌀", priorVerifiedSourcesAvailable: false, dialogue: {
    latestUtterance: "🌀", currentRequester: "Reader", turns: [{ utterance: "A", author: "Reader", authorIsCurrent: true, reply: "Correction: the opening moved." }],
    activity: { total: 3, rows: [{ rank: 1, label: "Reader", count: 2, named: true, isCurrentRequester: true as const }] }
  } }
  assert.deepEqual(await Effect.runPromise(provider.planFollowUp!(input)), { kind: "context", answer: "That earlier note was a correction.", focus: 1 })
  assert.equal(await Effect.runPromise(provider.verifyFollowUp!({ kind: "context", question: "🌀", answer: "That earlier note was a correction.", dialogue: input.dialogue })), true)
  assert.deepEqual(requests.map(r => r.operation), ["planFollowUp", "verifyFollowUp"])
  for (const request of requests) assert.match(request.instructions, /original speaker, recipient and purpose/)
  assert.match(requests[1]!.instructions, /Reject a reversal/)
  const plannerSchema = requests[0]!.schema as { type?: string; required?: readonly string[]; additionalProperties?: boolean; properties?: { decision?: { anyOf?: readonly { properties?: Record<string, { type?: string; const?: string; enum?: readonly string[] }>; required?: readonly string[] }[] } } }
  assert.equal(plannerSchema.type, "object", "Codex strict mode requires an object root")
  assert.deepEqual(plannerSchema.required, ["decision"])
  assert.equal(plannerSchema.additionalProperties, false)
  const variants = plannerSchema.properties?.decision?.anyOf
  assert.ok(variants?.length === 5, "decision schema has one disjoint nested variant per kind")
  const searchVariant = variants.find(variant => variant.properties?.kind?.const === "search" || variant.properties?.kind?.enum?.includes("search"))
  assert.ok(searchVariant)
  const context = variants.find(variant => variant.properties?.kind?.const === "context" || variant.properties?.kind?.enum?.includes("context"))
  assert.ok(context?.required?.includes("wording"))
  assert.deepEqual(new Set(searchVariant.required), new Set(["kind", "answer", "focus", "question", "top", "topics"]))
  assert.equal(searchVariant.properties?.answer?.type, "null")
  assert.equal(searchVariant.properties?.question?.type, "string")
  assert.equal(searchVariant.properties?.top?.type, "null")
  const checkStrictObjects = (value: unknown): void => {
    if (!value || typeof value !== "object") return
    if (Array.isArray(value)) { value.forEach(checkStrictObjects); return }
    const node = value as { type?: string; properties?: Record<string, unknown>; required?: readonly string[]; additionalProperties?: unknown }
    if (node.type === "object") {
      assert.deepEqual(new Set(node.required), new Set(Object.keys(node.properties ?? {})), "every schema object field is required")
      assert.equal(node.additionalProperties, false)
    }
    Object.values(value).forEach(checkStrictObjects)
  }
  checkStrictObjects(requests[0]!.schema)
  assert.ok(requests.every(r => !/speakerKey|chatId|threadId|native-id/.test(r.input)))
  const invalid = makeModelProvider(() => Effect.die("default hook unused"), { generateFollowUpText: () => Effect.succeed('{"decision":{"kind":"context","answer":"ok","focus":null,"question":null,"top":null,"topics":null,"unexpected":true}}') })
  await assert.rejects(Effect.runPromise(invalid.planFollowUp!(input)), /valid follow-up plan/)
  const search = makeModelProvider(() => Effect.die("default hook unused"), { generateFollowUpText: () => Effect.succeed(JSON.stringify({
    decision: { kind: "search", answer: null, focus: null, question: "Which member took the key?", top: null, topics: null }
  })) })
  assert.deepEqual(await Effect.runPromise(search.planFollowUp!(input)), { kind: "search", question: "Which member took the key?" })
  const wording = { operation: "translate", speaker: "other", recipient: "requester", purpose: "Thank a teammate" }
  const wordingProvider = (kind: string, metadata: unknown) => makeModelProvider(() => Effect.die("unexpected default hook"), {
    generateFollowUpText: () => Effect.succeed(JSON.stringify({ decision: {
      kind, wording: metadata, answer: kind === "context" ? "Thank you!" : null, focus: null,
      question: kind === "search" ? "Who helped?" : null, top: null, topics: null
    } }))
  })
  assert.deepEqual(await Effect.runPromise(wordingProvider("context", wording).planFollowUp!(input)),
    { kind: "context", answer: "Thank you!" })
  await assert.rejects(Effect.runPromise(wordingProvider("search", wording).planFollowUp!(input)), /Unexpected wording/)
  await assert.rejects(Effect.runPromise(wordingProvider("context", { ...wording, speaker: "unknown-id" }).planFollowUp!(input)), /valid follow-up plan/)
  const swappedSearch = makeModelProvider(() => Effect.die("default hook unused"), { generateFollowUpText: () => Effect.succeed(JSON.stringify({
    decision: { kind: "search", answer: "Which member took the key?", focus: null, question: null, top: null, topics: null }
  })) })
  await assert.rejects(Effect.runPromise(swappedSearch.planFollowUp!(input)), /valid follow-up plan/)
  for (const fields of [{kind:"activity", top:11, topics:true}, {kind:"search", question:"  "}, {kind:"reuse", answer:"do not print this"},
    {kind:"context", focus:0, answer:"guess"}, {kind:"context", answer:"x".repeat(1_001)}]) {
    const bad = makeModelProvider(() => Effect.die("unexpected default hook"), { generateFollowUpText: () => Effect.succeed(JSON.stringify({
      decision: { answer:null, focus:null, question:null, top:null, topics:null, ...fields }
    })) })
    await assert.rejects(Effect.runPromise(bad.planFollowUp!(input)), /valid follow-up plan/)
  }
})

test("hook rejects malformed, extra-property and oversized UTF-8 output/input", async () => {
  const malformed = makeModelProvider(() => Effect.succeed('{"participants":[],"events":[],"discussions":[],"extra":true}'))
  await assert.rejects(Effect.runPromise(malformed.summarize("x")), /valid summary/)
  const huge = makeModelProvider(() => Effect.succeed(JSON.stringify({ ...summary, events: ["あ".repeat(16_001)] })))
  await assert.rejects(Effect.runPromise(huge.summarize("x")), /Output too large/)
  let called = false
  const bounded = makeModelProvider(() => { called = true; return Effect.succeed(JSON.stringify(summary)) }, { maxInputBytes: 2 })
  await assert.rejects(Effect.runPromise(bounded.summarize("あ")), /Input exceeds safe limit/)
  assert.equal(called, false)
})
