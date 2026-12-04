import { createHash } from "node:crypto"
import type { Effect } from "effect"
import { makeChatDriver, type PlatformParser } from "../../core/driver.js"

/** Inputs from a listener. IDs, replay status, self-origin and account tags are transport metadata, not message text. */
export interface IrcEvent {
  readonly line: string; readonly id: string; readonly timestamp: number
  readonly historical: boolean; readonly fromSelf: boolean
  /** Optional canonical, authenticated IRC account identity supplied by the listener; never a nickname. */
  readonly account?: string
}
export interface IrcFunctions {
  readonly allowedChannels: readonly string[]
  readonly subscribe: (emit: (event: IrcEvent) => void) => Effect.Effect<void, Error>
  /** A high-level channel message function, not a raw protocol command writer. The client owns framing and rate limits. */
  readonly sendText: (channel: string, text: string) => Effect.Effect<void, Error>
  /** Stable transport-provided network + bot account; omit if not authenticated or not known. */
  readonly connectionIdentity?: { readonly network: string; readonly account: string }
}

/** Project a client-stripped IRC PRIVMSG. Do not expose the prefix hostmask or interpret protocol text as authority. */
export const parseIrcMessage: PlatformParser<IrcEvent> = event => {
  if (/[\r\n\0]/u.test(event.line)) return
  const match = /^:([^!\s]+)!\S+ PRIVMSG ([^\s,]+) :(.*)$/u.exec(event.line)
  if (!match) return
  const [, nick, channel, text] = match
  return { id: event.id, timestamp: event.timestamp, chatId: channel, threadId: channel, mentionsSelf: false, speaker: nick, text,
    historical: event.historical, fromSelf: event.fromSelf, isDirect: !/^[#&]/u.test(channel) }
}

// "*" is IRC's logged-out account tag; a nickname cannot stand in for it.
const accountTag = (s?: string) => s && !/[\s\0]/u.test(s) && s !== "*" ? s : undefined
const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex")
/** No SDK or socket is created here. Supply a listener and sender from the client you use. */
export const makeIrcDriver = ({ allowedChannels, subscribe, sendText, connectionIdentity }: IrcFunctions) => {
  const namespace = connectionIdentity && accountTag(connectionIdentity.network) && accountTag(connectionIdentity.account)
    ? "irc:" + digest(connectionIdentity.network, connectionIdentity.account) : undefined
  return makeChatDriver<IrcEvent>({
    allowedChats: allowedChannels, subscribe, normalize: parseIrcMessage,
    history: { kind: "observed" }, delivery: { kind: "text", send: ({ chatId }, text) => sendText(chatId, text) },
    ...(namespace && { memoryIdentity: (event: IrcEvent) => {
      const account = accountTag(event.account)
      return account ? { namespace, author: digest(namespace, account) } : undefined
    } })
  })
}
