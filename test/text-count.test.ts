import assert from "node:assert/strict"
import test from "node:test"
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
  assert.equal(resolveIntent({ ...base, kind: "help", text: null, needle: "x" }, "help", 50, 0), undefined)
})
