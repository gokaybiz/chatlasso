import assert from "node:assert/strict"
import test from "node:test"
import { Effect } from "effect"
import { addressedAction } from "../src/core/interaction/addressed.js"
import { countText } from "../src/core/interaction/count-text.js"
import { resolveIntent } from "../src/core/interaction/intent.js"

test("Unicode text counters use graphemes and word-like segments", () => {
  assert.equal(countText("countCharacters", "👩‍💻!"), 2)
  assert.equal(countText("countWords", "bir  iki!", undefined, "tr"), 2)
  assert.equal(countText("countLetter", "Strawberry", "r", "en"), 3)
  assert.equal(countText("countLetter", "é e\u0301", "é", "en"), 2)
})

test("count plans require exact utterance-bound operands and reject cross-operation args", () => {
  const base = { window: null, needle: null }
  assert.deepEqual(resolveIntent({ ...base, kind: "countCharacters", text: "👩‍💻!" }, "count characters in 👩‍💻!", 50, 0),
    { kind: "countCharacters", text: "👩‍💻!" })
  assert.equal(resolveIntent({ ...base, kind: "countCharacters", text: "invented" }, "count characters", 50, 0), undefined)
  assert.equal(resolveIntent({ ...base, kind: "countLetter", text: "strawberry", needle: "rr" }, "count r in strawberry", 50, 0), undefined)
  assert.equal(resolveIntent({ ...base, kind: "countLetter", text: "strawberry", needle: "r" }, "Count strawberry", 50, 0), undefined)
  assert.deepEqual(resolveIntent({ ...base, kind: "countLetter", text: "banana", needle: "🍌" }, "count 🍌 in banana", 50, 0),
    { kind: "countLetter", text: "banana", needle: "🍌" })
  assert.deepEqual(resolveIntent({ ...base, kind: "countLetter", text: "👩‍💻", needle: "é" }, "count é in 👩‍💻", 50, 0),
    { kind: "countLetter", text: "👩‍💻", needle: "é" })
  assert.equal(resolveIntent({ ...base, kind: "countLetter", text: "", needle: "r" }, "count r", 50, 0), undefined)
  assert.equal(resolveIntent({ ...base, kind: "countLetter", text: "strawberry", needle: "" }, "count strawberry", 50, 0), undefined)
  assert.deepEqual(resolveIntent({ ...base, kind: "countLetter", text: "strawberry", needle: "r" }, "count r in strawberry", 50, 0),
    { kind: "countLetter", text: "strawberry", needle: "r" })
  assert.deepEqual(resolveIntent({ ...base, kind: "countLetter", text: "red", needle: "r" }, "r red", 50, 0), { kind: "countLetter", text: "red", needle: "r" })
  assert.equal(resolveIntent({ ...base, kind: "countLetter", text: "red", needle: "c" }, "count red", 50, 0), undefined)
  assert.equal(resolveIntent({ ...base, kind: "countLetter", text: "eyes", needle: "e" }, "e\u0301 eyes", 50, 0), undefined)
  assert.equal(resolveIntent({ ...base, kind: "summary", window: "2", text: null, needle: "x" }, "summarize 2", 50, 0), undefined)
  assert.equal(resolveIntent({ ...base, kind: "ask", window: null, text: null, needle: "" }, "ask", 50, 0), undefined)
  assert.equal(resolveIntent({ ...base, kind: "help", text: null, needle: "x" }, "help", 50, 0), undefined)
})

test("a countLetter needle must be independently present in the original body", async () => {
  const message = { id: "m", chatId: "g", threadId: "g", timestamp: 0, speaker: "Reader", text: "count strawberry",
    fromSelf: false, isDirect: false, mentionsSelf: false, historical: false }
  const action = addressedAction({ planner: { planIntent: () => Effect.succeed({ kind: "countLetter", window: null, text: "strawberry", needle: "r" }) } },
    message, "count r in strawberry", { language: "en", botName: "Gokai" }, 50, 2000)
  const result = await Effect.runPromise(action)
  assert.equal(result.kind, "reply")
  if (result.kind === "reply") assert.notEqual(result.text, "3")
})
