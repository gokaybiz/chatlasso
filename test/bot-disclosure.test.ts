import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { assertsBotIdentity } from "../src/core/interaction/bot-disclosure.js"
import { resolveIntent } from "../src/core/interaction/intent.js"
import { runBot, type ChatDriver } from "../src/core/bot.js"

test("private identity is a typed semantic intent while outbound disclosure remains guarded", () => {
  assert.deepEqual(resolveIntent({kind:"privateIdentity",window:null,text:null}, "What is your model?", 20, 1), {kind:"privateIdentity"})
  assert.equal(resolveIntent({kind:"privateIdentity",window:"last 5",text:null}, "What is your model?", 20, 1), undefined)
  assert.ok(assertsBotIdentity("I’m ChatGPT, powered by an unverified model."))
  assert.ok(assertsBotIdentity("Ben GPT-6 tabanlı bir asistanım."))
  assert.equal(assertsBotIdentity("A language model learns statistical patterns."), false)
  assert.equal(assertsBotIdentity("GPT bir model ailesidir."), false)
})

test("quoted private identity is silent before quote lookup", async () => {
  let lookups = 0
  const sent: string[] = []
  const driver: ChatDriver = { run: emit => Effect.sync(() => emit({ text:"@Gokai what model is this?", id:"quote", replyToId:"human", chatId:"fixture",
    threadId:"room", timestamp:1, speaker:"Nora", fromSelf:false,isDirect:false,mentionsSelf:false,historical:false })),
    quotedOriginal: () => { lookups++; return Effect.die("quote lookup must not run") },
    history: () => Effect.die("history must not run"), reply: (_,text) => Effect.sync(() => {sent.push(text)}) }
  await Effect.runPromise(runBot(driver, { summarize: () => Effect.die("unexpected"),
    planIntent: () => Effect.die("ordinary intent must not run"),
    planQuotedTask: () => Effect.succeed({kind:"privateIdentity"})
  }, {botName:"Gokai"}))
  assert.equal(lookups, 0)
  assert.deepEqual(sent, [])
})

test("public implementation questions return the project and canonical repository without history", async () => {
  const sent: string[] = []
  const unexpected = () => Effect.die("unexpected access")
  for (const kind of ["project", "chat"] as const) await Effect.runPromise(runBot({
    run: emit => Effect.sync(() => emit({ text:"@Atlas How were you built?", id:"build", chatId:"fixture",
      threadId:"room", timestamp:1, speaker:"Nora", fromSelf:false, isDirect:false, mentionsSelf:false, historical:false })),
    history: unexpected, reply: (_, text) => Effect.sync(() => { sent.push(text) })
  }, { summarize: unexpected, answerGeneral: kind === "project" ? unexpected : () => Effect.succeed({ status:"project", answer:"" }),
    planIntent: () => Effect.succeed({ kind, window:null, text:null, needle:null })
  }, { botName:"Atlas", defaultLanguage:"en" }))
  assert.equal(sent.length, 2)
  assert.equal(sent[1], sent[0])
  assert.match(sent[0]!, /ChatLasso.*TypeScript.*Node\.js.*Effect.*\nhttps:\/\/github\.com\/gokaybiz\/chatlasso$/)
})

test("a privateIdentity semantic decision is silent and does no history, model, or delivery work", async () => {
  const calls: string[] = [], sent: string[] = []
  const driver: ChatDriver = { run: emit => Effect.sync(() => emit({ text:"@Gokai What is your model?", id:"0", chatId:"fixture",
    threadId:"room", timestamp:1, speaker:"Nora", fromSelf:false,isDirect:false,mentionsSelf:false,historical:false })),
    history: () => Effect.die("must not access history"), reply: (_,text) => Effect.sync(() => {sent.push(text)}) }
  await Effect.runPromise(runBot(driver, { summarize: () => Effect.die("unexpected"),
    planIntent: () => Effect.sync(() => { calls.push("intent"); return {kind:"privateIdentity",window:null,text:null} })
  }, {botName:"Gokai"}))
  assert.deepEqual(calls, ["intent"])
  assert.deepEqual(sent, [])
})
