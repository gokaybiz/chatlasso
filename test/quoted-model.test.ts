import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { makeModelProvider } from "../src/core/model.js"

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
