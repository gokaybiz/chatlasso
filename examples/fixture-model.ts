// Offline transport fixture: echo the supplied speakers and text, never invent a summary or an answer.
import { Effect } from "effect"
import { makeModelProvider } from "../src/core/model.js"

export default makeModelProvider(({ operation, input }) => Effect.sync(() => {
  switch (operation) {
    case "summarize": {
      const rows: { speaker: string; text: string }[] = JSON.parse(input)
      return JSON.stringify({ participants: [], events: rows.map(r => `${r.speaker}: ${r.text}`), discussions: [] })
    }
    case "merge": {
      const parts: { events: string[] }[] = JSON.parse(input)
      return JSON.stringify({ participants: [], events: parts.flatMap(p => p.events), discussions: [] })
    }
    case "selectEvidence": return JSON.stringify({ refused: false, messages: [] })
    case "answer": return JSON.stringify({ refused: false, found: false, language: "en", answer: "", evidence: [] })
    case "verifyAnswer": return JSON.stringify({ supported: false })
  }
}), { generateIntentText: ({ operation }) => Effect.succeed(JSON.stringify(
  operation === "planIntent" ? { kind: "summary", window: null, text: null } : { slots: [] }
)) })
