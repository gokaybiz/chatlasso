import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { addressedText } from "../src/core/interaction/bot-name.js"
import { routeMessage } from "../src/core/routing.js"
import { makeChatDriver } from "../src/core/driver.js"
import { makeReplyReceipt, runBot, type ChatMessage } from "../src/core/bot.js"

type Event = { id: string; room: string; thread?: string; text: string; timestamp: number; self?: boolean; direct?: boolean; historical?: boolean }
const event = (id: string, text: string, extra: Partial<Event> = {}): Event => ({ id, room: "#ok", thread: undefined,
  text, timestamp: Number(id) || 1, ...extra })
const normalize = (raw: Event) => ({ chatId: raw.room, ...(raw.thread ? { threadId: raw.thread } : {}), id: raw.id,
  timestamp: raw.timestamp, speaker: raw.self ? "operator" : "peer", text: raw.text,
  fromSelf: raw.self ?? false, ...(raw.self ? { selfOrigin: "operator" as const } : {}), isDirect: raw.direct ?? false, historical: raw.historical ?? false })
test("observed text profile defaults to channel thread, scopes and bounds process-local history, and sends plain text", async () => {
  const messages: Event[] = [event("1", "older"), event("2", "later"), event("3", "/help")]
  let destination: unknown
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => messages.forEach(emit)),
    normalize: e => ({ ...normalize(e), ...(e.id === "2" ? { replyToId: "1" } : {}) }),
    history: { kind: "observed", capacity: 2 }, delivery: { kind: "text", send: (where, text) => Effect.sync(() => { destination = [where, text] }) } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => emitted.push(message)))
  assert.equal(emitted[2]?.threadId, "#ok")
  const page = await Effect.runPromise(driver.history(emitted[2]!, { limit: 5 }))
  assert.equal(page.complete, false); assert.equal(page.messages[1]?.replyToId, "1")
  assert.deepEqual(page.messages.map(row => row.id), ["1", "2"]) // the command doesn't evict evidence
  assert.equal(Reflect.set(emitted[2]!, "chatId", "#private"), false)
  await Effect.runPromise(driver.reply(emitted[2]!, "reply"))
  assert.deepEqual(destination, [{ chatId: "#ok", threadId: "#ok" }, "reply"])
  await assert.rejects(Effect.runPromise(driver.reply({ ...emitted[2]! }, "forged")), /not admitted/)
  await assert.rejects(Effect.runPromise(driver.history({ ...emitted[2]!, chatId: "#private" }, { limit: 1 })), /not admitted/)
})

test("native mention target survives only on the current request, never in observed history", async () => {
  const events = [event("1", "target original"), event("2", "@target opinion?")]
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => events.forEach(emit)),
    normalize: raw => ({ ...normalize(raw), speakerKey: raw.id === "1" ? "stable-target" : "requester",
      ...(raw.id === "2" ? { mentionedSpeakerKeys: ["stable-target"] } : {}) }),
    history: { kind: "observed" }, delivery: { kind: "text", send: () => Effect.void } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => emitted.push(message)))
  assert.deepEqual(emitted[1]?.mentionedSpeakerKeys, ["stable-target"])
  const page = await Effect.runPromise(driver.history(emitted[1]!, { limit: 5 }))
  assert.equal(page.messages[0]?.mentionedSpeakerKeys, undefined)
})

test("quotedOriginal is genuinely optional and only invokes for the admitted exact request", async () => {
  const events = [event("1", "human source", { timestamp: 100 }), event("2", "reply", { timestamp: 200 })]
  let calls = 0
  const base = { allowedChats: ["#ok"], subscribe: (emit: (event: Event) => void) => Effect.sync(() => events.forEach(emit)),
    normalize: (raw: Event) => ({ ...normalize(raw), sequence: Number(raw.id), ...(raw.id === "2" ? { replyToId: "1" } : {}) }),
    history: { kind: "none" } as const, delivery: { kind: "text" as const, send: () => Effect.void } }
  const absent = makeChatDriver<Event>(base)
  assert.equal(absent.quotedOriginal, undefined)
  const driver = makeChatDriver<Event>({ ...base, quotedOriginal: (_native, request) => Effect.sync(() => {
    calls++
    return { ...normalize(events[0]!), threadId: "#ok", mentionsSelf: false, sequence: 1, historical: true, replyToId: undefined, text: "archived original", id: request.replyToId! }
  }) })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => emitted.push(message)))
  const original = await Effect.runPromise(driver.quotedOriginal!(emitted[1]!))
  assert.equal(original?.text, "archived original")
  assert.equal(calls, 1)
  await assert.rejects(Effect.runPromise(driver.quotedOriginal!( { ...emitted[1]! })), /not admitted/)
  assert.equal(calls, 1, "cloned requests cannot invoke the archive callback")
  assert.equal(await Effect.runPromise(driver.quotedOriginal!(emitted[0]!)), undefined, "an admitted message without a native parent has no quote target")
  assert.equal(calls, 1)
})

test("portable revision metadata and opaque reply receipts preserve exact request and adapter ownership", async () => {
  const native: Event[] = [event("rev", "first", { timestamp: 100 }), event("rev", "second", { timestamp: 100 })]
  let captured: { request: ChatMessage; receipt?: object } | undefined
  const receipt = makeReplyReceipt()
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => native.forEach(emit)),
    normalize: e => ({ ...normalize(e), speakerKey: "stable-peer", sequence: 7,
      ...(e.text === "second" ? { revision: { sequence: 2, editedAt: 200 } } : {}) }),
    history: { kind: "none" }, delivery: { kind: "native", reply: (_raw, _text, request, _id, onReceipt) => Effect.sync(() => {
      captured = { request }; onReceipt?.(receipt)
    }), editReply: (_raw, text, request, token) => Effect.sync(() => {
      assert.equal(text, "replacement"); assert.equal(request.id, "rev"); assert.equal(token, receipt)
    }) } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(m => emitted.push(m)))
  assert.deepEqual(emitted[1]?.revision, { sequence: 2, editedAt: 200 })
  await Effect.runPromise(driver.reply(emitted[0]!, "initial", undefined, token => { captured!.receipt = token }))
  assert.equal(captured?.receipt, receipt)
  await Effect.runPromise(driver.editReply!(emitted[1]!, "replacement", receipt))
  await assert.rejects(Effect.runPromise(driver.editReply!(emitted[1]!, "replay", receipt)), /not admitted/)
  await assert.rejects(Effect.runPromise(driver.editReply!({ ...emitted[1]! }, "replacement", receipt)), /not admitted/)
})

test("direct admission is opt-in, exact, kind-separated, and preserves native receipt checks", async () => {
  const events = [
    event("1", "private history", { room: "user:42", direct: true }),
    event("2", "another peer", { room: "user:7", direct: true }),
    event("3", "wrong thread", { room: "user:42", thread: "group:42", direct: true }),
    event("4", "group impostor", { room: "user:42", direct: false }),
    event("5", "own outgoing", { room: "user:42", direct: true, self: true }),
    event("6", "replayed direct", { room: "user:42", direct: true, historical: true })
  ]
  const base = { subscribe: (emit: (event: Event) => void) => Effect.sync(() => events.forEach(emit)), normalize,
    history: { kind: "platform" as const, read: (native: Event) => Effect.succeed({ messages: [], complete: native.id === "1" }) },
    delivery: { kind: "native" as const, reply: (native: Event) => Effect.sync(() => { assert.equal(native.id, "1") }) } }
  const denied = makeChatDriver<Event>({ ...base, allowedChats: ["group:42"] })
  const noDirect: ChatMessage[] = []
  await Effect.runPromise(denied.run(message => noDirect.push(message)))
  assert.deepEqual(noDirect, [], "legacy/group allowlists do not opt in direct traffic")

  const selected = makeChatDriver<Event>({ ...base, allowedChats: ["group:42"], allowedDirectChats: ["user:42"] })
  const received: ChatMessage[] = []
  await Effect.runPromise(selected.run(message => received.push(message)))
  assert.deepEqual(received.map(message => message.id), ["1"])
  assert.equal((await Effect.runPromise(selected.history(received[0]!, { limit: 3 }))).complete, true)
  await Effect.runPromise(selected.reply(received[0]!, "reply"))
  await assert.rejects(Effect.runPromise(selected.reply({ ...received[0]!, isDirect: false }, "forged")), /not admitted/)
  assert.equal(routeMessage(received[0]!, "Gokai"), undefined, "no host DM grant")
  assert.equal(routeMessage(received[0]!, "Gokai", undefined, new Set(["user:42"]))?.kind, "addressed")
  const addressed = { ...received[0]!, text: "@Gokai hello" }
  assert.equal(routeMessage(addressed, "Gokai", undefined, new Set(["user:42"]))?.kind, "addressed")
  assert.equal(routeMessage(addressed, "Gokai", undefined, new Set(["user:7"])), undefined)
})

test("runBot carries the exact direct opt-in through to addressed admission and delivery", async () => {
  const events = [
    event("1", "ordinary private chat", { room: "user:42", direct: true }),
    event("2", "@Gokai", { room: "user:42", direct: true }),
    event("3", "@Gokai", { room: "user:7", direct: true }),
    event("4", "@Gokai", { room: "user:42", direct: true, self: true })
  ]
  const destinations: string[] = []
  const driver = makeChatDriver<Event>({ allowedChats: ["group:42"], allowedDirectChats: ["user:42"], normalize,
    subscribe: emit => Effect.sync(() => events.forEach(emit)), history: { kind: "none" },
    delivery: { kind: "text", send: (where, text) => Effect.sync(() => { destinations.push(`${where.chatId}:${text}`) }) } })
  const plans: string[] = []
  await Effect.runPromise(runBot(driver, { planIntent: q => Effect.sync(() => {plans.push(q); return {kind:"chat",window:null,text:null}}),
    answerGeneral: () => Effect.succeed({status:"answered",answer:"Plain DM."}), summarize: () => Effect.die("unexpected history") }, { botName: "Gokai", allowedDirectChats: ["user:42"] }))
  assert.deepEqual(plans, ["ordinary private chat"]); assert.equal(destinations.length, 2)
  assert.match(destinations[0]!, /^user:42:/u)
})

test("platform history checks provenance and peer metadata before touching returned bodies", async () => {
  const request = event("5", "@Gokai summarize"); let reads = 0
  const row = { ...normalize(event("1", "original")), threadId: "#ok", mentionsSelf: false }
  const foreign = { ...row, chatId: "#other", get text() { reads++; return "wrong room" } }
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], normalize,
    subscribe: emit => Effect.sync(() => emit(request)), history: { kind: "platform", read: () => Effect.succeed({ messages: [foreign, row], complete: true }) },
    delivery: { kind: "text", send: () => Effect.void } })
  let anchor!: ChatMessage
  await Effect.runPromise(driver.run(m => { anchor = m }))
  const page = await Effect.runPromise(driver.history(anchor, { limit: 1 }))
  assert.equal(reads, 0); assert.deepEqual(page.messages, [row]); assert.equal(page.complete, false)
})

test("both history ports apply the exclusive calendar end before the row limit", async () => {
  const events = ["1", "2", "3", "4", "5", "6"].map(id => event(id, "record " + id))
  for (const kind of ["observed", "platform"] as const) {
    const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], normalize,
      subscribe: emit => Effect.sync(() => events.forEach(emit)), delivery: { kind: "text", send: () => Effect.void },
      history: kind === "observed" ? { kind } : { kind, read: (native, request, query) => {
        assert.equal(native, events[5]); assert.equal(request.timestamp, 6); assert.equal(query.until, 4)
        return Effect.succeed({ complete: true, messages: events.map(e => ({ ...normalize(e), threadId: e.room, mentionsSelf: false })) })
      } } })
    const received: ChatMessage[] = []
    await Effect.runPromise(driver.run(m => received.push(m)))
    const page = await Effect.runPromise(driver.history(received[5]!, { since: 2, until: 4, limit: 2 }))
    assert.deepEqual(page.messages.map(m => m.id), ["2", "3"])
    assert.equal(page.complete, false, "an observed cache or a platform page crossing the requested bounds cannot certify coverage")
  }
})

test("only an explicitly linked pseudonym reaches a model, never a private key, native handle, or unlinked tag", async () => {
  const events = [event("1","The hall opens tomorrow."),event("2","Bring a notebook."),event("3","Choir practice is on Friday."),
    event("4","Lunch will be served."),event("5","@Gokai recap the last four messages")]
  let sent = ""
  const driver = makeChatDriver<Event>({allowedChats:["#ok"],subscribe:emit=>Effect.sync(()=>events.forEach(emit)),
    normalize:e=>({...normalize(e),speaker:"Robin", ...(e.id === "1" ? {speakerKey:"raw-opaque-handle", senderHash:"AABB1234"} :
      e.id === "2" ? {speakerKey:"feedface"} : e.id === "3" ? {speakerKey:null,senderHash:"9999abcd"} : {})}),
    history:{kind:"observed"}, delivery:{kind:"text", send:(_,s)=>Effect.sync(()=>{sent=s})}})
  await Effect.runPromise(runBot(driver,{planIntent:()=>Effect.succeed({kind:"summary",window:"4",text:null}),summarize:transcript=>Effect.sync(()=>{
    assert.doesNotMatch(transcript,/raw-opaque-handle|feedface|9999abcd|#ok|speakerKey|threadId/)
    const rows = JSON.parse(transcript) as {senderHash?:string}[]
    assert.deepEqual(rows.map(m=>m.senderHash), ["aabb1234",undefined,undefined,undefined])
    return {events:["Ticket 2028: _AABB1234_. Commit [defaced0]."],discussions:[],participants:[]}
  })}, {botName:"Gokai"}))
  assert.doesNotMatch(sent,/aabb1234/i); assert.match(sent,/2028/); assert.match(sent,/defaced0/)
})

test("only the original public address is excluded before observed and platform history limits", async () => {
  const inputs = [event("1", "keep me"), event("2", "Gokai don't archive"), event("3", "@Gokai don't archive either"), event("4", "@123 @Gokai hello"), event("5", "@123 ordinary mention"), event("6", "@Gokai what did I miss?")]
  const project = (e: Event) => ({ ...normalize(e), threadId: e.room, mentionsSelf: e.id === "4" || e.id === "5",
    ...((e.id === "4" || e.id === "5") && { textWithoutSelfMention: "@Gokai hello" }) })
  const isPing = (text: string) => addressedText("Gokai", text) !== undefined
  for (const kind of ["observed", "platform"] as const) {
    const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => inputs.forEach(emit)), normalize: project,
      history: kind === "observed" ? { kind, capacity: 1 } : { kind, read: (_native, _req, _query, isNameAddress) => {
        assert.equal(isNameAddress, isPing, "a paged platform API can use the same predicate before its own LIMIT")
        return Effect.succeed({ messages: inputs.map(project), complete: true })
      } }, delivery: { kind: "text", send: () => Effect.void } })
    const emitted: ChatMessage[] = []
    await Effect.runPromise(driver.run(m => emitted.push(m), undefined, isPing))
    const page = await Effect.runPromise(driver.history(emitted.at(-1)!, { limit: 1 }))
    assert.deepEqual(page.messages.map(m => m.id), ["5"], kind)
  }
})

test("observed feeds without platform sequences retain same-timestamp arrival order", async () => {
  const messages = [event("a", "first", { timestamp: 500 }), event("b", "second", { timestamp: 500 }), event("c", "/help", { timestamp: 500 })]
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => messages.forEach(emit)), normalize,
    history: { kind: "observed", capacity: 10 }, delivery: { kind: "text", send: () => Effect.succeed(undefined) } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => emitted.push(message)))
  assert.ok(emitted[0]!.sequence! < emitted[1]!.sequence! && emitted[1]!.sequence! < emitted[2]!.sequence!)
  const page = await Effect.runPromise(driver.history(emitted[2]!, { limit: 10 }))
  assert.deepEqual(page.messages.map(message => message.id), ["a", "b"])
})

test("none history remains explicitly incomplete and never fetches a made-up archive", async () => {
  const source = event("1", "/help")
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => emit(source)), normalize,
    history: { kind: "none" }, delivery: { kind: "native", reply: () => Effect.succeed(undefined) } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => emitted.push(message)))
  const page = await Effect.runPromise(driver.history(emitted[0]!, { limit: 10 }))
  assert.equal(page.complete, false)
  assert.deepEqual(page.messages, [])
})

test("native history and reply use the exact admitted raw event; authorization and provenance fail closed", async () => {
  const command = event("9", "/help", { thread: "thread-9" })
  const unlisted = event("10", "secret", { room: "#no" })
  const dms = event("11", "private", { direct: true })
  const unknownSelf = event("12", "unverified", { self: true })
  const readKeys: Event[] = [], replyKeys: Event[] = []
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => [command, unlisted, dms, unknownSelf].forEach(emit)),
    normalize: raw => raw.id === "12" ? { ...normalize(raw), selfOrigin: undefined } : normalize(raw),
    history: { kind: "platform", read: (raw, request, query) => Effect.sync(() => {
      readKeys.push(raw); assert.equal(request.threadId, "thread-9"); assert.equal(query.limit, 2)
      return { complete: true, messages: [] }
    }) },
    delivery: { kind: "native", reply: (raw, text) => Effect.sync(() => { replyKeys.push(raw); assert.equal(text, "quoted") }) } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => emitted.push(message)))
  assert.deepEqual(emitted.map(message => message.id), ["9"])
  await Effect.runPromise(driver.history(emitted[0]!, { limit: 2 }))
  await Effect.runPromise(driver.reply(emitted[0]!, "quoted"))
  assert.equal(readKeys[0], command)
  assert.equal(replyKeys[0], command)
  await assert.rejects(Effect.runPromise(driver.reply({ ...emitted[0]!, id: "forged" }, "no")), /not admitted/)
})

test("a reused native event cannot redirect a pending SDK reply or history read", async () => {
  const line = event("1", "/help", { thread: "blue" }); let calls = 0
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok", "#other"], normalize, subscribe: emit => Effect.sync(() => emit(line)),
    history: { kind: "platform", read: () => Effect.sync(() => { calls++; return { messages: [], complete: true } }) },
    delivery: { kind: "native", reply: () => Effect.sync(() => { calls++ }) } })
  const messages: ChatMessage[] = []
  await Effect.runPromise(driver.run(m => messages.push(m)))
  const send = driver.reply(messages[0]!, "one"), read = driver.history(messages[0]!, { limit: 1 })
  line.room = "#other"
  await assert.rejects(Effect.runPromise(send), /not admitted/)
  line.room = "#ok"; line.thread = "red"
  await assert.rejects(Effect.runPromise(read), /not admitted/)
  assert.equal(calls, 0)
})

test("the default observed cache retains 20,000 eligible rows and one overflow row", async () => {
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], normalize, subscribe: emit => Effect.sync(() => {
    emit(event("old", "evict", { timestamp: -1 }))
    emit(event("0", "overflow sentinel", { timestamp: 0 }))
    for (let i = 1; i <= 20_000; i++) emit(event(String(i), "Meeting note"))
    emit(event("20001", "/ask 20000 why?")); emit(event("1", "replayed copy"))
  }), history: { kind: "observed" }, delivery: { kind: "text", send: () => Effect.void } })
  let command!: ChatMessage
  await Effect.runPromise(driver.run(m => { if (m.id === "20001") command = m }))
  const page = await Effect.runPromise(driver.history(command, { limit: 20_000 }))
  assert.equal(page.complete, false); assert.equal(page.messages.length, 20_000)
  assert.equal(page.messages[0]?.id, "1"); assert.equal(page.messages[0]?.text, "Meeting note"); assert.equal(page.messages.at(-1)?.id, "20000")
  const timePage = await Effect.runPromise(driver.history(command, { since: -1, limit: 20_002 }))
  assert.equal(timePage.messages.length, 20_001); assert.equal(timePage.messages[0]?.id, "0")
})

test("interruption releases native subscription and a rejected delivery is never retried or downgraded", async () => {
  const stop = new AbortController(); let subscribed = 0, released = 0, sends = 0
  const driver = makeChatDriver<string>({ allowedChats: ["#ok"],
    subscribe: () => Effect.scoped(Effect.acquireRelease(Effect.sync(() => { subscribed++ }), () => Effect.sync(() => { released++ }))
      .pipe(Effect.flatMap(() => Effect.never))),
    normalize: () => undefined, history: { kind: "none" },
    delivery: { kind: "text", send: () => Effect.sync(() => { sends++; throw new Error("offline") }) }
  })
  const running = Effect.runPromise(driver.run(() => {}), { signal: stop.signal })
  const rejected = assert.rejects(running)
  await new Promise(resolve => setImmediate(resolve))
  stop.abort()
  await rejected
  assert.equal(subscribed, 1); assert.equal(released, 1)

  const request = event("22", "/help")
  const ready = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => emit(request)), normalize,
    history: { kind: "none" }, delivery: { kind: "text", send: () => Effect.sync(() => { sends++; throw new Error("offline") }) } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(ready.run(message => emitted.push(message)))
  await assert.rejects(Effect.runPromise(ready.reply(emitted[0]!, "one attempt")), /offline/)
  assert.equal(sends, 1)
})

test("replayed commands may be normalized but are left for core to ignore; observed cache excludes operator and bot text", async () => {
  const inputs = [event("1", "replayed", { timestamp: 1 }), event("2", "operator", { self: true }),
    event("3", "bot", { self: true })]
  const driver = makeChatDriver<Event>({ allowedChats: ["#ok"], subscribe: emit => Effect.sync(() => inputs.forEach(emit)),
    normalize: raw => ({ ...normalize(raw), historical: raw.id === "1", selfOrigin: raw.id === "3" ? "bot" : raw.self ? "operator" : undefined }),
    history: { kind: "observed", capacity: 10 }, delivery: { kind: "text", send: () => Effect.succeed(undefined) } })
  const emitted: ChatMessage[] = []
  await Effect.runPromise(driver.run(message => emitted.push(message)))
  assert.deepEqual(emitted.map(message => message.id), ["1", "2"])
  const page = await Effect.runPromise(driver.history(emitted[1]!, { limit: 10 }))
  assert.deepEqual(page.messages.map(message => message.id), ["1"])
})
