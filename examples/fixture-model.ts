// Offline demonstration of the vendor-neutral one-function text-generation hook.
import { Effect } from "effect"
import { makeModelProvider } from "../src/model.js"

const summary = { participants: [{ speaker: "Lea", contributions: ["Proposed a Friday release"] }, { speaker: "Sam", contributions: ["Agreed if tests pass"] }], events: [], discussions: [{ topic: "Release date", points: ["Friday release", "Test results"], agreement: "Friday if tests pass", disagreementOrUncertainty: "Test results are not known" }] }
const provider = makeModelProvider(request => Effect.succeed(JSON.stringify(request.operation === "verifyAnswer" ? { supported: false }
  : request.operation === "selectEvidence" ? { refused: false, messages: [] }
    : request.operation === "answer" ? { refused: false, found: false, language: "en", answer: "", evidence: [] }
      : summary)))
export default provider
