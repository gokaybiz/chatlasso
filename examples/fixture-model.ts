// Offline demo fixture for the two invented release messages in examples/feed.ts.
import { Effect } from "effect"
import { makeModelProvider } from "../src/core/model.js"

const recap = "Lea suggested a Friday release. Sam agreed, provided the tests pass."
const expected = [
  { speaker: "Lea", text: "Can we ship Friday?" },
  { speaker: "Sam", text: "Friday works if the tests pass." }
]

export default makeModelProvider(({ operation, input }) => Effect.try(() => {
  switch (operation) {
    case "summarize": {
      const rows: { speaker: string; text: string }[] = JSON.parse(input)
      if (JSON.stringify(rows.map(({ speaker, text }) => ({ speaker, text }))) !== JSON.stringify(expected)) throw new Error("Unexpected offline demo transcript")
      return JSON.stringify({ participants: [], events: [recap], discussions: [] })
    }
    case "merge": throw new Error("The two-message demo does not need a merge")
    case "selectEvidence": return JSON.stringify({ refused: false, messages: [] })
    case "answer": return JSON.stringify({ refused: false, found: false, language: "en", answer: "", evidence: [] })
    case "verifyAnswer": return JSON.stringify({ supported: false })
  }
}), { generateIntentText: ({ operation }) => Effect.succeed(JSON.stringify(
  operation === "planIntent" ? { kind: "summary", window: "2", text: null } : { slots: [] }
)) })
