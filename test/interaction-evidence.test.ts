import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { runBot, type ChatDriver, type ChatMessage } from "../src/core/bot.js"
import { addressed, withIntentPlans } from "./intent-fixtures.js"
import { makeModelProvider } from "../src/core/model.js"

// Deterministic transport: exercise what each model stage actually sees and what the reader receives.
// This tests routing, instructions and review enforcement, not a hosted model's accuracy.
test("review withholds a wake-up inference, an unrelated complaint and a diagnosis, but publishes a firsthand report", async () => {
  const cases = [
    { q: "Who woke up earliest?", source: "Good morning everyone; tickets go on sale today.", proposed: "The first poster woke up earliest.", valid: false },
    { q: "Why do you sound so formal?", source: "The last reply was rather stiff.", proposed: "The group asked for a formal tone.", valid: false },
    { q: "Does that joke establish a clinical diagnosis?", source: "I hereby nominate myself for best biscuit maker!", proposed: "That joke establishes a diagnosis.", valid: false },
    { q: "When did the speaker say they woke up?", source: "I woke up at 06:10 and took the train.", proposed: "They reported waking at 06:10.", valid: true }
  ]
  const make = (id: string, text: string, timestamp: number): ChatMessage => ({ chatId:"room", threadId:"thread", id, text,
    timestamp, speaker:"Reader", fromSelf:false, isDirect:false, mentionsSelf:false, historical:false })
  const reviewed: string[] = [], searched: string[] = [], delivered: string[] = []
  const banter = "heyy, tell me a garden pun!", punchline = "Lettuce turnip the beet."
  const driver: ChatDriver = {
    run: send => Effect.sync(() => {
      cases.forEach(({ q }, i) => send(make(String(i), addressed(q), 1_000 + i)))
      send(make("hi", addressed(banter), 2_000))
    }),
    history: (anchor, query) => Effect.sync(() => {
      searched.push(anchor.id); assert.equal(query.limit, 2)
      return { complete:true, messages:[make("source", cases[Number(anchor.id)]!.source, 100)] }
    }),
    reply: (_, text) => Effect.sync(() => { delivered.push(text) })
  }
  const provider = makeModelProvider(req => Effect.sync(() => {
    assert.equal(req.operation, "answer")
    const data = JSON.parse(req.input), f = cases.find(c => addressed(c.q) === data.question)!
    assert.equal(data.messages[0].text, f.source)
    return JSON.stringify({ refused:false, found:true, language:"en", answer:f.proposed, evidence:[{ message:1, quote:f.source }] })
  }), {
    generateAnswerReviewText: req => Effect.sync(() => {
      const data = JSON.parse(req.input), f = cases.find(c => addressed(c.q) === data.question)!
      assert.equal(data.evidence[0].text, f.source); assert.equal(data.answer, f.proposed)
      assert.match(req.instructions, /posting timestamp is evidence of posting, not waking up/)
      assert.match(req.instructions, /Do not rank members by an inferred diagnosis/)
      assert.match(req.instructions, /do not echo the complaint as a substitute/)
      reviewed.push(f.q); return JSON.stringify({ verdict:f.valid ? "answer" : "insufficient", quotes:[] })
    }),
    generateGeneralText: req => Effect.sync(() => {
      const input = JSON.parse(req.input); assert.equal(input.question,addressed(banter)); assert.ok(input.ambientContext)
      assert.match(req.instructions, /Only edit spelling when asked or when ambiguity prevents an answer/)
      return JSON.stringify({ status:"answered", answer:punchline })
    })
  })
  const plans = Object.fromEntries([...cases.map(({ q }) => [q, { kind: "ask" as const, window: "2", text: null }]), [banter, { kind: "chat" as const, window: null, text: null }]])
  await Effect.runPromise(runBot(driver, withIntentPlans(provider, plans), { botName:"Gokai", mood:"playful" }))
  assert.deepEqual(reviewed, cases.map(c => c.q)); assert.deepEqual(searched, ["0", "0", "1", "1", "2", "2", "3", "3", "hi"])
  assert.equal(delivered.length, 5)
  for (const [i, f] of cases.entries()) {
    if (f.valid) assert.equal(delivered[i], `${f.proposed}\n“${f.source}” (Reader)`)
    else { assert.match(delivered[i]!, /couldn't verify/i); assert.ok(!delivered[i]!.includes(f.source) && !delivered[i]!.includes(f.proposed)) }
  }
  assert.equal(delivered[4], punchline)
})
