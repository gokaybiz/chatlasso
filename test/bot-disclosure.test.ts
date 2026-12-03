import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { asksBotIdentity, assertsBotIdentity } from "../src/bot-disclosure.js"
import { runBot, type ChatDriver } from "../src/core.js"

test("bot identity questions are not requests about the group's product or AI discussions", () => {
  for (const q of ["What is your model?", "Which language model are you?", "What is Gokai’s underlying model?",
    "modelin ne?", "Hangi dil modelini kullanıyorsun?", "Sen GPT misin?"]) assert.equal(asksBotIdentity(q, "Gokai"), true, q)
  for (const q of ["How does a language model work?", "Which model of oven did we pick?", "Model tren nasıl yapılır?",
    "What did the group say about a cloud provider?"]) assert.equal(asksBotIdentity(q, "Gokai"), false, q)
  assert.ok(assertsBotIdentity("I’m ChatGPT, powered by an unverified model."))
  assert.equal(assertsBotIdentity("A language model learns statistical patterns."), false)
})

test("direct identity inquiries do no history, model, or delivery work; an ordinary question still works", async () => {
  const calls: string[] = [], sent: string[] = []
  const driver: ChatDriver = { run: emit => Effect.sync(() => ["/ask -1 What is your model?", "/ask 250 modelin ne?",
    "Gokai, hangi dil modelini kullanıyorsun?", "/ask -1 How does a language model work?", "/ask -1 Introduce yourself."].forEach((text,i) =>
      emit({ text, id: String(i), chatId:"fixture", threadId:"room", timestamp:i+1, speaker:"Nora", fromSelf:false,isDirect:false,mentionsSelf:false,historical:false }))),
    history: () => Effect.die("must not access history"), reply: (_,text) => Effect.sync(() => {sent.push(text)}) }
  await Effect.runPromise(runBot(driver, { summarize: () => Effect.die("unexpected"),
    answerGeneral:q => Effect.sync(() => { calls.push(q); return {status:"answered" as const, answer:q.startsWith("How")?"It learns patterns.":"I'm ChatGPT, an unverified self-description."} })
  }, {botName:"Gokai"}))
  assert.deepEqual(calls, ["How does a language model work?","Introduce yourself."]); assert.deepEqual(sent, ["It learns patterns."])
})
