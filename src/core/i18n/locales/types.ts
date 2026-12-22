import type { SummarySlot } from "../../summary/scope.js"

export interface InteractionCopy {
  project: string
  help: (name: string) => string
  summaryScope: (slot: SummarySlot, name: string, replyIdsGuaranteed?: boolean) => string
  clarify: string; failed: string; unavailable: string; weatherUnavailable: string; weatherFailed: string; weatherClarify: string; weatherCity: string;
  weatherCityCountry: (country: string) => string; weatherChoices: (places: readonly string[]) => string; weatherLimit: string; quotedUnavailable: string; quotedLinkUnavailable: string; quotedTooLarge: string; editedNote: string; added: string; duplicate: string; full: string; removed: string; notOwned: string; forgetHint: (text: string) => string; noNotes: string
}
export interface ReplyCopy {
  summaryTooLarge: string; summaryFailed: string; summaryNoContent: string; askTooLarge: string; askFailed: string; unsupported: string; refused: string
  generalFailed: string; generalUnsupported: string; generalUnknown: string; generalRefused: string
  evidenceTooLarge: string; unconfirmed: string; whichRemarks: string; whichPerson(labels: readonly string[]): string; limitedHistory(n: number): string
  atLimit(n: number): string; moreTime: string; moreMessages: string; sampleScope(scanned: number, shown: number): string; exampleInsufficient: string
}
export interface GroundedCopy {
  missing(question: string, count: number): string
  unverified(question: string, count: number): string
  discussionAbsent(count: number): string
}
export interface SummaryCopy {
  title: string; included: string; events: string; people: string; topics: string; agreement: string; open: string; empty: string
}
export interface ActivityCopy {
  title: string; messages: string; topics: string; other: string; unknown: string; sparse: string; example: string; unknownName: string
}
export interface QuotaCopy { notice(seconds: number): string }
export interface LocaleCopy {
  readonly interaction: InteractionCopy
  readonly reply: ReplyCopy
  readonly grounded: GroundedCopy
  readonly summary: SummaryCopy
  readonly activity: ActivityCopy
  readonly quota: QuotaCopy
  readonly memoryProvenance: { readonly savedBy: (name: string) => string; readonly source: (name: string) => string; readonly unknown: string }
  readonly comparisonHeading: (compared: string, reference: string) => string
  readonly weatherFooter: { readonly valid: string; readonly retrieved: string; readonly source: string; readonly place: string }
  readonly weatherPlaceForms?: (place: string) => readonly { readonly stem: string; readonly suffix: string }[]
}
