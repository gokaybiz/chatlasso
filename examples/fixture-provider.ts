// Fixed answer for examples/feed.ts only. This is a plugin example, not a model.
import { Effect } from "effect"
import type { SummaryProvider } from "../src/core.js"

export default {
  summarize: () => Effect.succeed({
    participants: [{ speaker: "Lea", contributions: ["Proposed a Friday release"] }, { speaker: "Sam", contributions: ["Agreed if tests pass"] }],
    events: [], discussions: [{ topic: "Release date", points: ["Friday release", "Test results"], agreement: "Friday if tests pass", disagreementOrUncertainty: "Test results are not known" }]
  })
} satisfies SummaryProvider
