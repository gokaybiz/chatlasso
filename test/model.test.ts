import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { makeModelProvider, type ModelRequest } from "../src/model.js"

const summary = { participants: [], events: [], discussions: [] }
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
