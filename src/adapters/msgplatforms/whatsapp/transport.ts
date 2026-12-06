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
  sendMessage(chat: string, content: { text: string; linkPreview: null }, options: { quoted: WAMessage; messageId: string }): Promise<unknown>
  end(reason: Error | undefined): Promise<void>
}
export function connect(auth: AuthenticationState, listenOnly = false): Socket {
  const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
  logger.level = "silent"
  return makeWASocket({ auth, logger, markOnlineOnConnect: false,
    ...(listenOnly ? { syncFullHistory: false, shouldSyncHistoryMessage: () => false } : {}) })
}
