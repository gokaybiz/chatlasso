import type { ChatMessage } from "../core.js"
import { MAX_MESSAGES } from "../windows.js"

const storedTag = / \[([0-9a-f]{8})\]$/u
const publicName = (m: ChatMessage) => m.speakerName ?? "👤"

/** Private archive labels carry a group tag. Only human labels and window-local ordinals cross into reports. */
export class WhatsAppAttribution {
  // Current/old bot text can be quoted by a human. Remember only recent tags (not messages or names)
  // for the final send guard; /help and /ask -1 must not read the archive to redact their output.
  private readonly tags = new Set<string>()
  remember(m: ChatMessage) {
    const tag = storedTag.exec(m.speaker)?.[1]
    if (!tag) return
    const key = `${m.chatId}\0${tag}`
    this.tags.delete(key); this.tags.add(key)
    if (this.tags.size > MAX_MESSAGES + 256) this.tags.delete(this.tags.values().next().value!)
  }
  event(m: ChatMessage): ChatMessage { this.remember(m); return { ...m, speaker: publicName(m) } }

  window(rows: readonly ChatMessage[]): ChatMessage[] {
    for (const m of rows) this.remember(m)
    // Preserve each sender's internal key for counting and name resolution, but never invent
    // public ordinals when distinct people share a display name.
    return rows.map(m => ({ ...m, speaker: publicName(m) }))
  }

  outgoing(chat: string, text: string) {
    // Ordinary commit hashes, ticket numbers and other rooms' identifiers are not sender labels.
    // Mark an intentional redaction even inside a quoted excerpt rather than silently altering a quote.
    return text.replace(/(?<![\p{L}\p{N}])[0-9a-f]{8}(?![\p{L}\p{N}])/giu,
        token => this.tags.has(`${chat}\0${token.toLowerCase()}`) ? "…" : token)
  }
}
