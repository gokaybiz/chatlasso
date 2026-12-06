import { randomBytes } from "node:crypto"
import { Effect } from "effect"
import type { ChatDriver } from "../../../core/bot.js"
import { makeChatDriver } from "../../../core/driver.js"
import { allowedGroups, credentials } from "./config.js"
import { sendReply } from "./delivery.js"
import { authorId, parseTelegram } from "./messages.js"
import type { RawUpdate, Send, ServeTelegram } from "./native.js"
import { serveTeleproto } from "./teleproto.js"

interface Receipt { readonly update: RawUpdate; readonly account: string; readonly send: Send }
const closed = () => Effect.fail(new Error("Telegram request has no active listener."))
// These validators throw fixed configuration messages, never the supplied value.
const setting = <A>(read: () => A) => Effect.try({ try: read, catch: e => e instanceof Error ? e : new Error("Invalid Telegram configuration.") })

export function makeTelegramDriver(env: NodeJS.ProcessEnv = process.env, serve: ServeTelegram = serveTeleproto): ChatDriver {
  let current: ChatDriver | undefined, running = false
  const exclusive = (program: Effect.Effect<void, Error>) => Effect.suspend(() => {
    if (running) return Effect.fail(new Error("This Telegram driver already has a listener."))
    running = true
    return program.pipe(Effect.ensuring(Effect.sync(() => { current = undefined; running = false })))
  })
  return {
    providesReplyIds: true,
    listenOnly: onConnected => exclusive(Effect.gen(function*() {
      const auth = yield* setting(() => credentials(env))
      yield* serve(auth, { ready: () => onConnected() })
    })),
    run: (emit, tracked, addressed) => exclusive(Effect.gen(function*() {
      const auth = yield* setting(() => credentials(env))
      const grants = yield* setting(() => allowedGroups(env.TELEGRAM_ALLOWED_GROUPS))
      const secret = randomBytes(32)
      let account: string | undefined
      // A fresh portable driver per run: history, opaque handles and pseudonyms cannot outlive this login.
      const driver = makeChatDriver<Receipt>({
        allowedChats: [...grants.keys()], history: { kind: "observed" },
        subscribe: receive => serve(auth, {
          ready: id => { if (id === auth.botId) account = id },
          receive: (update, send) => { if (current === driver && account) receive({ update, send, account }) }
        }),
        normalize: receipt => parseTelegram(receipt.update, receipt.account, grants, secret),
        memoryIdentity: receipt => {
          const author = authorId(receipt.update.message)
          return author ? { namespace: `telegram:bot:${receipt.account}`, author: `user:${author}` } : undefined
        },
        delivery: { kind: "native", providesReplyIds: true,
          reply: (receipt, text, target, onId) => sendReply(receipt.update.message!, receipt.send, text, target, onId) }
      })
      current = driver
      yield* driver.run(emit, tracked, addressed)
    })),
    history: (request, query) => Effect.suspend(() => current?.history(request, query) ?? closed()),
    reply: (request, text, onId) => Effect.suspend(() => current?.reply(request, text, onId) ?? closed()),
    memoryIdentity: request => current?.memoryIdentity?.(request)
  }
}

// CHAT_DRIVER_MODULE expects a default ChatDriver. Importing it never reads secrets, loads the SDK or connects.
export default makeTelegramDriver()
