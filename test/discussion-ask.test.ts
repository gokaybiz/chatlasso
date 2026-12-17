import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { runBot, type AnswerVerification, type ChatMessage } from "../src/core/bot.js"
import { makeModelProvider } from "../src/core/model.js"
import { addressed, withIntentPlans } from "./intent-fixtures.js"

const end = Date.UTC(2026, 11, 3, 7, 8), since = end - 4 * 86_400_000
const question = "hiç İmamoğlunun yeni diploması ile ilgili konuşuldu mu? Konuşuldu ise üyeler ne düşünüyor?"
const mention = "İmamoğlu’nun yeni diplomasıyla ilgili haberi gördüm."
const opinion = "Diploma haberinde kaynağın belirtilmesi bence önemli."
const root: ChatMessage = { chatId:"club", threadId:"room", id:"ask", timestamp:end, speaker:"Okur",
  text:addressed(question), fromSelf:false, mentionsSelf:true, isDirect:false, historical:false }
const rows = Array.from({length:1476}, (_, i) => ({...root, id:String(i), timestamp:since + i, speaker:"Üye",
  text:`Pazar günkü piknik için yağmurluk getirmeyi unutmayın. Hava serin olacak. Not ${i+1}.` }))

test("four-day discussion search: silence, a mention without a view, and an attributed view are different replies", async () => {
  for (const mode of ["absent","mentioned","opinion"] as const) {
    const originals = [...rows]
    if (mode !== "absent") originals[1420] = {...originals[1420]!, speaker:"Ece", text:mention}
    if (mode === "opinion") originals[1421] = {...originals[1421]!, speaker:"Can", text:opinion}
    const seen: string[] = [], ops: string[] = []
    const relevant = (text: string) => text === mention || text === opinion
    const proposed = mode === "opinion" ? "Ece haberi paylaşmış. Can, kaynak belirtilmesini önemsediğini yazmış." :
      "Ece haberi paylaşmış. Bu mesajda bir görüş belirtmemiş."
    const provider = makeModelProvider(req => Effect.sync(() => {
      ops.push(req.operation)
      const data = JSON.parse(req.input) as { question:string; windowEnd:string; messages:{index:number; text:string}[] }
      assert.equal(data.question, root.text); assert.equal(data.windowEnd, new Date(end).toISOString())
      const hits = data.messages.filter(m => relevant(m.text))
      if (req.operation === "selectEvidence") {
        seen.push(...data.messages.map(m => m.text))
        return JSON.stringify({ refused:false, messages:hits.map(m => m.index), discussionAbsent:!hits.length })
      }
      assert.equal(req.operation, "answer"); assert.ok(hits.length)
      return JSON.stringify({ refused:false, found:true, discussionAbsent:false, language:"tr", answer:proposed,
        evidence:hits.map(m => ({message:m.index, quote:m.text})) })
    }), { reportDiscussionAbsence:true, generateAnswerReviewText:req => Effect.sync(() => {
      ops.push(req.operation)
      const check = JSON.parse(req.input) as AnswerVerification
      assert.equal(check.answer, proposed); assert.deepEqual(check.evidence.map(s => [s.quote,s.text,s.speaker]),
        mode === "opinion" ? [[mention,mention,"Ece"],[opinion,opinion,"Can"]] : [[mention,mention,"Ece"]])
      return JSON.stringify({verdict:"answer",quotes:[]})
    }) })
    let sent = "", deliveries = 0
    await Effect.runPromise(runBot({ run:emit => Effect.sync(() => emit(root)), history:(anchor,query) => Effect.sync(() => {
      assert.equal(anchor,root); assert.equal(query.since,query.limit === 100 ? undefined : since)
      return { complete:false, messages:[...originals, root, {...rows[0]!, id:"early", timestamp:since-1, text:mention},
        {...rows[0]!, id:"other", threadId:"elsewhere", text:opinion}] }
    }), reply:(request,text,register) => Effect.sync(() => {
      assert.equal(request,root); assert.equal(typeof register, "function"); sent = text; deliveries++
    }) }, withIntentPlans(provider, { [question]: { kind:"ask", window:"4 days", text:null } }), { botName:"Gokai" }))
    assert.equal(deliveries, 1); assert.ok(ops.filter(op => op === "selectEvidence").length > 1)
    assert.deepEqual(seen,originals.map(m => m.text))
    if (mode === "absent") {
      assert.ok(ops.every(op => op === "selectEvidence")); assert.match(sent,/1476 mesajda.*konuşma.*rastlamadım/u)
      assert.doesNotMatch(sent,/yanıtını bulamadım|\/ask|ne düşünüyor|Ece|Can/u)
    } else {
      assert.deepEqual(ops.filter(op => op !== "selectEvidence"),["answer","reviewAnswer"])
      assert.ok(sent.includes(proposed) && sent.includes(`“${mention}” (Ece)`))
      if (mode === "opinion") assert.ok(sent.includes(`“${opinion}” (Can)`))
      assert.doesNotMatch(sent,/rastlamadım|\/ask/u)
    }
  }
})
