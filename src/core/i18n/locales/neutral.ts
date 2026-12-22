import { choices, sameNames } from "../format.js"
import type { LocaleCopy, ReplyCopy } from "./types.js"

const reply: ReplyCopy = {
  evidenceTooLarge: "🔎 💬↓ 🔎", unconfirmed: "⚠ 🔎 🔎", whichRemarks: "👤 💬 ↩️?", whichPerson: labels => sameNames(labels) ? "👤? 💬?" : `👤? ${choices(labels)}`, limitedHistory: n => `⚠ 🕒 ≤ ${n} 💬.`,
  summaryTooLarge: "⚠ 💬↓ 📝", summaryFailed: "⚠ 📝", summaryNoContent: "💬 ✓ · 📝 ✗", askTooLarge: "⚠ 💬↓ 🔎", askFailed: "⚠ 🔎",
  unsupported: "⛔ 🔎", refused: "⛔ 🖥 · 💬 ✓", generalFailed: "⚠ 💬", generalUnsupported: "⛔ 💬", generalUnknown: "❔ 🌐", generalRefused: "⛔ 🖥", atLimit: n => `≤ ${n} 💬`, moreTime: "↗ 🕒", moreMessages: "↗ 💬",
  sampleScope: (scanned, shown) => `🔎 ${scanned} 💬 · 🧾 ${shown} 💬`, exampleInsufficient: "⚠ 🧾? 🔎"
}

export const neutralCopy = {
  memoryProvenance: { savedBy: name => `👤 ${name}`, source: name => `← ${name}`, unknown: "❔" },
  comparisonHeading: (compared, reference) => `${compared} vs ${reference}`,
  reply,
  summary: { title: "💬", included: "💬", events: "📅", people: "👥", topics: "💭", agreement: "✓", open: "?", empty: "∅" },
  activity: { title: "👥", messages: "💬", topics: "💬 ≤48 / 👤", other: "…", unknown: "👤?", sparse: "·", example: "💬", unknownName: "👤" }
} satisfies Pick<LocaleCopy, "summary" | "activity" | "reply" | "memoryProvenance" | "comparisonHeading">
