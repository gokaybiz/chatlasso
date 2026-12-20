import makeWASocket, {
  DEFAULT_CONNECTION_CONFIG, proto, USyncQuery, type AuthenticationState, type BaileysEventEmitter, type BinaryNode, type Contact, type WAMessage,
  type WASocket
} from "@whiskeysockets/baileys"

/** Only the Baileys operations the adapter actually needs (also its offline test seam). */
export type SocketPurpose = "live" | "passive"

export function socketHistoryOptions(purpose: SocketPurpose) {
  return purpose === "passive" ? { syncFullHistory: false, shouldSyncHistoryMessage: () => false } : {}
}

export interface Socket {
  readonly ev: Pick<BaileysEventEmitter, "on" | "off" | "emit">
  readonly user?: Contact
  groupFetchAllParticipating(): Promise<Record<string, { id: string; subject: string }>>
  groupMetadata?(jid: string): ReturnType<WASocket["groupMetadata"]>
  query?(node: BinaryNode, timeoutMs?: number): Promise<BinaryNode>
  onWhatsApp?(phone: string): ReturnType<WASocket["onWhatsApp"]>
  executeUSyncQuery?(query: USyncQuery): ReturnType<WASocket["executeUSyncQuery"]>
  readonly fetchMessageHistory: WASocket["fetchMessageHistory"]
  sendPresenceUpdate?: WASocket["sendPresenceUpdate"]
  readonly requestPairingCode: WASocket["requestPairingCode"]
  /** Resolves only after Baileys returns the matching outgoing native message. */
  sendMessage(chat: string, content: { text: string; linkPreview: null }, options: { quoted: WAMessage; messageId: string }): Promise<void>
  editMessage?(chat: string, message: proto.IMessage, options: { messageId: string }): Promise<void>
  end(reason: Error | undefined): Promise<void>
}
export function checkedTextSender(send: WASocket["sendMessage"]): Socket["sendMessage"] {
  return async (chat, content, options) => {
    const sent = await send(chat, content, options)
    if (!sent || sent.key.remoteJid !== chat || sent.key.id !== options.messageId || sent.key.fromMe !== true)
      throw new Error("WhatsApp did not confirm the outgoing message.")
  }
}
export function checkedEditSender(relay: WASocket["relayMessage"]): NonNullable<Socket["editMessage"]> {
  return async (chat, message, options) => {
    const edit = message.protocolMessage
    const key = edit?.key
    if (edit?.type !== proto.Message.ProtocolMessage.Type.MESSAGE_EDIT || !key?.fromMe || key.remoteJid !== chat ||
        typeof key.id !== "string" || !key.id || key.id === options.messageId)
      throw new Error("WhatsApp edit target is invalid.")
    const acknowledged = await relay(chat, message, { messageId: options.messageId, additionalAttributes: { edit: "1" } })
    if (acknowledged !== options.messageId) throw new Error("WhatsApp did not confirm the edit protocol message.")
  }
}
export function connect(auth: AuthenticationState, purpose: SocketPurpose = "live"): Socket {
  const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
  logger.level = "silent"
  const socket = makeWASocket({ auth, logger, markOnlineOnConnect: false, ...socketHistoryOptions(purpose) })
  return { get user() { return socket.user }, ev: socket.ev, end: socket.end,
    groupFetchAllParticipating: socket.groupFetchAllParticipating, groupMetadata: socket.groupMetadata, query: socket.query, onWhatsApp: socket.onWhatsApp,
    executeUSyncQuery: socket.executeUSyncQuery, fetchMessageHistory: socket.fetchMessageHistory,
    requestPairingCode: socket.requestPairingCode, sendMessage: checkedTextSender(socket.sendMessage),
    editMessage: checkedEditSender(socket.relayMessage) }
}
