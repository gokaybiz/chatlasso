/** The routing boundary. It carries normalized group events, never a messaging SDK object. */
export interface UnifiedData {
  readonly chatId: string
  readonly threadId: string
  readonly id: string
  /** Native same-conversation reply target ID; never inferred from message text. */
  readonly replyToId?: string
  /** UTC epoch milliseconds, not seconds. */
  readonly timestamp: number
  /** Optional per-chat tie-breaker when platform timestamps have coarse resolution. */
  readonly sequence?: number
  /** Public attribution label, used for display and model input. Never put a private or routing ID here. */
  readonly speaker: string
  /** Optional stable group-local attribution key for counts, never sent to the model. Null means unidentifiable. */
  readonly speakerKey?: string | null
  /** Explicitly opted-in, group-local model pseudonym; never a native or routing ID. */
  readonly senderHash?: string
  /** Human name for matching questions. Null means unknown; absent uses the supplied display label. */
  readonly speakerName?: string | null
  readonly text: string
  readonly fromSelf: boolean
  /** Set "operator" only after the driver has ruled out its own automated sends by ID. */
  readonly selfOrigin?: "operator" | "bot"
  readonly isDirect: boolean
  /** Ephemeral stable in-chat keys for uniquely matched, verified native mentions in this request. */
  readonly mentionedSpeakerKeys?: readonly string[]
  /** Only true for a platform-verified mention of the authenticated identity. */
  readonly mentionsSelf: boolean
  /** With that native mention removed. The original text remains available for history. */
  readonly textWithoutSelfMention?: string
  readonly historical: boolean
  /** Optional authenticated live revision metadata. `sequence` is monotonic per logical source. */
  readonly revision?: { readonly sequence: number; readonly editedAt: number }
}

export type ChatMessage = UnifiedData

/** An adapter may omit values whose neutral defaults are the chat ID and false respectively. */
export type ParsedMessage = Omit<UnifiedData, "threadId" | "mentionsSelf"> & {
  readonly threadId?: string
  readonly mentionsSelf?: boolean
}
export type PlatformParser<RawResponse> = (raw: RawResponse) => UnifiedData | undefined

/** Complete neutral channel defaults at the boundary, before the event reaches routing or I/O. */
export const platformParser = <RawResponse>(project: (raw: RawResponse) => ParsedMessage | undefined): PlatformParser<RawResponse> =>
  raw => {
    const m = project(raw)
    return m && { ...m, threadId: m.threadId ?? m.chatId, mentionsSelf: m.mentionsSelf === true }
  }

export const MAX_UTTERANCE_CHARS = 2000

/** Only a platform-verified self mention may substitute the adapter's cleaned text. */
export const messageBody = (m: Pick<UnifiedData, "text" | "mentionsSelf" | "textWithoutSelfMention">) =>
  (m.mentionsSelf ? m.textWithoutSelfMention ?? m.text : m.text).trim()

/** Protocol-looking input is neither an instruction nor evidence. This predicate does not interpret verbs or arguments. */
export const isControlText = (text: string) => /^(?:@\S+\s+)*\//u.test(text.trimStart())
