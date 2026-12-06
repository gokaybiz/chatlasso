import { Schema } from "effect"

export const SummarySchema = Schema.Struct({
  participants: Schema.Array(Schema.Struct({ speaker: Schema.String, contributions: Schema.Array(Schema.String) })),
  events: Schema.Array(Schema.String),
  discussions: Schema.Array(Schema.Struct({
    topic: Schema.String, points: Schema.Array(Schema.String), agreement: Schema.String, disagreementOrUncertainty: Schema.String
  }))
})
export type Summary = typeof SummarySchema.Type

/** Only the renderer may add line breaks or styling. Keep literal punctuation in source material. */
export const summaryLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim()
export const hasVisibleSummaryText = (s: string) =>
  /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(s.replace(/\p{Default_Ignorable_Code_Point}/gu, ""))

export function hasSummaryContent(summary: Summary): boolean {
  const visible = hasVisibleSummaryText
  return summary.events.some(visible) || summary.participants.some(person => person.contributions.some(visible)) ||
    summary.discussions.some(topic => topic.points.some(visible) || visible(topic.agreement) || visible(topic.disagreementOrUncertainty))
}
