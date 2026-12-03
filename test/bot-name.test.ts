import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { addressedText, parseBotName } from "../src/core/bot-name.js"
import { runBot, type ChatMessage } from "../src/core.js"

test("bot names are validated and addressed without incidental or foreign matches", () => {
  assert.equal(parseBotName(" @Gokai "), "Gokai")
  for (const invalid of ["", "@", "2name", "a-b", "é", "a".repeat(33), 42, null]) assert.equal(parseBotName(invalid), undefined)
  assert.equal(addressedText("Gokai", "Gokai, tell me a joke"), "tell me a joke")
  assert.equal(addressedText("Gokai", "@gOkAi nasılsın?"), "nasılsın?")
  assert.equal(addressedText("Gokai", "Gokai /ask 3 Why?"), "/ask 3 Why?")
  assert.equal(addressedText("Gokai", "Gokai /ask -1 Ask generally"), "/ask -1 Ask generally")
  assert.equal(addressedText("Gokai", "How are you, Gokai?"), "How are you?")
  for (const reference of ["I talked to Gokai yesterday", "I told Gokai, we should meet at 5", "Ask Gokai, not Sam.",
    "Tomorrow, Gokai is playing.", "She wrote: “go ask @Gokai tomorrow”", "They said 'Please ask @Gokai'",
    "Example:\n> @Gokai tell me a joke", "Try typing `@Gokai ping`"]) assert.equal(addressedText("Gokai", reference), undefined)
  assert.equal(addressedText("Gokai", "Selam, Gokai, nasılsın?"), "Selam, nasılsın?")
  assert.equal(addressedText("Gokai", "Gokai2"), undefined)
  assert.equal(addressedText("Gokai", "me@Gokai.com"), undefined)
  assert.equal(addressedText("Gokai", "Gokai@example.com"), undefined)
  assert.equal(addressedText("Gokai", "https://example.test/@Gokai"), undefined)
  assert.equal(addressedText("Gokai", "https://example.test/?q=@Gokai"), undefined)
  assert.equal(addressedText("Gokai", "@other /ask 5 X"), undefined)
})

const message = (id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  chatId: "#room", threadId: "#room", id, timestamp: Number(id), sequence: Number(id), speaker: "peer", text,
  fromSelf: false, isDirect: false, mentionsSelf: false, historical: false, ...extra
})

test("named questions are stateless and an untracked reply is not promoted to grounded context", async () => {
  const emitted = [message("1", "Gokai, tell me a joke"), message("2", "@Gokai nasılsın?"),
    message("3", "Gokai, why?", { replyToId: "untracked-answer" })]
  let historyReads = 0
  const sent: string[] = [], general: string[] = []
  const driver = {
    run: (emit: (m: ChatMessage) => void, _tracked?: unknown, isNameAddress?: (text: string) => boolean) => Effect.sync(() => {
      assert.equal(isNameAddress?.(emitted[0]!.text), true)
      emitted.forEach(emit)
    }),
    history: () => Effect.sync(() => { historyReads++; return { messages: [], complete: true } }),
    reply: (_m: ChatMessage, text: string) => Effect.sync(() => { sent.push(text) })
  }
  await Effect.runPromise(runBot(driver, {
    summarize: () => Effect.die("unused"),
    answerGeneral: question => Effect.sync(() => { general.push(question); return { status: "unknown" as const, answer: "" } }),
  }, { botName: "Gokai" }))
  assert.deepEqual(general, ["tell me a joke", "nasılsın?", "why?"])
  assert.equal(historyReads, 0)
  assert.equal(sent.length, 3)
})

test("named slash wrapping uses existing command grammar while an in-question name stays untouched", async () => {
  const messages = [message("1", "Gokai /ask -1 What is 2+2?"), message("2", "/ask -1 Did Gokai say that?"), message("3", "Gokai /unknown"),
    message("4", "@else /ask 5 Can @Gokai do that?"), message("5", "/other Tell @Gokai")]
  const questions: string[] = [], sent: string[] = []
  const driver = {
    run: (emit: (m: ChatMessage) => void) => Effect.sync(() => messages.forEach(emit)),
    history: () => Effect.die("slash wrapped general requests must not read history"),
    reply: (_m: ChatMessage, text: string) => Effect.sync(() => { sent.push(text) })
  }
  await Effect.runPromise(runBot(driver, {
    summarize: () => Effect.die("unused"),
    answerGeneral: question => Effect.sync(() => { questions.push(question); return { status: "unknown" as const, answer: "" } })
  }, { botName: "Gokai" }))
  assert.deepEqual(questions, ["What is 2+2?", "Did Gokai say that?"])
  assert.equal(sent.length, 3) // the unsupported wrapped slash command receives usage, never model input
})

test("without a name, plain pings and name-wrapped commands stay silent", async () => {
  const driver = { run: (emit: (m: ChatMessage) => void) => Effect.sync(() => {
    emit(message("1", "Gokai, do you hear me?")); emit(message("2", "@Gokai /help"))
  }), history: () => Effect.die("unexpected history"), reply: () => Effect.die("unexpected reply") }
  await Effect.runPromise(runBot(driver, { summarize: () => Effect.die("unused") }))
})
