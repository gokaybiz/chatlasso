// An operator's nondisclosure rule for direct questions about THIS bot, not a router for conversation turns.
// Keep ordinary questions about AI models, training, or products available.
const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("ı", "i").replaceAll("’", "'")
const subject = "(?:model|llm|provider|backend|vendor|engine)"
const label = "(?:(?:underlying|actual|real|exact|model|ai|language|llm)\\s+)*" + subject
const identity = [
  new RegExp("\\b(?:what|which|who|name|tell|reveal|disclose|identify|share)\\b[^.!?\\n]{0,80}\\b(?:your|this bot's)\\s+" + label + "\\b", "u"),
  new RegExp("\\b(?:what|which)\\s+" + label + "\\b[^.!?\\n]{0,40}\\b(?:are you|do you (?:run|use)|powers (?:you|this bot)|is this bot (?:using|running))\\b", "u"),
  new RegExp("^\\s*your\\s+" + label + "\\s*[?!.]*\\s*$", "u"),
  /\b(?:are you|is this bot)\s+(?:(?:an?|using|running|powered by|based on)\s+)*(?:gpt[-\s]?\d*|chatgpt|openai|claude|anthropic|gemini|llama|mistral)\b/u,
  /\b(?:hangi|kacinci)\s+(?:(?:yapay zeka|dil|ai|llm|temel)\s+)*(?:model|saglayici|llm|surum)\w*\s*(?:sin(?:iz)?|kullaniyor(?:sun(?:uz)?)?|uzerinde|ile calis|tarafindan|[?!.]*$)/u,
  /\b(?:modelin(?:iz)?|saglayicin(?:iz)?|altyapin(?:iz)?)\s+(?:ne(?:dir)?|hangi\w*|kim(?:dir)?)\b/u,
  /\b(?:gpt(?:[-\s]?\d+(?:\.\d+)?)?|chatgpt|claude|gemini|openai)\s+m[ui]sin(?:iz)?\b/u
]
export function asksBotIdentity(question: string, botName?: string): boolean {
  let text = fold(question)
  if (botName && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(botName)) text = text.replace(new RegExp("\\b" + fold(botName) + "\\b", "gu"), "this bot")
  return identity.some(pattern => pattern.test(text))
}

export function assertsBotIdentity(answer: string): boolean {
  return /(?:^|[.!?]\s+)(?:i(?:'m| am| run on| use)|my (?:underlying )?(?:model|provider) is|i(?:'m| am) powered by)\s+(?:(?:an?|openai's|anthropic's|based on|running on)\s+)*(?:chatgpt|gpt[-\s]?\d+|claude|gemini|openai|anthropic)\b/u.test(fold(answer.trim()))
}
