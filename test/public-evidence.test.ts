import { intentFixture } from "./intent-fixtures.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { activityReport } from "../src/core/evidence/activity.js"
import { type ChatDriver, type ChatMessage } from "../src/core/bot.js"
import { makeModelProvider } from "../src/core/model.js"
import { answerQuestion, type TranscriptRecord } from "../src/core/evidence/questions.js"
import { omitInventedOrdinals } from "../src/core/evidence/source-markers.js"
import { groundedNotice } from "../src/core/i18n/grounded.js"

const fx = intentFixture()

const message = (id: number, speaker: string, text: string): ChatMessage => ({ chatId:"club", threadId:"club", id:String(id), timestamp:id,
  speaker, text, fromSelf:false, isDirect:false, mentionsSelf:false, historical:true })

test("topic example indexes stay in structured citations, not public labels; genuine numbers and quotes survive", async () => {
  const subject = "Plan 2028", rows = Array.from({length:50}, (_, i) => message(i + 1, `Team ${i % 10}`, `${subject} is on the agenda; route 142 and Formula 1 are under discussion.`))
  const topics = makeModelProvider(() => Effect.die("unexpected grounded call"), {generateTopicText: r => Effect.sync(() => {
    assert.match(r.instructions, /indexes only in the structured examples array/)
    const {examples} = JSON.parse(r.input) as {examples:{speaker:number;index:number;text:string}[]}
    const of = (s:number) => examples.filter(e => e.speaker === s).map(e => e.index)
    assert.deepEqual(of(4), [4,14,24,34,44])
    return JSON.stringify({topics:[{speaker:4,label:`${subject} (14, 44)`,examples:[14,44]},
      {speaker:8,label:`${subject} [8, 18, 48]`,examples:[8,18,48]},
      {speaker:2,label:"Route 42",examples:of(2).slice(0,2)}, // 42 is a slot and a substring, not a subject mentioned by these speakers
      {speaker:1,label:"Route 142",examples:of(1).slice(0,2)},
      {speaker:3,label:"FORMULA 1",examples:of(3).slice(0,2)}, {speaker:5,label:"Mystery sample 1",examples:of(5).slice(0,2)}]})
  })})
  const out = await Effect.runPromise(activityReport({topics:true,top:10}, rows, "en", topics.describeTopics))
  assert.doesNotMatch(out, /\(14, 44\)|\[8, 18, 48\]|Route 42|Mystery sample/)
  assert.equal(out.split(`   ${subject} · e.g.`).length - 1, 2)
  assert.match(out, /Route 142 · e.g./); assert.match(out, /FORMULA 1 · e.g./)
  assert.match(out, /“Plan 2028 is on the agenda; route 142 and Formula 1 are under discussion\.”/)
  assert.match(out, /50 messages/); assert.match(out, /5 \(10%\)/)
})

test("same-name output drops invented aliases, not existing numbered names, actual ranks, or quoted numeric text", () => {
  const rows = [{speaker:"Ada",speakerKey:"a",text:"She signed as Ada (2)."}, {speaker:"Ada",speakerKey:"b"},
    {speaker:"Ada (1)",speakerKey:"c"}, {speaker:"Finch",speakerKey:"d"},{speaker:"Finch",speakerKey:"e"}]
  const prose = "1. Ada (1): 14 (44%); 2. Ada (2): 8 (18%). Finch (1) booked Route 142. Finch (2) chose Formula 1."
  assert.equal(omitInventedOrdinals(prose,rows), "1. Ada (1): 14 (44%); 2. Ada (2): 8 (18%). Finch booked Route 142. Finch chose Formula 1.")
})

test("grounded answer prose drops numeric source markers before verification, not real references inside originals or user-facing quantities", async () => {
  const source:TranscriptRecord = {time:"2026-03-16T08:00:00Z",speaker:"Finch",text:"See clause [2]. The library will print 42 copies in 2028."}
  const proposed = "Clause [2] calls for 42 copies in 2028. [1]", expected = "Clause [2] calls for 42 copies in 2028."
  let check = ""
  const result = await Effect.runPromise(answerQuestion({answer:() => Effect.succeed({found:true,language:"en",answer:proposed,evidence:[{message:1,quote:source.text}]}),
    verify:c => Effect.sync(() => { check = c.answer; assert.equal(c.evidence[0]?.text, source.text); return c.answer === expected })},
    {question:"How many copies?", messages:[source,{...source,speaker:"Oak",text:"Thanks."}]}, {kind:"count",max:2}, 4000, "en"))
  assert.equal(check, expected); assert.equal(result.text, `${expected}\n“${source.text}” (Finch)`)
})

test("a genuine miss names the question and actual coverage in the context language without trusting provider prose", async () => {
  const subject = "Asya bugün neler anlattı?", q = subject + " Kesin olması gerekmiyor."
  const rows = Array.from({length:600}, (_,i) => message(i+1, "Peer", "Bugün hava serin olacak; piknik için yağmurluk getirin."))
  const root = {...message(700, "Requester", fx.ask("600", q)), historical:false}
  let text = ""
  await Effect.runPromise(fx.run({run:e=>Effect.sync(()=>e(root)),history:()=>Effect.succeed({messages:rows,complete:true}),
    reply:(_,s,register)=>Effect.sync(()=>{assert.equal(typeof register,"function");text=s})},{summarize:()=>Effect.die("unexpected"),
    selectEvidence:()=>Effect.succeed({refused:false,messages:[]}), answer:()=>Effect.succeed({found:false,language:"fr",answer:"invented claim",evidence:[]})}))
  assert.match(text,/İncelediğim 600 mesajda “@Gokai Asya bugün neler anlattı\?” sorusunun yanıtını bulamadım\./)
  assert.doesNotMatch(text,/Olası bir yanıt|invented claim|\/ask/); assert.match(text, /Daha fazla mesajla tekrar deneyin: 1200$/)
  assert.match(groundedNotice("missing","Que disait Alice ?",4,"fr"),/Je n’ai pas trouvé de réponse.*4 💬/)
  assert.match(groundedNotice("unverified","何を話した？",3,"ja"),/確認できませんでした。.*3 💬/)
})

test("a 600-message question about a person's day can report a plan without claiming completion; invalid quotes and unsupported claims are separate failures", async () => {
  const wanted = "Akşam sergiye gitmeyi planlıyorum.", question = "Deniz bugün neler yaptı? Olası bir yanıt da olur."
  const rows = Array.from({length:600}, (_,i) => message(i + 1, i === 421 ? "Deniz" : "Ece", i === 421 ? wanted : `Kulüp programı için görüşme sürüyor. Gündem notu ${i}.`))
  const root = {...message(700, "Okur", fx.ask("600", question)), historical:false}
  for (const mode of ["supported", "unsupported", "bad quote"] as const) {
    let n=0, selects=0, answers=0, verifies=0, outgoing=""
    const provider=makeModelProvider(op => Effect.sync(() => {
      const d=JSON.parse(op.input) as {messages?: {index:number;text:string}[];answer?:string}
      if (op.operation === "selectEvidence") { selects += d.messages!.length; return JSON.stringify({refused:false,messages:d.messages!.filter(r=>r.text===wanted).map(r=>r.index)}) }
      if (op.operation === "answer") { assert.match(op.instructions,/Do not require a complete itinerary/); answers++
        const row=d.messages!.find(r=>r.text===wanted)!
        return JSON.stringify({found:true,refused:false,language:"tr",answer:mode === "supported" ? "Deniz, akşam sergiye gitmeyi planladığını yazdı." : "Deniz sergiye gitti.",
          evidence:[{message:row.index,quote:mode === "bad quote" ? "Sergiye gittim." : wanted}]}) }
      assert.equal(op.operation,"verifyAnswer"); assert.match(op.instructions,/Do not require a complete itinerary/); verifies++
      return JSON.stringify({supported:mode === "supported"})
    }))
    const driver:ChatDriver={run:emit=>Effect.sync(()=>emit(root)),history:(r,q)=>Effect.sync(()=>{assert.equal(r,root);n=q.limit;return {messages:rows,complete:true}}),
      reply:(_,s)=>Effect.sync(()=>{outgoing=s})}
    await Effect.runPromise(fx.run(driver,provider,{maxTranscriptChars:9000}))
    assert.equal(n,600);assert.equal(selects,600);assert.equal(answers,1);assert.equal(verifies,mode === "bad quote" ? 0 : 1)
    if(mode === "supported"){assert.match(outgoing,/planladığını yazdı/);assert.match(outgoing,/“Akşam sergiye gitmeyi planlıyorum\.” \(Deniz\)/)}
    else { assert.match(outgoing,/600 mesajdan “@Gokai Deniz bugün neler yaptı\?” sorusuna doğrulanabilir bir yanıt çıkaramadım/)
      assert.doesNotMatch(outgoing,/Olası bir yanıt buldum|Deniz sergiye gitti/) }
  }
})
