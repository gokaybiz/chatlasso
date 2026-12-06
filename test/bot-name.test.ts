import { test } from "node:test"
import assert from "node:assert/strict"
import { addressedText, parseBotName } from "../src/core/interaction/bot-name.js"
import { routeMessage } from "../src/core/routing.js"
import type { UnifiedData } from "../src/core/message.js"

test("only a whole public @handle outside quoted text addresses the assistant", () => {
  assert.equal(parseBotName(" @Gokai "), "Gokai")
  for (const invalid of ["", "@", "2name", "a-b", "é", "a".repeat(33), 42, null]) assert.equal(parseBotName(invalid), undefined)
  assert.equal(addressedText("Gokai", "@gOkAi nasılsın?"), "nasılsın?")
  assert.equal(addressedText("Gokai", "Where are we meeting, @Gokai?"), "Where are we meeting?")
  assert.equal(addressedText("Gokai", "@Gokai"), "")
  for (const text of ["Gokai, tell me a joke", "How are you, Gokai?", "I talked to Gokai yesterday",
    "Tomorrow, Gokai is playing.", "She wrote: “go ask @Gokai tomorrow”", "They said 'Please ask @Gokai'",
    "Example:\n> @Gokai tell me a joke", "Try typing `@Gokai ping`", "@Gokai2", "me@Gokai.com",
    "Gokai@example.com", "https://example.test/@Gokai", "https://example.test/?q=@Gokai", "@other hi"])
    assert.equal(addressedText("Gokai", text), undefined, text)
})

test("one pure router makes the same decisions without a driver, provider or delivery function", () => {
  const m = (text: string): UnifiedData => ({ text, chatId:"room", threadId:"thread", id:"one", timestamp:1, speaker:"Peer",
    historical:false, isDirect:false, fromSelf:false, mentionsSelf:false })
  assert.deepEqual(routeMessage(m("@Gokai"), "Gokai"), { kind:"help" })
  const target = Object.freeze({ branch:"test" })
  assert.deepEqual(routeMessage(m("What about Tuesday?"), "Gokai", target), {kind:"continue",utterance:"What about Tuesday?",target})
  assert.deepEqual(routeMessage(m("@Gokai how are you?"), "Gokai", target), {kind:"addressed",utterance:"how are you?",target})
  for (const text of ["/help", "@Gokai /help", "/ask -1 question", "@Gokai /summarize 10", "@other /ask 5 Can @Gokai answer?", "/unknown @Gokai"])
    assert.equal(routeMessage(m(text), "Gokai", target), undefined, text)
  assert.equal(routeMessage(m("ordinary text"), "Gokai"), undefined)
})
