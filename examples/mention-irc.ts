// An IRC-shaped listener and a deterministic model fixture. No sockets, credentials or inference.
import { strict as assert } from "node:assert"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { runBot, type IntentPlan } from "../src/core/bot.js"
import { makeModelProvider } from "../src/core/model.js"
import { makeIrcDriver, type IrcEvent } from "../src/adapters/msgplatforms/irc.js"
import { makeSqliteMemory } from "../src/adapters/storage/sqlite-memory.js"

const channel = "#workshop", note = "Friday at the garden"
const recap = "What did I miss in the last two messages?"
const save = "Please remember: " + note, recall = "Which meeting place did we save?"
const lines = [
  "The garden is free on Friday.", "Let's meet there at noon.",
  "@Gokai " + recap, "@Gokai " + save, "@Gokai " + recall
]
const events: IrcEvent[] = lines.map((text, i) => ({
  line: `:Lee!fixture PRIVMSG ${channel} :${text}`, id: "row-" + i, timestamp: 1_000 + i,
  historical: false, fromSelf: false, account: "demo-member"
}))

const replies: string[] = []
const platform = makeIrcDriver({
  allowedChannels: [channel], connectionIdentity: { network: "offline", account: "demo-bot" },
  subscribe: emit => Effect.sync(() => events.forEach(emit)),
  sendText: (where, text) => Effect.sync(() => {
    assert.equal(where, channel)
    replies.push(text)
    console.log(where + " ← " + text)
  })
})

// Script only the model's responses for these three inputs. Production routing has no phrase table.
const plans = new Map<string, IntentPlan>([
  [recap, { kind: "summary", window: "2", text: null }],
  [save, { kind: "remember", window: null, text: note }],
  [recall, { kind: "recall", window: null, text: null }]
])
const model = makeModelProvider(request => Effect.sync(() => {
  assert.equal(request.operation, "summarize")
  assert.equal(JSON.parse(request.input).length, 2)
  return JSON.stringify({ participants: [], events: ["The group chose Friday at noon in the garden."], discussions: [] })
}), {
  generateIntentText: request => Effect.sync(() => {
    const data = JSON.parse(request.input)
    if (request.operation === "planIntent") {
      const plan = plans.get(data.utterance)
      assert.ok(plan)
      return JSON.stringify(plan)
    }
    assert.deepEqual(data.notes, [note])
    return JSON.stringify({ slots: [1] })
  })
})

const directory = await mkdtemp(join(tmpdir(), "irc-mention-demo-"))
try {
  await Effect.runPromise(runBot(platform, model, { botName: "Gokai", memory: makeSqliteMemory(directory) }))
  assert.equal(replies.length, 3)
  assert.match(replies[0]!, /Friday at noon/)
  assert.equal(replies[2], "• " + note)
} finally {
  await rm(directory, { force: true, recursive: true })
}
