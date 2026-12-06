/** Maximum generated answer body; source citations and coverage notices are added separately. */
export const MAX_ANSWER_CHARS = 2_000

/** Only a delivered answer or an eligible clarification can be quoted to continue the branch. */
export interface BotReply { readonly text: string; readonly followUp: "answer" | "clarification" | null }
export const botReply = (text: string, followUp: BotReply["followUp"] = null): BotReply => ({ text, followUp })
