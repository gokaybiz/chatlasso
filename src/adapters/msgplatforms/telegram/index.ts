import { randomBytes } from "node:crypto"
import { Effect } from "effect"
import type { ChatDriver } from "../../../core/bot.js"
import { makeChatDriver } from "../../../core/driver.js"
import { allowedGroups, credentials, type Credentials } from "./config.js"
import { privateAuthPrompts } from "./auth.js"
import { sendReply } from "./delivery.js"
import { authorId, longId, parseTelegram } from "./messages.js"
import type { RawUpdate, Send, ServeTelegram, TelegramClient } from "./native.js"
import { loginTelegramAccount, makeTeleprotoTransport, serveTeleproto, withTelegramClient, type CreateTelegramClient } from "./transport.js"
import { readTelegramProfile, saveTelegramProfile, telegramProfileExists, type TelegramProfile } from "./profile.js"
import type { UserAuthParams } from "teleproto/client/methods/auth.js"

interface Receipt { readonly update: RawUpdate; readonly account: string; readonly send: Send }
const closed = () => Effect.fail(new Error("Telegram request has no active listener."))
type Chats = readonly { readonly id: string; readonly name: string }[]
const setupPrompt = (signal: AbortSignal) => privateAuthPrompts(signal)

export function makeTelegramDriver(env: NodeJS.ProcessEnv = process.env, suppliedServe?: ServeTelegram,
  createClient?: CreateTelegramClient, prompts: (signal: AbortSignal) => UserAuthParams = setupPrompt): ChatDriver {
  const serve = suppliedServe ?? (createClient ? makeTeleprotoTransport(createClient) : serveTeleproto)
  let current: ChatDriver | undefined, running = false
  const exclusive = <A>(program: Effect.Effect<A, Error>) => Effect.suspend(() => {
    if (running) return Effect.fail(new Error("This Telegram driver already has a listener."))
    running = true
    return program.pipe(Effect.ensuring(Effect.sync(() => { current = undefined; running = false })))
  })
  const clientFactory = createClient
  const stateDir = env.CHAT_SUMMARIZER_STATE_DIR
  const loadProfile = () => Effect.tryPromise({ try: () => readTelegramProfile(stateDir), catch: e => e instanceof Error ? e : new Error("Telegram account profile is invalid.") })
  const credentialsEffect = () => credentials(env)
  const accountSession = <A>(auth: Credentials, profile: TelegramProfile, operation: (client: TelegramClient, account: string) => Promise<A> | A) => withTelegramClient(auth, profile, operation, clientFactory)

  const setup = exclusive(Effect.gen(function*() {
    const auth = yield* credentialsEffect()
    const profileExists = yield* Effect.tryPromise({ try: () => telegramProfileExists(stateDir), catch: () => new Error("Telegram account profile is invalid.") })
    const profile = profileExists ? yield* loadProfile() : undefined
    if (profile) {
      yield* accountSession(auth, profile, () => undefined)
      return
    }
    const linked = yield* loginTelegramAccount(auth, prompts, clientFactory)
    yield* Effect.tryPromise({ try: () => saveTelegramProfile(stateDir, linked), catch: error => error instanceof Error ? error : new Error("Telegram account profile could not be saved securely.") })
  }))

  const listChats: Effect.Effect<Chats, Error> = exclusive(Effect.gen(function*() {
    // The exported CLI driver must not reveal private group metadata in redirected logs.
    if (!clientFactory && serve === serveTeleproto && !process.stdout.isTTY) return yield* Effect.fail(new Error("Run Telegram chat listing in a private interactive terminal, not a redirected log."))
    const auth = yield* credentialsEffect()
    const profile = yield* loadProfile()
    return yield* accountSession(auth, profile, async client => {
      const chats = new Map<string, { id: string; name: string }>()
      for await (const dialog of client.iterDialogs({ ignoreMigrated: true })) {
        const entity = dialog.entity
        if (!entity || entity.left === true || entity.deactivated === true) continue
        let id: string | undefined
        if (entity.className === "Chat") {
          const raw = longId(entity.id)
          if (raw && /^[1-9]\d{0,18}$/u.test(raw)) id = `chat:${raw}`
        } else if (entity.className === "Channel" && entity.megagroup === true && entity.broadcast !== true) {
          const raw = longId(entity.id)
          if (raw && /^[1-9]\d{0,18}$/u.test(raw)) id = `supergroup:${raw}`
        }
        if (!id || chats.has(id)) continue
        const title = entity.title
        const name = typeof title === "string" && title.trim() ? title.replace(/[\p{C}]/gu, "").trim().slice(0, 100) : "(group without a title)"
        chats.set(id, { id, name })
      }
      return [...chats.values()].sort((a, b) => a.id.localeCompare(b.id))
    })
  }))

  return {
    providesReplyIds: true,
    setup,
    listChats,
    listenOnly: onConnected => exclusive(Effect.gen(function*() {
      const auth = yield* credentialsEffect()
      const profile = yield* loadProfile()
      yield* serve(auth, profile, { ready: () => onConnected() })
    })),
    run: (emit, tracked, addressed) => exclusive(Effect.gen(function*() {
      const auth = yield* credentialsEffect()
      const grants = yield* allowedGroups(env.TELEGRAM_ALLOWED_GROUPS)
      const profile = yield* loadProfile()
      const secret = randomBytes(32)
      let account: string | undefined
      const driver = makeChatDriver<Receipt>({
        allowedChats: [...grants.keys()], history: { kind: "observed" },
        subscribe: receive => serve(auth, profile, {
          ready: id => { if (id === profile.accountId) account = id },
          receive: (update, send) => { if (current === driver && account) receive({ update, send, account }) }
        }),
        normalize: receipt => parseTelegram(receipt.update, receipt.account, grants, secret),
        memoryIdentity: receipt => {
          const author = authorId(receipt.update.message)
          return author ? { namespace: `telegram:user:${receipt.account}`, author: `user:${author}` } : undefined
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
