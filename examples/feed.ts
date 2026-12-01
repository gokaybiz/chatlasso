// A finite, in-memory chat driver. No platform SDK or Codex login needed for the demo.
import { Effect } from "effect"
import { pathToFileURL } from "node:url"
import { runBot, type ChatDriver, type ChatMessage, type SummaryProvider } from "../src/core.js"
import { makeCodexProvider } from "../src/codex.js"

const record = (id: string, speaker: string, text: string, second: number): ChatMessage => ({
  chatId: "engineering", threadId: "release", id, speaker, text,
  timestamp: Date.UTC(2025, 2, 31, 12, 0, second),
  isDirect: false, fromSelf: false, historical: false, mentionsSelf: false
})
const messages: ChatMessage[] = [
  record("1", "Lea", "Can we ship Friday?", 1),
  record("2", "Sam", "Friday works if the tests pass.", 2),
  { ...record("3", "Lea", "@bot /summarize 50", 3), mentionsSelf: true, commandText: "/summarize 50" }
]
const driver: ChatDriver = {
  run: (emit) => Effect.sync(() => messages.forEach(emit)),
  history: (request, { limit, since = -Infinity }) => Effect.succeed({ complete: true, messages: messages.filter(m =>
    m.chatId === request.chatId && m.threadId === request.threadId && !m.fromSelf &&
    m.timestamp >= since && m.timestamp < request.timestamp
  ).slice(-limit) }),
  reply: (request, text) => Effect.sync(() => console.log(`reply to ${request.chatId}/${request.threadId}#${request.id}:\n${text}`))
}
const fixture: SummaryProvider = { summarize: () => Effect.succeed({
  participants: [{ speaker: "Lea", contributions: ["Proposed a Friday release"] }, { speaker: "Sam", contributions: ["Agreed if tests pass"] }],
  events: [], discussions: [{ topic: "Release date", points: ["Friday release", "Test results"], agreement: "Friday if tests pass", disagreementOrUncertainty: "Test results are not known" }]
}) }
export default driver

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await Effect.runPromise(runBot(driver, process.argv.includes("--codex") ? makeCodexProvider() : fixture))
}
