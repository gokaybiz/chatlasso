// A finite, in-memory chat driver. No platform SDK or Codex login needed for the demo.
import { Effect } from "effect"
import { pathToFileURL } from "node:url"
import { runBot, type ChatDriver, type ChatMessage } from "../src/core.js"
import fixture from "./fixture-provider.js"
import { makeCodexProvider } from "../src/codex.js"

const record = (id: string, speaker: string, text: string, second: number): ChatMessage => ({
  chatId: "engineering", threadId: "release", id, speaker, text,
  timestamp: Date.UTC(2025, 2, 31, 12, 0, second),
  isDirect: false, fromSelf: false, historical: false, mentionsSelf: false
})
const messages: ChatMessage[] = [
  record("1", "Lea", "Can we ship Friday?", 1),
  record("2", "Sam", "Friday works if the tests pass.", 2),
  record("3", "Lea", "/summarize 50", 3)
]
// Real drivers must filter against the operator's group list before storing or emitting any message.
const allowedGroups = new Set(["engineering"])
const driver: ChatDriver = {
  run: (emit) => Effect.sync(() => messages.filter(m => !m.isDirect && allowedGroups.has(m.chatId)).forEach(emit)),
  history: (request, { limit, since = -Infinity }) => Effect.succeed({ complete: true, messages: messages.filter(m =>
    m.chatId === request.chatId && m.threadId === request.threadId && !m.fromSelf &&
    m.timestamp >= since && m.timestamp < request.timestamp
  ).slice(-limit) }),
  reply: (request, text) => Effect.sync(() => console.log(`reply to ${request.chatId}/${request.threadId}#${request.id}:\n${text}`))
}
export default driver

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await Effect.runPromise(runBot(driver, process.argv.includes("--codex") ? makeCodexProvider() : fixture))
}
