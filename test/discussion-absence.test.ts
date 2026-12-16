import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { answerQuestion, type Answer, type EvidenceSelection, type PriorEvidence, type TranscriptRecord } from "../src/core/evidence/questions.js"

const window = { kind:"time" as const, max:20000, next:"8 days" }, question = "Was the diploma discussed? If so, what were the views?"
const rows: TranscriptRecord[] = Array.from({length:30}, (_, i) => ({time:"t", speaker:"Peer", text:`Unrelated note ${i}. ` + "x".repeat(150)}))
const miss: Answer = { found:false, language:"en", answer:"", evidence:[] }
const absent: Answer = { ...miss, discussionAbsent:true }, noMentions: EvidenceSelection = { refused:false, messages:[], discussionAbsent:true }
const run = (service: Parameters<typeof answerQuestion>[0], messages = rows, language = "en", prior?: PriorEvidence) =>
  Effect.runPromise(answerQuestion(service, { question, messages }, window, 1200, language, prior))

test("only a clean explicit full-window miss gets a scoped negative in the chat language", async () => {
  const one = rows.slice(0,1)
  const answer = () => Effect.succeed(absent)
  const en = await run({answer}, one)
  assert.deepEqual(en, { text:"I found no discussion of this topic in the 1 message I checked.", followUp:null, retryableMissing:true })
  assert.match((await run({answer}, one, "fr")).text, /aucune mention de ce sujet.*1 💬/)
  for (const result of [miss, {...absent, discussionAbsent:false}]) {
    const reply = await run({answer:() => Effect.succeed(result)}, one)
    assert.match(reply.text,/couldn't find an answer/); assert.match(reply.text, /Try a longer time range: 8 days$/)
    assert.doesNotMatch(reply.text,/no discussion|Never discussed|\/ask/)
  }
  const unsupportedNegative = await run({answer:() => Effect.succeed({...absent, answer:"Never discussed anywhere."})}, one)
  assert.match(unsupportedNegative.text,/couldn’t verify|couldn\x27t verify/)
  assert.equal(unsupportedNegative.retryableMissing, undefined)
  assert.doesNotMatch(unsupportedNegative.text,/Never discussed|Try a longer/)
  assert.match((await run({answer:() => Effect.die("no history")}, [])).text,/0 messages/)
  assert.match((await run({answer}, rows, "en", {positions:[1],referenceOnly:true})).text,/couldn't verify/)
})

test("a partial, uncertain or inconsistent batch scan cannot report absence, even if a selected slice reports it", async () => {
  const variants: readonly [EvidenceSelection, RegExp][] = [
    [{refused:false,messages:[]}, /couldn't find an answer/], [{...noMentions, discussionAbsent:false}, /couldn't find an answer/],
    [{...noMentions, messages:[1]}, /couldn't find an answer/], [{...noMentions, refused:true}, /can’t perform actions/],
    [{...noMentions, messages:[9999]}, /couldn't check these messages/]
  ]
  for (const [second,expected] of variants) {
    let batches = 0, compared = 0
    const result = await run({ select:() => Effect.sync(() => ++batches === 2 ? second : noMentions),
      answer:input => Effect.sync(() => { compared = input.messages.length; return absent }) })
    assert.ok(batches >= 2); assert.match(result.text,expected); assert.doesNotMatch(result.text,/no discussion/)
    if (second.messages[0] === 1) assert.ok(compared > 0 && compared < rows.length)
  }
})

test("a rare original clue still gets checked after unanimous empty selections; a verified mention wins", async () => {
  const originals = [...rows], line = "I shared a link about the diploma."
  originals[12] = {...originals[12]!, text:line}
  let scanned = 0
  const result = await run({ select:batch => Effect.sync(() => {scanned += batch.messages.length; return noMentions}),
    answer:input => Effect.sync(() => {
      const slot = input.messages.findIndex(m => m.text === line)
      assert.ok(slot >= 0 && input.messages.length < rows.length)
      return {found:true, language:"en", answer:line, evidence:[{message:slot+1, quote:line}]}
    }) }, originals)
  assert.equal(scanned,rows.length); assert.equal(result.text,`“${line}” (Peer)`)
  assert.deepEqual(result.sourcePositions,[13])
})

test("answer-only batch providers can report a clean search, but one unbound positive is not an empty search", async () => {
  for (const unbound of [false,true]) {
    let calls = 0
    const result = await run({answer:() => Effect.sync(() => ++calls === 2 && unbound ? {...absent,found:true,answer:"They all agreed."} : absent)})
    assert.ok(calls > 1); assert.match(result.text, unbound ? /couldn't verify/ : /no discussion of this topic in the 30 messages/)
    assert.doesNotMatch(result.text,/They all agreed/)
  }
})

test("an illustrative subset cannot report a whole-window absence", async () => {
  const result = await run({ select:batch => Effect.succeed({refused:false,messages:batch.messages.map((_,i) => i+1)}),
    answer:() => Effect.die("strict union overflows"), answerExamples:() => Effect.succeed(absent), review:() => Effect.die("no proposed example") })
  assert.equal(result.followUp,"clarification"); assert.match(result.text,/selected examples aren't enough/); assert.doesNotMatch(result.text,/no discussion/)
})
