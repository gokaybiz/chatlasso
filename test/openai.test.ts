import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { makeOpenAIProvider } from "../src/adapters/llms/openai.js"

const answer = (text = '{"participants":[],"events":["offline"],"discussions":[]}') => new Response(JSON.stringify({
  status: "completed", output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text }] }]
}), { status: 200, headers: { "content-type": "application/json" } })

test("OpenAI provider uses fixed Responses endpoint, strict schema, no tools/storage, and shared model behavior", async () => {
  let captured: { url: string; init: RequestInit } | undefined
  const provider = makeOpenAIProvider({ apiKey: "synthetic-test-key", model: "fixture-model", fetch: async (url, init) => {
    captured = { url: String(url), init: init! }; return answer()
  } })
  const result = await Effect.runPromise(provider.summarize("fixture transcript"))
  assert.deepEqual(result.events, ["offline"])
  assert.equal(captured?.url, "https://api.openai.com/v1/responses")
  const init = captured!.init
  assert.equal(init.method, "POST")
  assert.equal(init.redirect, "error")
  assert.equal((init.headers as Record<string, string>).authorization, "Bearer synthetic-test-key")
  const body = JSON.parse(String(init.body))
  assert.equal(body.model, "fixture-model")
  assert.equal(body.input, "fixture transcript")
  assert.equal(body.store, false)
  assert.deepEqual(body.tools, [])
  assert.equal(body.tool_choice, "none")
  assert.equal(body.text.format.strict, true)
  assert.equal(body.text.format.schema.additionalProperties, false)
  assert.deepEqual(body.text.format.schema.required, ["participants", "events", "discussions"])
})

test("stock OpenAI quote phases and typed answer decode successfully through the Responses boundary", async () => {
  type QuoteWire = { input: string; tools: readonly unknown[]; tool_choice: string; store: boolean;
    text: { format: { strict: boolean; schema: { type: string; required: readonly string[] } } } }
  const requests: QuoteWire[] = []
  const outputs = [{ kind: "respond" }, { decision: { kind: "general", question: "Answer the quoted question.", window: null, activity: null, text: null } }, { status: "answered", answer: "4" }]
  const provider = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", fetch: async (url, init) => {
    assert.equal(String(url), "https://api.openai.com/v1/responses")
    const request = JSON.parse(String(init?.body)) as QuoteWire
    requests.push(request)
    return answer(JSON.stringify(outputs[requests.length - 1]))
  } })
  const subject = { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "What is 2+2?", provenance: "authorized-archive" as const }
  assert.deepEqual(await Effect.runPromise(provider.planQuotedTask!({ phase: "authorize", utterance: "answer her question" })), { kind: "respond" })
  assert.deepEqual(await Effect.runPromise(provider.planQuotedTask!({ phase: "resolve", utterance: "answer her question", subject, permission: "respond" })),
    { kind: "general", question: "Answer the quoted question." })
  assert.deepEqual(await Effect.runPromise(provider.answerGeneral!("Answer the quoted question.", undefined, subject)), { status: "answered", answer: "4" })
  assert.deepEqual(JSON.parse(String(requests[0]!.input)), { phase: "authorize", utterance: "answer her question" })
  assert.deepEqual(JSON.parse(String(requests[1]!.input)), { phase: "resolve", utterance: "answer her question", subject, permission: "respond" })
  assert.deepEqual(JSON.parse(String(requests[2]!.input)), { question: "Answer the quoted question.", subject })
  for (const request of requests) {
    assert.deepEqual(request.tools, []); assert.equal(request.tool_choice, "none"); assert.equal(request.store, false)
    assert.equal(request.text.format.strict, true); assert.equal(request.text.format.schema.type, "object")
    assertStrictSchema(request.text.format.schema)
  }
  assert.deepEqual(requests[1]!.text.format.schema.required, ["decision"])
})

test("OpenAI omits reasoning by default and sends every supported explicit effort exactly", async () => {
  const values: Array<string | undefined> = [undefined, "none", "minimal", "low", "medium", "high", "xhigh", "max"]
  for (const effort of values) {
    let body: Record<string, unknown> | undefined
    const provider = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture-model", effort, fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body))
      return answer()
    } })
    await Effect.runPromise(provider.summarize("fixture"))
    if (effort === undefined) assert.equal("reasoning" in body!, false)
    else assert.deepEqual(body!.reasoning, { effort })
  }
})

test("OpenAI rejects malformed or unsupported effort locally and does not retry model-specific rejection", async () => {
  let calls = 0
  for (const effort of ["", " ", "HIGH", "turbo", "high\"\n"] ) {
    const provider = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", effort, fetch: async () => { calls++; return answer() } })
    await assert.rejects(Effect.runPromise(provider.summarize("fixture")), /CHAT_MODEL_EFFORT/)
  }
  assert.equal(calls, 0)
  const rejected: number[] = []
  const provider = makeOpenAIProvider({ apiKey: "synthetic", model: "unsupported-model", effort: "high", fetch: async (_url, init) => {
    rejected.push(JSON.parse(String(init?.body)).reasoning.effort)
    return new Response("secret api details", { status: 400 })
  } })
  await assert.rejects(Effect.runPromise(provider.summarize("fixture")), error => {
    assert.match(String(error), /HTTP 400/)
    assert.doesNotMatch(String(error), /secret api details/)
    return true
  })
  assert.deepEqual(rejected, ["high"])
})

test("OpenAI rejects missing credentials without fetching and safely rejects refusal, incomplete, tools and oversized envelopes", async () => {
  let calls = 0
  const make = (fetch: typeof globalThis.fetch) => makeOpenAIProvider({ apiKey: "", model: "fixture", fetch })
  const noKey = make(async () => { calls++; return answer() })
  await assert.rejects(Effect.runPromise(noKey.summarize("x")), /API key is required/)
  const missingModel = makeOpenAIProvider({ apiKey: "synthetic", model: undefined as unknown as string, fetch: async () => { calls++; return answer() } })
  await assert.rejects(Effect.runPromise(missingModel.summarize("x")), /model is required/)
  assert.equal(calls, 0)

  const run = async (payload: unknown) => {
    const provider = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", fetch: async () => {
      calls++; return new Response(JSON.stringify(payload), { status: 200 })
    } })
    await assert.rejects(Effect.runPromise(provider.summarize("x")), error => {
      assert.doesNotMatch(String(error), /private-response-marker|secret|synthetic/)
      return true
    })
  }
  await run({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "private" }] }] })
  for (const responseStatus of [undefined, "in_progress", "incomplete", "failed", "canceled"]) {
    await run({ ...(responseStatus === undefined ? {} : { status: responseStatus }), output: [] })
  }
  for (const messageStatus of [undefined, "in_progress", "incomplete", "failed", "canceled"]) {
    await run({ status: "completed", output: [{ type: "message", ...(messageStatus === undefined ? {} : { status: messageStatus }), role: "assistant", content: [{ type: "output_text", text: "private-response-marker" }] }] })
  }
  await run({ status: "completed", output: [{ type: "function_call", name: "secret" }, { type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "{}" }] }] })
  let oversizedCanceled = false
  const oversized = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", maxEnvelopeBytes: 16, fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(128))) }, cancel() { oversizedCanceled = true }
  })) })
  await assert.rejects(Effect.runPromise(oversized.summarize("x")))
  assert.equal(oversizedCanceled, true)
  for (const body of ["", "not-json", JSON.stringify({ status: "completed", output: [] }), JSON.stringify({ status: "completed", output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "image" }] }] })]) {
    const invalid = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", fetch: async () => new Response(body) })
    await assert.rejects(Effect.runPromise(invalid.summarize("x")), error => {
      assert.doesNotMatch(String(error), /not-json|private-response-marker|synthetic-key/)
      return true
    })
  }
  const oversizedText = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", maxEnvelopeBytes: 60_000, fetch: async () => answer("x".repeat(49_000)) })
  await assert.rejects(Effect.runPromise(oversizedText.summarize("x")))
  const secret = "private-response-marker-synthetic"
  const failed = makeOpenAIProvider({ apiKey: secret, model: "fixture", fetch: async () => new Response(secret, { status: 500 }) })
  await assert.rejects(Effect.runPromise(failed.summarize("x")), error => {
    assert.doesNotMatch(String(error), /private-response-marker-synthetic/)
    assert.doesNotMatch(String(error), /synthetic/)
    return true
  })
  let timedOutBodyCanceled = false
  const stalled = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", timeoutMs: 20, fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ status: "completed", output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "{}" }] }] }))) },
    cancel() { timedOutBodyCanceled = true }
  })) })
  await assert.rejects(Effect.runPromise(stalled.summarize("x")))
  assert.equal(timedOutBodyCanceled, true)
  for (const status of [401, 429, 500]) {
    let errorBodyCanceled = false
    const failed = makeOpenAIProvider({ apiKey: "synthetic-key", model: "fixture", fetch: async () => new Response(new ReadableStream({ cancel() { errorBodyCanceled = true } }), { status }) })
    await assert.rejects(Effect.runPromise(failed.summarize("x")), error => {
      assert.match(String(error), new RegExp(`HTTP ${status}`))
      assert.doesNotMatch(String(error), /synthetic-key|private-response-marker/)
      return true
    })
    assert.equal(errorBodyCanceled, true)
  }
  const interruptedRead = new AbortController()
  let interruptedBodyCanceled = false
  const reading = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", fetch: async () => new Response(new ReadableStream({
    pull: () => new Promise(() => {}), cancel() { interruptedBodyCanceled = true }
  })) })
  const readRunning = Effect.runPromise(reading.summarize("x"), { signal: interruptedRead.signal })
  setTimeout(() => interruptedRead.abort(), 5)
  await assert.rejects(readRunning)
  assert.equal(interruptedBodyCanceled, true)
  const interrupted = new AbortController()
  let observedAbort = false
  const pending = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", fetch: async (_url, init) =>
    new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => { observedAbort = true; reject(new Error("synthetic abort detail")) }, { once: true }))
  })
  const running = Effect.runPromise(pending.summarize("x"), { signal: interrupted.signal })
  setTimeout(() => interrupted.abort(), 5)
  await assert.rejects(running)
  assert.equal(observedAbort, true)
  assert.ok(calls >= 3)
})

test("OpenAI rejects invalid Node timer delays before fetch and accepts the maximum delay", async () => {
  let calls = 0
  for (const timeoutMs of [null, 0, -1, 2_147_483_648, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    const provider = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", timeoutMs: timeoutMs as never, fetch: async () => { calls++; return answer() } })
    await assert.rejects(Effect.runPromise(provider.summarize("fixture")), /timeoutMs must be an integer/)
  }
  assert.equal(calls, 0)
  const maximum = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", timeoutMs: 2_147_483_647, fetch: async () => { calls++; return answer() } })
  await Effect.runPromise(maximum.summarize("fixture"))
  assert.equal(calls, 1)
})

test("concurrent OpenAI provider instances keep credentials isolated", async () => {
  const seen: Array<{ authorization: string; effort: string }> = []
  const make = (apiKey: string, effort: string) => makeOpenAIProvider({ apiKey, model: "fixture", effort, fetch: async (_url, init) => {
    await new Promise(resolve => setTimeout(resolve, 2))
    const body = JSON.parse(String(init?.body))
    seen.push({ authorization: (init?.headers as Record<string, string>).authorization!, effort: body.reasoning.effort })
    return answer()
  } })
  await Promise.all([Effect.runPromise(make("synthetic-key-one", "low").summarize("one")), Effect.runPromise(make("synthetic-key-two", "high").summarize("two"))])
  assert.deepEqual(seen.sort((a, b) => a.authorization.localeCompare(b.authorization)), [
    { authorization: "Bearer synthetic-key-one", effort: "low" },
    { authorization: "Bearer synthetic-key-two", effort: "high" }
  ])
})

test("all full-provider operation hooks emit strict Responses schemas offline", async () => {
  const requests: Record<string, unknown>[] = []
  const provider = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return answer("{}")
  } })
  const frame = { question: "x", scope: { window: { kind: "count" as const, count: 1 }, end: "", available: 0, complete: true } }
  const dialogue = { standalone: true as const, turns: [], latestUtterance: "x", currentRequester: "requester" }
  const weatherPacket = { utterance:"weather?", goal:"weather in Stockholm", request:{mode:"current" as const,units:"metric" as const,metrics:["temperature" as const],hours:null,days:null,date:null},
    data:{place:{name:"Stockholm",country:"Sweden",timezone:"Europe/Stockholm"},mode:"current" as const,units:"metric" as const,
      values:[{time:"2025-01-01T00:00:00.000Z",localTime:"1 Jan 2025, 01:00 GMT+1",readings:[{metric:"temperature" as const,value:0,unit:"°C",localTime:null}]}],source:"Open-Meteo",sourceUrl:"https://open-meteo.com/",
      fetchedAt:"2025-01-01T00:00:00.000Z",validFrom:"2025-01-01T00:00:00.000Z",validTo:"2025-01-01T00:00:00.000Z",timezone:"Europe/Stockholm",conditionDescriptions:[]}}
  const effects: Array<readonly [string, () => Promise<unknown>]> = [
    ["summarize", () => Effect.runPromise(provider.summarize("x"))], ["merge", () => Effect.runPromise(provider.merge!([], undefined))],
    ["selectEvidence", () => Effect.runPromise(provider.selectEvidence!({ question: "x", messages: [] }))], ["answer", () => Effect.runPromise(provider.answer!({ question: "x", messages: [] }))],
    ["verifyAnswer", () => Effect.runPromise(provider.verifyAnswer!({ question: "x", answer: "x", evidence: [] }))], ["answerGeneral", () => Effect.runPromise(provider.answerGeneral!("x"))], ["describeTopics", () => Effect.runPromise(provider.describeTopics!({ examples: [] }))],
    ["planFollowUp", () => Effect.runPromise(provider.planFollowUp!({ latestUtterance: "x", dialogue, priorVerifiedSourcesAvailable: false }))], ["verifyFollowUp", () => Effect.runPromise(provider.verifyFollowUp!({ kind: "context", question: "x", dialogue, answer: "x" }))],
    ["answerExamples", () => Effect.runPromise(provider.answerExamples!({ question: "x", messages: [], exampleScope: { scanned: 1, candidates: 1 } }))],
    ["reviewAnswer", () => Effect.runPromise(provider.reviewAnswer!({ question: "x", answer: "x", evidence: [] }))],
    ["planIntent", () => Effect.runPromise(provider.planIntent!("x"))], ["scopeIntent", () => Effect.runPromise(provider.planIntent!("x", undefined, "scope"))], ["pickMemories", () => Effect.runPromise(provider.pickMemories!({ utterance: "x", notes: [] }))],
    ["quotedAuthorize", () => Effect.runPromise(provider.planQuotedTask!({ phase: "authorize", utterance: "answer her question" }))],
    ["quotedResolve", () => Effect.runPromise(provider.planQuotedTask!({ phase: "resolve", utterance: "answer her question",
      subject: { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "What is 2+2?", provenance: "authorized-archive" }, permission: "respond" }))],
    ["planWeather", () => Effect.runPromise(provider.planWeather!({utterance:"weather?",referenceTime:"2025-01-01T00:00:00.000Z",prior:null}))],
    ["answerWeather", () => Effect.runPromise(provider.answerWeather!(weatherPacket))],
    ["verifyWeatherAnswer", () => Effect.runPromise(provider.verifyWeatherAnswer!({packet:weatherPacket,answer:"Mild."}))],
    ["planCalculation", () => Effect.runPromise(provider.planCalculation!({utterance:"calculate 2 plus 2", observations:[], round:0}))],
    ["answerCalculation", () => Effect.runPromise(provider.answerCalculation!({utterance:"calculate 2 plus 2",observations:[{request:{expression:"2 + 2",currencies:[],final:true},result:{value:"4"}}]}))],
    ["verifyCalculation", () => Effect.runPromise(provider.verifyCalculation!({packet:{utterance:"calculate 2 plus 2",observations:[{request:{expression:"2 + 2",currencies:[],final:true},result:{value:"4"}}]},answer:"The answer is 4."}))],
    ["typedQuotedAnswer", () => Effect.runPromise(provider.answerGeneral!("What is the answer?", undefined,
      { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "What is 2+2?", provenance: "authorized-archive" }))],
    ["windowPlan", () => Effect.runPromise(provider.windowReasoner!.plan(frame))], ["groupReportPlan", () => Effect.runPromise(provider.windowReasoner!.plan({ ...frame, groupReport: { topics: true, top: 1 } }))],
    ["windowWrite", () => Effect.runPromise(provider.windowReasoner!.write({ frame, stage: "answer", messages: [] }))], ["windowObserve", () => Effect.runPromise(provider.windowReasoner!.write({ frame, stage: "observe", messages: [] }))],
    ["windowCombine", () => Effect.runPromise(provider.windowReasoner!.write({ frame, stage: "combine", notes: [] }))], ["windowCheck", () => Effect.runPromise(provider.windowReasoner!.check({ frame, stage: "answer", messages: [] }, "x"))]
  ]
  const reached: string[] = []
  for (const [name, effect] of effects) {
    const before = requests.length
    try { await effect() } catch { /* Invalid fixture result is expected after request/schema capture. */ }
    if (requests.length > before) reached.push(name)
  }
  assert.equal(reached.length, effects.length, `captured ${requests.length} operations; reached ${reached.join(",")}`)
  for (const request of requests) {
    assert.equal(request.store, false)
    assert.deepEqual(request.tools, [])
    const format = (request.text as { format: { strict: boolean; schema: unknown } }).format
    assert.equal(format.strict, true)
    assertStrictSchema(format.schema)
  }
})

function assertStrictSchema(value: unknown): void {
  const allowed = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const", "description", "$defs", "$ref", "anyOf", "minimum", "maximum", "minItems", "maxItems", "minLength", "maxLength"])
  const refs = new Set<string>()
  const definitions = new Set<string>()
  const visit = (current: unknown, root = false): void => {
    assert.equal(typeof current, "object")
    assert.ok(current !== null)
    if (Array.isArray(current)) { for (const item of current) visit(item); return }
    const schema = current as Record<string, unknown>
    for (const key of Object.keys(schema)) assert.ok(allowed.has(key), `unsupported schema keyword ${key}`)
    if (root) assert.equal(schema.type, "object")
    if (schema.$ref !== undefined) {
      assert.equal(typeof schema.$ref, "string")
      assert.ok((schema.$ref as string).startsWith("#/$defs/"))
      refs.add((schema.$ref as string).slice("#/$defs/".length))
    }
    if (schema.type !== undefined) assert.ok(["object", "array", "string", "integer", "number", "boolean", "null"].includes(schema.type as string))
    for (const bound of ["minimum", "maximum"]) if (schema[bound] !== undefined) assert.ok(typeof schema[bound] === "number" && Number.isFinite(schema[bound]), `invalid ${bound}`)
    for (const bound of ["minItems", "maxItems", "minLength", "maxLength"]) {
      if (schema[bound] !== undefined) assert.ok(Number.isSafeInteger(schema[bound]) && (schema[bound] as number) >= 0, `invalid ${bound}`)
    }
    if (schema.type === "object") {
      assert.equal(schema.additionalProperties, false)
      assert.deepEqual([...(schema.required as string[])].sort(), Object.keys(schema.properties as object).sort())
      for (const child of Object.values(schema.properties as Record<string, unknown>)) visit(child)
    }
    if (schema.items !== undefined) visit(schema.items)
    if (schema.anyOf !== undefined) visit(schema.anyOf)
    if (schema.$defs !== undefined) {
      const defs = schema.$defs as Record<string, unknown>
      for (const [name, definition] of Object.entries(defs)) { definitions.add(name); visit(definition) }
    }
  }
  visit(value, true)
  for (const ref of refs) assert.ok(definitions.has(ref), `unresolved local schema reference ${ref}`)
}

test("shared OpenAI provider decodes successful intent, general answer, and note selection", async () => {
  const provider = makeOpenAIProvider({ apiKey: "synthetic", model: "fixture", fetch: async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    const properties = request.text.format.schema.properties as Record<string, unknown>
    const value = "kind" in properties
      ? { kind: "summary", window: null, text: null, activity: null, needle: null }
      : "status" in properties
        ? { status: "answered", answer: "offline answer" }
        : { slots: [1] }
    return answer(JSON.stringify(value))
  } })
  assert.equal((await Effect.runPromise(provider.planIntent!("summarize this chat"))).kind, "summary")
  assert.deepEqual(await Effect.runPromise(provider.answerGeneral!("hello")), { status: "answered", answer: "offline answer" })
  assert.deepEqual(await Effect.runPromise(provider.pickMemories!({ utterance: "note?", notes: [{ text: "offline note", savedByLabel: "Mira" }] })), [1])
})
