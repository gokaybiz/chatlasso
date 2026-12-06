import { uiLanguage } from "../i18n/language.js"

export interface ActivityIntent { readonly topics: boolean; readonly top: number }
export interface ActivityRow {
  readonly rank: number; readonly count: number; readonly label: string; readonly named: boolean
  /** Driver-local attribution, not a display label. */
  readonly speakerKey?: string
  /** Safe pseudonym for model-scoped inputs only. */
  readonly senderHash?: string
}
export interface ActivitySnapshot {
  readonly intent: ActivityIntent; readonly total: number; readonly language: string; readonly rows: readonly ActivityRow[]
  readonly focus?: number
}

export const share = (n: number, total: number, language: string) => new Intl.NumberFormat(uiLanguage(language) ?? "en", { style: "percent", maximumFractionDigits: 1 }).format(n / total)
