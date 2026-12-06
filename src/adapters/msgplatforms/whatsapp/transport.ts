import makeWASocket, {
  DEFAULT_CONNECTION_CONFIG, type AuthenticationState, type BaileysEventEmitter, type Contact, type WAMessage,
  type WASocket
} from "@whiskeysockets/baileys"

/** Only the Baileys operations the adapter actually needs (also its offline test seam). */
export interface Socket {
  readonly ev: Pick<BaileysEventEmitter, "on" | "off">
  readonly user?: Contact
  groupFetchAllParticipating(): Promise<Record<string, { id: string; subject: string }>>
  readonly fetchMessageHistory: WASocket["fetchMessageHistory"]
  readonly requestPairingCode: WASocket["requestPairingCode"]
  /** Resolves only after Baileys returns the matching outgoing native message. */
  sendMessage(chat: string, content: { text: string; linkPreview: null }, options: { quoted: WAMessage; messageId: string }): Promise<void>
  end(reason: Error | undefined): Promise<void>
}
export function checkedTextSender(send: WASocket["sendMessage"]): Socket["sendMessage"] {
  return async (chat, content, options) => {
    const sent = await send(chat, content, options)
    if (!sent || sent.key.remoteJid !== chat || sent.key.id !== options.messageId || sent.key.fromMe !== true)
      throw new Error("WhatsApp did not confirm the outgoing message.")
  }
}
export function connect(auth: AuthenticationState, listenOnly = false): Socket {
  const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
  logger.level = "silent"
  const socket = makeWASocket({ auth, logger, markOnlineOnConnect: false,
    ...(listenOnly ? { syncFullHistory: false, shouldSyncHistoryMessage: () => false } : {}) })
  return { get user() { return socket.user }, ev: socket.ev, end: socket.end,
    groupFetchAllParticipating: socket.groupFetchAllParticipating, fetchMessageHistory: socket.fetchMessageHistory,
    requestPairingCode: socket.requestPairingCode, sendMessage: checkedTextSender(socket.sendMessage) }
}
