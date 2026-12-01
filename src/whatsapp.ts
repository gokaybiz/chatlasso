import { Effect } from "effect"
import makeWASocket, { DisconnectReason, useMultiFileAuthState, type WAMessage } from "@whiskeysockets/baileys"
import qrcode from "qrcode-terminal"
import { DatabaseSync } from "node:sqlite"
import { chmodSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ChatDriver, ChatMessage, HistoryPage } from "./core.js"

const textOf = (m: WAMessage): string => {
  const content = m.message
  if (!content) return ""
  return content.conversation ?? content.extendedTextMessage?.text ?? content.imageMessage?.caption ?? content.videoMessage?.caption ?? content.documentMessage?.caption ?? ""
}
const timestampOf = (m: WAMessage): number => Number(m.messageTimestamp ?? 0) * 1000

export interface WhatsAppOptions { readonly stateDir?: string; readonly allowAllChats?: boolean; readonly allowedChats?: readonly string[]; readonly setup?: boolean }
export const makeWhatsAppDriver = (options: WhatsAppOptions = {}): ChatDriver => {
  const root = options.stateDir ?? join(homedir(), ".chat-summarizer")
  const accountDir = join(root, "account-default")
  mkdirSync(accountDir, { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)
  chmodSync(accountDir, 0o700)
  const dbPath = join(accountDir, "history.sqlite")
  const db = new DatabaseSync(dbPath)
  chmodSync(dbPath, 0o600)
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS messages(chat TEXT NOT NULL, thread TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, speaker TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(chat,thread,id));")
  const insert = db.prepare("INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?)")
  const allowed = new Set(options.allowedChats ?? (process.env.WHATSAPP_ALLOWED_CHATS ?? "").split(",").filter(Boolean))
  const isAllowed = (chat: string) => options.allowAllChats === true || allowed.has(chat)
  let sock: ReturnType<typeof makeWASocket> | undefined
  let selfId = ""
  const selfAliases = new Set<string>()
  const historyWaiters = new Map<string, () => void>()
  const normalize = (m: WAMessage, historical: boolean): ChatMessage | undefined => {
    const chat = m.key.remoteJid
    const id = m.key.id
    if (!chat || !id || chat === "status@broadcast" || !isAllowed(chat)) return
    const sender = m.key.participant ?? chat
    const self = Boolean(m.key.fromMe)
    const text = textOf(m)
    if (!text) return
    // Only metadata-verified self mentions are routable. Baileys v7 exposes mention JIDs here.
    const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? []
    const canonical = (jid: string) => jid.split("@")[0]?.split(":")[0]
    const mentionsSelf = !self && mentioned.some((jid) => selfAliases.has(jid) || [...selfAliases].some((alias) => canonical(alias) === canonical(jid)))
    const token = mentionsSelf ? `@${selfId.split("@")[0]?.split(":")[0]}` : undefined
    return { chatId: chat, threadId: chat, id, timestamp: timestampOf(m), speaker: self ? "You" : sender.split("@")[0] ?? sender, text, fromSelf: self, isDirect: !chat.endsWith("@g.us"), mentionsSelf, commandText: token ? text.replace(token, " ").trim() : undefined, historical }
  }
  return {
    run: (onMessage) => Effect.tryPromise({
      try: async () => {
        let shuttingDown = false
        const onStop = () => { shuttingDown = true; sock?.end(undefined) }
        process.once("SIGINT", onStop)
        process.once("SIGTERM", onStop)
        try {
        const authDir = join(accountDir, "auth")
        mkdirSync(authDir, { recursive: true, mode: 0o700 })
        chmodSync(authDir, 0o700)
        const { state, saveCreds } = await useMultiFileAuthState(authDir)
        let backoff = 1_000
        while (!shuttingDown) {
          sock = makeWASocket({ auth: state, printQRInTerminal: false, logger: { level: "silent" } as never, markOnlineOnConnect: false })
          const current = sock
          current.ev.on("creds.update", saveCreds)
          current.ev.on("messages.upsert", ({ messages, type }) => {
            for (const raw of messages) {
              const item = normalize(raw, type !== "notify")
              if (!item) continue
              insert.run(item.chatId, item.threadId, item.id, item.timestamp, item.speaker, item.text)
              if (type === "notify") onMessage(item)
            }
          })
          current.ev.on("messaging-history.set", ({ messages }) => {
            const changed = new Set<string>()
            for (const raw of messages) {
              const item = normalize(raw, true)
              if (item) {
                insert.run(item.chatId, item.threadId, item.id, item.timestamp, item.speaker, item.text)
                changed.add(item.chatId)
              }
            }
            for (const chat of changed) historyWaiters.get(chat)?.()
          })
          let openedResolve!: () => void
          let closedResolve!: (loggedOut: boolean) => void
          const opened = new Promise<void>((resolve) => { openedResolve = resolve })
          const closed = new Promise<boolean>((resolve) => { closedResolve = resolve })
          current.ev.on("connection.update", async (update) => {
            if (update.qr) {
              if (options.setup ?? process.env.WHATSAPP_SETUP === "1") qrcode.generate(update.qr, { small: true })
              else console.error("WhatsApp needs interactive setup; run npm start -- --setup in a terminal.")
            }
            if (update.connection === "open") {
              selfId = current.user?.id ?? ""
              if (selfId) {
                selfAliases.add(selfId)
                try {
                  const mapping = current.signalRepository.lidMapping
                  const lid = await mapping.getLIDForPN(selfId)
                  const pn = await mapping.getPNForLID(selfId)
                  if (lid) selfAliases.add(lid)
                  if (pn) selfAliases.add(pn)
                } catch { /* use the current account JID if mappings are unavailable */ }
              }
              openedResolve()
            }
            if (update.connection === "close") {
              const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode
              closedResolve(code === DisconnectReason.loggedOut)
            }
          })
          await Promise.race([opened, closed.then((loggedOut) => { throw new Error(loggedOut ? "WhatsApp authorization was revoked; remove the local auth directory and run setup again." : "WhatsApp connection ended before opening.") })])
          backoff = 1_000
          const loggedOut = await closed
          if (shuttingDown) break
          if (loggedOut) throw new Error("WhatsApp authorization was revoked; remove the local auth directory and run setup again.")
          await new Promise((resolve) => setTimeout(resolve, backoff))
          backoff = Math.min(backoff * 2, 30_000)
        }
        } finally {
          process.removeListener("SIGINT", onStop)
          process.removeListener("SIGTERM", onStop)
          sock?.end(undefined)
          db.close()
        }
      }, catch: (e) => e instanceof Error ? e : new Error("WhatsApp driver failed")
    }),
    history: (request, { limit }) => Effect.tryPromise({
      try: async () => {
        const { chatId, threadId, timestamp: before } = request
        if (!isAllowed(chatId) || chatId !== threadId) throw new Error("History access denied")
        const query = () => db.prepare("SELECT chat,thread,id,ts,speaker,text FROM messages WHERE chat=? AND thread=? AND ts<? ORDER BY ts DESC LIMIT ?").all(chatId, threadId, before, limit) as Array<{ chat: string; thread: string; id: string; ts: number; speaker: string; text: string }>
        let rows = query()
        let coverage = "stored sync/live history; server history may be unavailable"
        const oldest = rows.at(-1)
        if (rows.length < limit && oldest && sock) {
          const count = Math.min(limit - rows.length, 200)
          const batch = new Promise<void>((resolve) => {
            const timer = setTimeout(() => { if (historyWaiters.get(chatId) === finish) historyWaiters.delete(chatId); resolve() }, 5_000)
            const finish = () => { clearTimeout(timer); historyWaiters.delete(chatId); resolve() }
            historyWaiters.set(chatId, finish)
          })
          try {
            // Baileys v7 accepts this timestamp in milliseconds (same unit as our normalized store).
            const requestId = await sock.fetchMessageHistory(count, { remoteJid: chatId, id: oldest.id, fromMe: oldest.speaker === "You" }, oldest.ts)
            if (requestId) {
              await batch
              const expanded = query()
              if (expanded.length > rows.length) rows = expanded
              else coverage = "older-message request made no progress; server history is partial"
            } else coverage = "server did not accept an older-message request"
          } catch { coverage = "older-message request failed; stored history is partial" }
          finally { historyWaiters.get(chatId)?.() }
        }
        const messages = rows.reverse().map((r): ChatMessage => ({ chatId: r.chat, threadId: r.thread, id: r.id, timestamp: r.ts, speaker: r.speaker, text: r.text, fromSelf: r.speaker === "You", isDirect: !r.chat.endsWith("@g.us"), mentionsSelf: false, historical: true }))
        return { messages, complete: false, coverage } satisfies HistoryPage
      }, catch: (e) => e instanceof Error ? e : new Error("History unavailable")
    }),
    reply: (request, text) => Effect.tryPromise({
      try: async () => {
        const { chatId, id: quotedMessageId } = request
        if (!sock || !isAllowed(chatId)) throw new Error("Reply target is not authorized")
        await sock.sendMessage(chatId, { text }, { quoted: { key: { remoteJid: chatId, id: quotedMessageId, fromMe: false } } })
      }, catch: (e) => e instanceof Error ? e : new Error("Reply failed")
    })
  }
}
