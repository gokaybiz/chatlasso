/** Maximum generated answer body; source citations and coverage notices are added separately. */
export const MAX_ANSWER_CHARS = 2_000

/** Evidence origins track reusable turns; every successfully delivered reply is separately addressable without inheriting evidence authority. */
export interface BotReply { readonly text: string; readonly followUp: "answer" | "clarification" | null }
export const botReply = (text: string, followUp: BotReply["followUp"] = null): BotReply => ({ text, followUp })
