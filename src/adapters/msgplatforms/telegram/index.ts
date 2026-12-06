import { randomBytes } from "node:crypto"
import { Effect } from "effect"
import type { ChatDriver } from "../../../core/bot.js"
import type { ChatChoice, ChatInventory, ChatSelection } from "../../../core/ports/chat-selection.js"
import { makeChatDriver } from "../../../core/driver.js"
import { allowedGroups, credentials, humanId, selectionGrants, type Credentials } from "./config.js"
import { privateAuthPrompts } from "./auth.js"
import { sendReply } from "./delivery.js"
import { authorId, longId, parseTelegram, userPeerId } from "./messages.js"
import type { RawUpdate, Send, ServeTelegram, TelegramClient } from "./native.js"
import { loginTelegramAccount, makeTeleprotoTransport, serveTeleproto, withTelegramClient, type CreateTelegramClient } from "./transport.js"
import { readTelegramProfile, saveTelegramProfile, telegramProfileExists, type TelegramProfile } from "./profile.js"
import type { UserAuthParams } from "teleproto/client/methods/auth.js"

interface Receipt { readonly update: RawUpdate; readonly account: string; readonly send: Send }
const closed = () => Effect.fail(new Error("Telegram request has no active listener."))
type Chats = readonly { readonly id: string; readonly name: string }[]
const setupPrompt = (signal: AbortSignal) => privateAuthPrompts(signal)

export function makeTelegramDriver(env: NodeJS.ProcessEnv = process.env, suppliedServe?: ServeTelegram,
  createClient?: CreateTelegramClient, prompts: (signal: AbortSignal) => UserAuthParams = setupPrompt, selection?: ChatSelection): ChatDriver {
  const selected = selection && selectionGrants(selection)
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

  const inventory: Effect.Effect<ChatInventory, Error> = exclusive(Effect.gen(function*() {
    if (!clientFactory && serve === serveTeleproto && !process.stdout.isTTY) return yield* Effect.fail(new Error("Run Telegram chat listing in a private interactive terminal, not a redirected log."))
    const auth = yield* credentialsEffect()
    const profile = yield* loadProfile()
    return yield* accountSession(auth, profile, async client => {
      const chats = new Map<string, ChatChoice>()
      for await (const dialog of client.iterDialogs({ ignoreMigrated: true })) {
        const entity = dialog.entity
        if (!entity || entity.left === true || entity.deactivated === true || entity.deleted === true || entity.migratedTo) continue
        let id: string | undefined, kind: ChatChoice["kind"] = "group", name = ""
        if (entity.className === "Chat") {
          const raw = longId(entity.id); if (raw) id = `chat:${raw}`
          name = entity.title ?? "(group without a title)"
        } else if (entity.className === "Channel" && entity.megagroup === true && entity.broadcast !== true) {
          const raw = longId(entity.id); if (raw) id = `supergroup:${raw}`
          name = entity.title ?? "(group without a title)"
        } else if (entity.className === "User" && !entity.bot && !entity.self && !entity.support) {
          const raw = longId(entity.id); if (raw && humanId(raw) && raw !== profile.accountId) id = `user:${raw}`
          kind = "direct"
          name = [entity.firstName, entity.lastName].filter((part): part is string => typeof part === "string").join(" ") || "(private chat)"
        }
        if (!id || chats.has(id)) continue
        chats.set(id, { id, kind, name: name.replace(/[\p{C}]/gu, "").trim().slice(0, 100) || "(untitled)" })
      }
      return { account: `telegram:user:${profile.accountId}`, groupAuthor: { hint: "Enter the authorized numeric sender IDs, separated by commas.", accepts: humanId }, chats: [...chats.values()].sort((a, b) => a.id.localeCompare(b.id)) }
    })
  }))
  const listChats: Effect.Effect<Chats, Error> = inventory.pipe(Effect.map(value => value.chats.filter(chat => chat.kind === "group").map(({ id, name }) => ({ id, name }))))

  return {
    providesReplyIds: true,
    setup,
    listChats,
    discoverChats: inventory,
    withSelection: chosen => makeTelegramDriver(env, suppliedServe, createClient, prompts, chosen),
    listenOnly: onConnected => exclusive(Effect.gen(function*() {
      const auth = yield* credentialsEffect()
      const profile = yield* loadProfile()
      if (selected && selected.account !== `telegram:user:${profile.accountId}`) return yield* Effect.fail(new Error("Telegram selection belongs to a different account."))
      if (selected && !selected.groups.size && !selected.directs.size) return yield* Effect.fail(new Error("An explicit list of allowed conversations is required"))
      yield* serve(auth, profile, { ready: id => {
        if (id !== profile.accountId) throw new Error("Telegram account changed after selection.")
        onConnected()
      } })
    })),
    run: (emit, tracked, addressed) => exclusive(Effect.gen(function*() {
      const auth = yield* credentialsEffect()
      const profile = yield* loadProfile()
      if (selected && selected.account !== `telegram:user:${profile.accountId}`) return yield* Effect.fail(new Error("Telegram selection belongs to a different account."))
      const grants = selected?.groups ?? (yield* allowedGroups(env.TELEGRAM_ALLOWED_GROUPS))
      const directChats = selected?.directs ?? new Set<string>()
      const secret = randomBytes(32)
      let account: string | undefined
      const driver = makeChatDriver<Receipt>({
        allowedChats: [...grants.keys()], allowedDirectChats: [...directChats], history: { kind: "observed" },
        subscribe: receive => serve(auth, profile, {
          ready: id => {
            if (id !== profile.accountId) throw new Error("Telegram account changed after selection.")
            account = id
          },
          receive: (update, send) => { if (current === driver && account) receive({ update, send, account }) }
        }),
        normalize: receipt => parseTelegram(receipt.update, receipt.account, grants, secret, directChats),
        memoryIdentity: receipt => {
          const author = authorId(receipt.update.message) ?? userPeerId(receipt.update.message?.peerId)?.slice(5)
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
