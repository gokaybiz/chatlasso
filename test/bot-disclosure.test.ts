import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { asksBotIdentity, assertsBotIdentity } from "../src/core/interaction/bot-disclosure.js"
import { type ChatDriver } from "../src/core/bot.js"

const fx = intentFixture()

test("bot identity questions are not requests about the group's product or AI discussions", () => {
  for (const q of ["What is your model?", "Which language model are you?", "What is Gokai’s underlying model?",
    "modelin ne?", "Hangi dil modelini kullanıyorsun?", "Sen GPT misin?", "Hangi yapay zekayı kullanıyorsun?",
    "Which AI are you using?", "What model runs Gokai?"]) assert.equal(asksBotIdentity(q, "Gokai"), true, q)
  for (const q of ["How does a language model work?", "Which model of oven did we pick?", "Model tren nasıl yapılır?",
    "What did the group say about a cloud provider?", "Ekibimiz hangi modeli kullanıyor?",
    "What is your model of bicycle?", "Which guitar model are you recommending?"]) assert.equal(asksBotIdentity(q, "Gokai"), false, q)
  assert.ok(assertsBotIdentity("I’m ChatGPT, powered by an unverified model."))
  assert.ok(assertsBotIdentity("Ben GPT-6 tabanlı bir asistanım."))
  assert.equal(assertsBotIdentity("A language model learns statistical patterns."), false)
  assert.equal(assertsBotIdentity("GPT bir model ailesidir."), false)
})

test("direct identity inquiries do no history, model, or delivery work; an ordinary question still works", async () => {
  const calls: string[] = [], sent: string[] = []
  const driver: ChatDriver = { run: emit => Effect.sync(() => [fx.chat("What is your model?"), fx.ask("250", "modelin ne?"),
    fx.chat("Hangi dil modelini kullanıyorsun?"), fx.ask("5", "Hangi yapay zekayı kullanıyorsun?"), fx.chat("Which AI are you using?"),
    fx.chat("How does a language model work?"), fx.chat("Introduce yourself."), fx.chat("Kendini tanıtır mısın?")].forEach((text,i) =>
      emit({ text, id: String(i), chatId:"fixture", threadId:"room", timestamp:i+1, speaker:"Nora", fromSelf:false,isDirect:false,mentionsSelf:false,historical:false }))),
    history: () => Effect.die("must not access history"), reply: (_,text) => Effect.sync(() => {sent.push(text)}) }
  await Effect.runPromise(fx.run(driver, { summarize: () => Effect.die("unexpected"),
    answerGeneral:q => Effect.sync(() => { calls.push(q); return {status:"answered" as const, answer:q.startsWith("@Gokai How")?"It learns patterns.":q.startsWith("@Gokai Kendini")?"Ben GPT-6 tabanlı bir asistanım.":"I'm ChatGPT, an unverified self-description."} })
  }, {botName:"Gokai"}))
  assert.deepEqual(calls, ["@Gokai How does a language model work?","@Gokai Introduce yourself.","@Gokai Kendini tanıtır mısın?"]); assert.deepEqual(sent, ["It learns patterns."])
})
