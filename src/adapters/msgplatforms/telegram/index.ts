import { Effect } from "effect"
import type { ChatDriver } from "../../../core/bot.js"
import type { ChatChoice, ChatInventory, ChatSelection } from "../../../core/ports/chat-selection.js"
import { makeChatDriver } from "../../../core/driver.js"
import { credentials, humanId, selectionGrants, type Credentials } from "./config.js"
import { privateAuthPrompts } from "./auth.js"
import { TelegramOwnedReplies } from "./owned-replies.js"
import type { NativeEditOps } from "./native.js"
import { longId, parseTelegram, peerAuthor, telegramHeader } from "./messages.js"
import { readTelegramHistory, TelegramHistory } from "./history.js"
import type { HistoryReader, NativeMessage, RawUpdate, Send, ServeTelegram, TelegramClient } from "./native.js"
import { loginTelegramAccount, makeTeleprotoTransport, serveTeleproto, withTelegramClient, type CreateTelegramClient } from "./transport.js"
import { readTelegramProfile, saveTelegramProfile, telegramProfile, telegramProfileExists, type TelegramProfile } from "./profile.js"
import type { UserAuthParams } from "teleproto/client/methods/auth.js"
import { TelegramLiveEdits } from "./live-edits.js"
import type { ChatMessage } from "../../../core/message.js"

interface Receipt { readonly update: RawUpdate; readonly message: ChatMessage; readonly author: string; readonly send: Send; readonly typing?: (peer: import("./native.js").Peer, topMsgId?: number) => Promise<void>; readonly history?: HistoryReader; readonly ops?: NativeEditOps }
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
        if (!entity || entity.left === true || entity.deactivated === true || entity.deleted === true || entity.noforwards || entity.migratedTo) continue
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
      return { account: `telegram:user:${profile.accountId}`, allChats: true as const, groupAuthor: { hint: "Enter the authorized numeric sender IDs, separated by commas.", accepts: humanId }, chats: [...chats.values()].sort((a, b) => a.id.localeCompare(b.id)) }
    })
  }))
  const listenerSession = Effect.gen(function*() {
    if (!selected || (selected.groups !== "*" && !selected.groups.size && !selected.directs.size))
      return yield* Effect.fail(new Error("An explicit list of allowed conversations is required. Run --list-chats."))
    const auth = yield* credentialsEffect(), profile = yield* loadProfile()
    if (selected.account !== `telegram:user:${profile.accountId}`)
      return yield* Effect.fail(new Error("Telegram selection belongs to a different account."))
    return { auth, profile, grants: selected.groups, directChats: selected.directs }
  })
  const listChats: Effect.Effect<Chats, Error> = inventory.pipe(Effect.map(value => value.chats.filter(chat => chat.kind === "group").map(({ id, name }) => ({ id, name }))))

  return {
    providesReplyIds: true,
    setup,
    listChats,
    discoverChats: inventory,
    withSelection: chosen => makeTelegramDriver(env, suppliedServe, createClient, prompts, chosen),
    listenOnly: onConnected => exclusive(Effect.gen(function*() {
      const { auth, profile } = yield* listenerSession
      yield* serve(auth, profile, { ready: id => {
        if (id !== profile.accountId) throw new Error("Telegram account changed after selection.")
        onConnected()
      } })
    })),
    run: (emit, tracked, addressed) => exclusive(Effect.gen(function*() {
      const { auth, profile, grants, directChats } = yield* listenerSession
      let archive: TelegramHistory | undefined
      const account = profile.accountId, session = new AbortController(), edits = new TelegramLiveEdits(), ownedReplies = new TelegramOwnedReplies()
      const parse = (update: RawUpdate, allowEdited = false) => archive && parseTelegram(update, account, grants, archive.pseudonymKey, directChats, allowEdited)
      const historical = (native: NativeMessage) => parse({ className: native.peerId?.className === "PeerChannel" ? "UpdateNewChannelMessage" : "UpdateNewMessage",
        missed: false, message: native })
      const receiptOpen = (r: Receipt) => archive !== undefined && !session.signal.aborted && !r.history?.lifetime.aborted &&
        r.update.message !== undefined && peerAuthor(r.update.message) === r.author
      const snapshot = (r: Receipt) => {
        if (!receiptOpen(r) || !archive) return
        const header = telegramHeader(r.update, account, grants, archive.pseudonymKey, directChats, !!r.message.revision)
        const source = r.message
        if (!header || header.chatId !== source.chatId || header.threadId !== source.threadId || header.id !== source.id ||
            header.timestamp !== source.timestamp || header.sequence !== source.sequence || header.replyToId !== source.replyToId ||
            header.isDirect !== source.isDirect || header.speakerKey !== source.speakerKey) return
        if (source.revision && (r.update.pts !== source.revision.sequence || r.update.message!.editDate! * 1000 !== source.revision.editedAt)) return
        if (source.revision && source.text === "") return source // Protected content stays unopened.
        const actual = parse(r.update, !!source.revision)
        return actual?.text === source.text ? source : undefined
      }
      const live = (r: Receipt) => snapshot(r) !== undefined && edits.isCurrent(r.message)
      const replyContext = (r: Receipt, target: ChatMessage) => ({
        native: r.update.message!, message: target, author: r.author, account, ops: r.ops, send: r.send,
        current: () => live(r), snapshot: () => snapshot(r) !== undefined, beginReply: () => edits.beginReply(r.message),
        markSent: (m: ChatMessage, id: number) => {
          if (!archive) throw new Error("Telegram archive is closed.")
          archive.markSent(m, String(id))
        }
      })
      const driver = makeChatDriver<Receipt>({
        allowedChats: grants === "*" ? ["*"] : [...grants.keys()], allowedDirectChats: directChats === "*" ? ["*"] : [...directChats],
        subscribe: receive => serve(auth, profile, {
          ready: id => {
            if (id !== account || archive) throw new Error("Telegram account changed after selection.")
            archive = new TelegramHistory(telegramProfile(stateDir).accountDir, account, addressed)
          },
          receive: (update, send, history, nativeEditOps, typing) => {
            if (current !== driver || !archive || session.signal.aborted || history?.lifetime.aborted) return
            const author = update.message && peerAuthor(update.message)
            if (!author) return
            if (update.className === "UpdateEditMessage" || update.className === "UpdateEditChannelMessage") {
              if (!nativeEditOps) return
              const revised = edits.edit(update, author, value => {
                if (!archive || !telegramHeader(value, account, grants, archive.pseudonymKey, directChats, true)) return { authorized: false }
                return { authorized: true, message: parse(value, true) }
              })
              if (!revised) return
              archive.invalidateOriginal(revised, author)
              receive({ update, message: revised, send, author, history, ops: nativeEditOps, typing })
              return
            }
            const header = telegramHeader(update, account, grants, archive.pseudonymKey, directChats)
            if (!header || archive.hasId(header.chatId, Number(header.id))) return
            const m = parse(update)
            if (!m) return
            const parent = m.replyToId
            if (archive.remember(m, author, !!parent && tracked?.(m.chatId, m.threadId, parent), m.isDirect && addressed !== undefined) === undefined) return
            if (Number.isSafeInteger(update.pts) && update.pts! > 0) edits.remember(m, author, update.pts!)
            receive({ update, message: m, send, author, history, ops: nativeEditOps, typing })
          }
        }),
        normalize: snapshot,
        typing: (r, request) => Effect.suspend(() => {
          const topMsgId = request.threadId.startsWith("topic:") ? Number(request.threadId.slice("topic:".length)) : undefined
          return r.typing && live(r) && r.update.message?.peerId
            ? Effect.tryPromise({ try: () => r.typing!(r.update.message!.peerId!, topMsgId), catch: () => new Error("Telegram typing indicator unavailable") }).pipe(Effect.catch(() => Effect.void))
            : Effect.void
        }),
        memoryIdentity: r => live(r) ? { namespace: `telegram:user:${account}`, author: `user:${r.author}` } : undefined,
        recordDirectOriginal: (r, m) => Effect.try({ try: () => {
          if (!archive || !live(r) || m.revision || m.chatId !== `user:${r.author}`) throw new Error()
          archive.recordDirect(m, r.author)
        }, catch: () => new Error("Telegram direct receipt expired.") }),
        quotedOriginal: (r, root) => Effect.try({ try: () => {
          const store = archive
          const check = () => {
            if (!store || archive !== store || current !== driver || !live(r) || !root.replyToId ||
                root.id !== r.message.id || root.chatId !== r.message.chatId || root.threadId !== r.message.threadId ||
                root.isDirect !== r.message.isDirect || root.timestamp !== r.message.timestamp || root.text !== r.message.text)
              throw new Error("Telegram quoted original receipt expired.")
          }
          check()
          const targetId = root.replyToId
          if (!targetId) return undefined
          const authors = root.isDirect ? new Set([r.author]) : grants === "*" ? "*" : grants.get(root.chatId)
          if (authors !== "*" && !authors?.has(r.author)) throw new Error("Telegram quote scope changed.")
          const original = store!.quotedOriginal(root, targetId, authors!)
          check()
          return original
        }, catch: () => new Error("Telegram quoted original unavailable.") }),
        history: { kind: "platform", read: (r, root, q) => Effect.tryPromise({
          try: signal => {
            const store = archive
            const check = () => {
              signal.throwIfAborted()
              const m = archive === store && snapshot(r)
              if (!store || archive !== store || current !== driver || !m || m.id !== root.id || m.chatId !== root.chatId ||
                  m.threadId !== root.threadId || m.isDirect !== root.isDirect || m.timestamp !== root.timestamp || m.text !== root.text)
                throw new Error("Telegram history receipt expired.")
            }
            if (!store) throw new Error("Telegram archive is not open.")
            const authors = root.isDirect ? new Set([r.author]) : grants === "*" ? "*" : grants.get(root.chatId)
            if (authors !== "*" && !authors?.has(r.author)) throw new Error("Telegram history scope changed.")
            return readTelegramHistory(store, root, q, authors, r.history, AbortSignal.any([signal, session.signal]), check, historical)
          }, catch: () => new Error("Telegram history unavailable.")
        }) },
        delivery: { kind: "native", providesReplyIds: true,
          reply: (r, text, target, onId, onReceipt) => Effect.suspend(() => {
            if (!live(r)) return closed()
            return ownedReplies.reply(replyContext(r, target), text, onId, onReceipt)
          }),
          editReply: (r, text, target, receipt, onId) => Effect.suspend(() => {
            if (!live(r)) return closed()
            return ownedReplies.edit(replyContext(r, target), text, receipt, onId)
          }) }
      })
      current = driver
      yield* driver.run(emit, tracked, addressed).pipe(Effect.ensuring(Effect.sync(() => {
        session.abort(); edits.close(); ownedReplies.close(); archive?.close(); archive = undefined
      })))
    })),
    history: (request, query) => Effect.suspend(() => current?.history(request, query) ?? closed()),
    quotedOriginal: request => Effect.suspend(() => current?.quotedOriginal?.(request) ?? closed()),
    reply: (request, text, onId, onReceipt) => Effect.suspend(() => current?.reply(request, text, onId, onReceipt) ?? closed()),
    editReply: (request, text, receipt, onId) => Effect.suspend(() => current?.editReply?.(request, text, receipt, onId) ?? closed()),
    recordDirectOriginal: request => current?.recordDirectOriginal?.(request) ?? closed(),
    memoryIdentity: request => current?.memoryIdentity?.(request)
  }
}
