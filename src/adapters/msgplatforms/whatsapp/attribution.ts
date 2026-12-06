import type { ChatMessage } from "../../../core/bot.js"
import { MAX_MESSAGES } from "../../../core/conversation/windows.js"
import { participantTag } from "./messages.js"
import { redactSenderHashes } from "../../../core/evidence/sender-privacy.js"

const storedTag = / \[([0-9a-f]{8})\]$/u
const publicName = (m: ChatMessage) => m.speakerName ?? "👤"

/** Human labels for display; a declared senderHash stays available to the model. */
export class WhatsAppAttribution {
  // Current/old bot text can be quoted by a human. Remember only recent tags (not messages or names)
  // for the final send guard; help and standalone chat must not read the archive to redact their output.
  private readonly tags = new Set<string>()
  remember(m: ChatMessage) {
    const tag = storedTag.exec(m.speaker)?.[1]
    if (!tag) return
    const key = `${m.chatId}\0${tag}`
    this.tags.delete(key); this.tags.add(key)
    if (this.tags.size > MAX_MESSAGES + 256) this.tags.delete(this.tags.values().next().value!)
  }
  event(m: ChatMessage): ChatMessage { return { ...m, speaker: publicName(m) } }

  window(rows: readonly ChatMessage[]): ChatMessage[] {
    for (const m of rows) this.remember(m)
    // Preserve each sender's internal key for counting and name resolution, but never invent
    // public ordinals when distinct people share a display name.
    return rows.map(m => ({ ...m, speaker: publicName(m) }))
  }

  outgoing(chat: string, text: string) {
    // Ordinary commit hashes, ticket numbers and other rooms' identifiers are not sender labels.
    // Mark an intentional redaction even inside a quoted excerpt rather than silently altering a quote.
    const clean = text.replace(/\bParticipant[ \t]+\[[0-9a-f]{8}\]/giu, "Participant")
    const legacy = participantTag(chat, chat)
    return redactSenderHashes(clean, h => h === legacy || this.tags.has(`${chat}\0${h}`))
  }
}
