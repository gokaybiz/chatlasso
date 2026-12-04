// Offline IRC-like example: no SDK, server history, threads, or native quote handles.
import { Effect } from "effect"
import { makeChatDriver } from "../src/core/driver.js"

const channel = "#release"
const events = [
  ":Lea!member PRIVMSG #release :Friday works if tests pass.",
  ":Sam!member PRIVMSG #release :I will finish the test run today.",
  ":Lea!member PRIVMSG #release :@Gokai summarize the last two messages"
]

export default makeChatDriver<{ line: string; sequence: number }>({
  allowedChats: [channel],
  subscribe: emit => Effect.sync(() => events.forEach((line, i) => emit({ line, sequence: i + 1 }))),
  normalize: ({ line, sequence }) => {
    const match = /^:([^!]+)!\S+ PRIVMSG (\S+) :(.*)$/u.exec(line)
    if (!match) return
    const target = match[2]!
    return { chatId: target, id: String(sequence), timestamp: 1_000 + sequence, speaker: match[1]!, text: match[3]!,
      fromSelf: false, isDirect: !target.startsWith("#"), historical: false }
  },
  history: { kind: "observed" },
  delivery: { kind: "text", send: ({ chatId }, text) => Effect.sync(() => console.log(`send to ${chatId}:\n${text}`)) }
})
