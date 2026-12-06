// A finite, protocol-free feed. All three raw events and the model are fixtures.
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import { runBot, type ChatDriver } from "../src/core/bot.js"
import { makeChatDriver } from "../src/core/driver.js"

const events = [
  { id: "1", author: "Lea", body: "Can we ship Friday?", second: 1 },
  { id: "2", author: "Sam", body: "Friday works if the tests pass.", second: 2 },
  { id: "3", author: "Lea", body: "@Gokai catch me up on the last two messages about the release", second: 3 }
]
const feed = makeChatDriver<(typeof events)[number]>({
  allowedChats: ["engineering"],
  subscribe: emit => Effect.sync(() => events.forEach(emit)),
  normalize: event => ({
    chatId: "engineering", threadId: "release", id: event.id, text: event.body, speaker: event.author,
    timestamp: Date.UTC(2025, 2, 31, 12, 0, event.second), isDirect: false, fromSelf: false, historical: false
  }),
  history: { kind: "observed" },
  delivery: { kind: "native", reply: (event, text, request) =>
    Effect.sync(() => console.log(`reply to ${request.chatId}/${request.threadId}#${event.id}:\n${text}`)) }
})
const driver: ChatDriver = {
  ...feed,
  discoverChats: Effect.succeed({ account: "example:feed", chats: [{ kind: "group", id: "engineering", name: "Engineering" }] }),
  withSelection: ({ account, chats }) => {
    if (account !== "example:feed" || chats.length !== 1 || chats[0]?.kind !== "group" || chats[0].id !== "engineering" || chats[0].authors !== undefined)
      throw new Error("The demo supports only its synthetic engineering conversation.")
    return feed
  }
}
export default driver

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { default: fixture } = await import("./fixture-model.js")
  await Effect.runPromise(runBot(driver, fixture, { botName: "Gokai" }))
}
