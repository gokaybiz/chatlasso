// Outbound safety check: reject answers that disclose this bot's underlying provider or model.
const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("ı", "i").replaceAll("’", "'")
const brand = "(?:chatgpt|gpt[-\\s]?\\d+|claude|gemini|openai|anthropic|llama|mistral)\\b"
const selfReports = [
  new RegExp("(?:^|[.!?]\\s+)(?:i(?:'m| am| run on| use)|my (?:underlying )?(?:model|provider) is|i(?:'m| am) powered by)\\s+(?:(?:an?|openai's|anthropic's|based on|running on)\\s+)*" + brand, "u"),
  new RegExp("(?:^|[.!?]\\s+)(?:ben(?: bir)?\\s+|(?:benim\\s+)?(?:dil modelim|modelim|saglayicim|altyapim)\\s*[:=]?\\s*)" + brand, "u")
]
export function assertsBotIdentity(answer: string): boolean {
  const text = fold(answer.trim())
  return selfReports.some(pattern => pattern.test(text))
}
