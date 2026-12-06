// An offline check, not an importer. No live driver, model transport, normal profile or disk archive.
import { open } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isJidGroup, proto } from "@whiskeysockets/baileys"
import { Effect } from "effect"
import { MAX_MESSAGES, runBot, type ChatMessage, type SummaryProvider } from "../src/core/bot.js"
import { makeChatDriver } from "../src/core/driver.js"
import { makeWhatsAppParser } from "../src/adapters/msgplatforms/whatsapp/messages.js"
import { addressedText } from "../src/core/interaction/bot-name.js"
import { messageBody, isControlText } from "../src/core/message.js"

const invalid = () => new Error("Expected one bounded single-group native NDJSON capture.")
const room = "fixture-room", thread = "fixture-thread", member = "Fixture member"
const botName = "ReplayBot", answer = "Offline fixture summary."

function decode(line: string) {
  // JSON and decoder errors can quote parts of a private recording.
  try {
    const encoded: unknown = JSON.parse(line).originalWebMessageInfoBase64
    if (typeof encoded !== "string" || !encoded || encoded.length > 4 * 1024 * 1024) throw invalid()
    return proto.WebMessageInfo.decode(Buffer.from(encoded, "base64"))
  } catch { throw invalid() }
}

async function project(file: string, publicName: string) {
  const fd = await open(file, "r")
  let contents: string
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw invalid()
    contents = await fd.readFile("utf8")
  } finally { await fd.close() }
  const lines = contents.trim().split("\n")
  if (lines.length > MAX_MESSAGES || !lines[0]) throw invalid()

  let group: string | undefined, selfExcluded = 0, unreadablePeer = 0, interactions = 0
  const seen = new Set<string>()
  const rows: { time: number; interaction: boolean }[] = []
  // Synthetic replay-only identity: never read or infer a real account from the capture.
  const parse = makeWhatsAppParser({ id: "9000@s.whatsapp.net", lid: "9000@lid" }, true)
  for (const line of lines) {
    const native = decode(line), key = native.key
    const chat = key?.remoteJid, id = key?.id
    if (!key || !id || !chat || !isJidGroup(chat) || (group && group !== chat)) throw invalid()
    group = chat
    if (seen.has(id)) continue
    seen.add(id)
    if (key.fromMe) { selfExcluded++; continue }
    // A cold replay has no proven outgoing IDs. Do not recover private account metadata or use quote previews.
    const msg = parse({ ...native, key })
    if (!msg) { unreadablePeer++; continue }
    const interaction = isControlText(messageBody(msg)) || addressedText(publicName, msg.text) !== undefined
    if (interaction) interactions++
    rows.push({ time: msg.timestamp, interaction })
  }
  // Preserve order and eligibility, never the original bodies, names, dates or routing keys.
  const messages: ChatMessage[] = rows.sort((a, b) => a.time - b.time).map((r, i) => ({
    chatId: room, threadId: thread, id: "archive-" + i, timestamp: 1000 + i, speaker: member,
    text: r.interaction ? "@ReplayBot archived request" : "Archived original " + i,
    historical: true, fromSelf: false, isDirect: false, mentionsSelf: false
  }))
  return { messages, captureRows: lines.length, distinctNative: seen.size, selfExcluded, unreadablePeer, interactions }
}

export async function replayCapture(file: string, publicName = "Gokai") {
  const { messages, ...coverage } = await project(file, publicName)
  const eligible = messages.length - coverage.interactions
  const question = "Catch me up on the available messages."
  const request: ChatMessage = {
    chatId: room, threadId: thread, speaker: "Test requester", id: "synthetic-request", timestamp: 1001 + messages.length,
    text: `@${botName} ${question}`, historical: false, isDirect: false, fromSelf: false, mentionsSelf: false
  }

  let plans = 0, reads = 0, deliveries = 0, maps = 0
  const checked = new Set<string>()
  const driver = makeChatDriver<ChatMessage>({
    allowedChats: [room], subscribe: emit => Effect.sync(() => [...messages, request].forEach(emit)), normalize: r => r,
    history: { kind: "observed" },
    formatSummary: report => {
      if (report.included !== eligible || report.window.kind !== "count" || report.window.requestedCount !== MAX_MESSAGES ||
          report.coverage.complete || (eligible ? report.summary?.events[0] !== answer : report.summary !== null)) throw invalid()
      return "Checked replay"
    },
    delivery: { kind: "text", send: (where, text) => Effect.sync(() => {
      if (where.chatId !== room || where.threadId !== thread || text !== "Checked replay") throw new Error("Invalid replay delivery")
      deliveries++
    }) }
  })
  const summary = { participants: [], events: [answer], discussions: [] }
  const fixture: SummaryProvider = {
    planIntent: utterance => Effect.sync(() => {
      if (utterance !== question) throw new Error("Unexpected historical request")
      plans++
      return { kind: "summary" as const, window: String(MAX_MESSAGES), text: null }
    }),
    summarize: input => Effect.sync(() => {
      maps++
      for (const row of JSON.parse(input) as { text: string; speaker: string }[]) {
        if (!/^Archived original \d+$/u.test(row.text) || row.speaker !== member || checked.has(row.text)) throw new Error("Unexpected projection")
        checked.add(row.text)
      }
      return summary
    }),
    merge: () => Effect.succeed(summary)
  }
  await Effect.runPromise(runBot({ ...driver, history: (r, q) => {
    reads++
    return driver.history(r, q)
  } }, fixture, { botName }))
  if (plans !== 1 || reads !== 1 || deliveries !== 1 || checked.size !== eligible) throw new Error("Offline replay coverage mismatch.")
  return { ...coverage, eligibleReplayed: eligible, checked: checked.size, plans, historyReads: reads, summaryMaps: maps, localDeliveries: deliveries }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw invalid()
    console.log(JSON.stringify(await replayCapture(process.argv[2]!)))
  } catch {
    console.error("Offline replay failed. Supply a single-group native NDJSON capture; no records were printed.")
    process.exitCode = 1
  }
}
