// Fixed answer for examples/feed.ts only. This is a plugin example, not a model.
import { Effect } from "effect"
import type { SummaryProvider } from "../src/core/bot.js"

export default {
  planIntent: () => Effect.succeed({ kind: "summary", window: null, text: null }),
  summarize: () => Effect.succeed({
    participants: [{ speaker: "Lea", contributions: ["Proposed a Friday release"] }, { speaker: "Sam", contributions: ["Agreed if tests pass"] }],
    events: [], discussions: [{ topic: "Release date", points: ["Friday release", "Test results"], agreement: "Friday if tests pass", disagreementOrUncertainty: "Test results are not known" }]
  })
} satisfies SummaryProvider
