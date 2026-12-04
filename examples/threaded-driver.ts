// Offline rich-capability profile: synthetic platform history and exact native reply receipts.
import { Effect } from "effect"
import { makeChatDriver } from "../src/core/driver.js"

const room = "server/channel-7"
const records = [
  { id: "history-1", room, thread: "thread-42", timestamp: 1_000, speaker: "Lee", text: "The launch is Friday.", command: false },
  { id: "request-1", room, thread: "thread-42", timestamp: 2_000, speaker: "Member", text: "@Gokai summarize the last message", command: true }
]
export default makeChatDriver<(typeof records)[number]>({
  allowedChats: [room],
  subscribe: emit => Effect.sync(() => records.slice(1).forEach(emit)),
  normalize: event => ({ chatId: event.room, threadId: event.thread, id: event.id, timestamp: event.timestamp,
    speaker: event.speaker, text: event.text, isDirect: false, fromSelf: false, historical: false }),
  history: { kind: "platform", read: (_native, request, query) => Effect.succeed({
    complete: true, messages: records.filter(event => !event.command && event.room === request.chatId &&
      event.thread === request.threadId && event.timestamp < request.timestamp && event.timestamp >= (query.since ?? -Infinity))
      .slice(-query.limit).map(event => ({ chatId: event.room, threadId: event.thread, id: event.id,
        timestamp: event.timestamp, speaker: event.speaker, text: event.text, isDirect: false,
        fromSelf: false, historical: true, mentionsSelf: false }))
  }) },
  delivery: { kind: "native", reply: (native, text, request) => Effect.sync(() => console.log(`native reply to ${request.chatId}/${request.threadId}#${native.id}:\n${text}`)) }
})
