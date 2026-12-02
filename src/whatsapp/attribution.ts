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
  event(m: ChatMessage): ChatMessage { return { ...m, speaker: publicName(m) } }

  window(rows: readonly ChatMessage[]): ChatMessage[] {
    // Never equate two missing identities, or merge different people who chose the same nickname.
    const bases = new Map<string, Map<string, string>>()
    const identity = (m: ChatMessage) => m.speakerKey === undefined ? `legacy:${m.speaker}` : m.speakerKey ? `sender:${m.speakerKey}` : `unlinked:${m.id}`
    for (const m of rows) {
      this.remember(m)
      const name = publicName(m)
      let identities = bases.get(name)
      if (!identities) { identities = new Map(); bases.set(name, identities) }
      identities.set(identity(m), name)
    }
    const reserved = new Set(bases.keys())
    for (const [name, identities] of bases) {
      if (identities.size === 1) continue
      let n = 0
      for (const key of identities.keys()) {
        let label: string
        do { label = `${name} (${++n})` } while (reserved.has(label))
        reserved.add(label); identities.set(key, label)
      }
    }
    return rows.map(m => {
      const speaker = bases.get(publicName(m))!.get(identity(m))!
      // Use the same public name in report rows, source citations and clarification choices.
      // Independently numbering duplicate names in rank order could give "(1)" to the other person.
      return { ...m, speaker, ...(m.speakerName ? { speakerName: speaker } : {}) }
    })
  }

  outgoing(chat: string, text: string) {
    // Ordinary commit hashes, ticket numbers and other rooms' identifiers are not sender labels.
    // Mark an intentional redaction even inside a quoted excerpt rather than silently altering a quote.
    return text.replace(/\bParticipant([ \t]+)\[[0-9a-f]{8}\]/giu, "Participant$1[…]")
      .replace(/(?<![\p{L}\p{N}_])[0-9a-f]{8}(?![\p{L}\p{N}_])/giu,
        token => this.tags.has(`${chat}\0${token.toLowerCase()}`) ? "…" : token)
  }
}
