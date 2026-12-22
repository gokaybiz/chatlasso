import { Option, Schema } from "effect"
import { MAX_UTTERANCE_CHARS } from "../message.js"
import { localeCopy, uiLanguage, uiLanguages } from "../i18n/catalog.js"
import {
  WEATHER_ALLOWED_METRICS, WEATHER_DEFAULT_DAYS, WEATHER_DEFAULT_HOURS, WEATHER_DEFAULT_SELECTED_DAYS,
  WEATHER_MAX_DAYS, WEATHER_MAX_HOURS, WEATHER_MAX_METRICS,
  WeatherMetric, WeatherMode, WeatherUnits, type WeatherQuery
} from "../ports/weather.js"

export const WeatherPlanSchema = Schema.Struct({
  kind: Schema.Literals(["weather", "ordinary"]), place: Schema.NullOr(Schema.String), countryCode: Schema.NullOr(Schema.String),
  mode: Schema.NullOr(WeatherMode), units: Schema.NullOr(WeatherUnits), hours: Schema.NullOr(Schema.Int), days: Schema.NullOr(Schema.Int),
  metrics: Schema.NullOr(Schema.Array(WeatherMetric).check(Schema.isMinLength(1), Schema.isMaxLength(10))), date: Schema.NullOr(Schema.String)
})
export type WeatherPlan = typeof WeatherPlanSchema.Type
export const WeatherPlanInputSchema = Schema.Struct({ utterance: Schema.String, referenceTime: Schema.String,
  prior: Schema.NullOr(Schema.Struct({ query: Schema.String, place: Schema.String, candidates: Schema.Array(Schema.String),
    goal: Schema.optional(Schema.String), request: Schema.optional(Schema.Struct({ mode: WeatherMode, units: WeatherUnits,
      metrics: Schema.NullOr(Schema.Array(WeatherMetric)), hours: Schema.NullOr(Schema.Int), days: Schema.NullOr(Schema.Int), date: Schema.NullOr(Schema.String) })) })) })
export type WeatherPlanInput = typeof WeatherPlanInputSchema.Type

const decodePlan = Schema.decodeUnknownOption(WeatherPlanSchema, { onExcessProperty: "error" })
export const foldWeatherLexeme = (value: string) => value.normalize("NFKC").toLocaleLowerCase().replace(/ı/gu, "i").normalize("NFD").replace(/\p{M}/gu, "")
const fold = foldWeatherLexeme
const exactName = (input: string, value: string) => {
  const text = fold(input), name = fold(value)
  if (!name) return false
  let start = text.indexOf(name)
  while (start >= 0) {
    const before = start === 0 ? "" : [...text.slice(0, start)].at(-1)!
    const after = [...text.slice(start + name.length)][0] ?? ""
    if ((!before || !/[\p{L}\p{N}]/u.test(before)) && (!after || !/[\p{L}\p{N}]/u.test(after))) return true
    start = text.indexOf(name, start + 1)
  }
  return false
}

/** Reduce a model proposal to a closed, bounded request. Never accept model-provided locations beyond text. */
export function resolveWeatherPlan(raw: unknown, utterance: string, prior?: { query: string; place: string; candidates: readonly string[]; request?: { readonly date: string | null } }, language = ""): WeatherPlan | undefined {
  if (!utterance.trim() || utterance.length > MAX_UTTERANCE_CHARS) return
  const proposal = decodePlan(raw)
  if (Option.isNone(proposal)) return
  const p = proposal.value
  if (p.kind === "ordinary") return p.place === null && p.countryCode === null && p.mode === null && p.units === null && p.hours === null && p.days === null && p.metrics === null && p.date === null ? p : undefined
  if (p.place !== null && (p.place.length > 120 || !p.place.trim() || !explicitPlace(utterance, p.place, language) &&
      !(prior && (exactName(prior.query, p.place) || exactName(prior.place, p.place) || prior.candidates.some(c => exactName(c, p.place!)))))) return
  if (p.countryCode !== null && !/^[A-Za-z]{2}$/u.test(p.countryCode)) return
  if (p.hours !== null && (p.mode !== "hourly" || !Number.isInteger(p.hours) || p.hours < 1 || p.hours > WEATHER_MAX_HOURS)) return
  if (p.days !== null && (p.mode !== "daily" || !Number.isInteger(p.days) || p.days < 1 || p.days > WEATHER_MAX_DAYS)) return
  if (p.date !== null && p.mode !== "daily") return
  if (p.metrics !== null && (!p.metrics.length || p.metrics.length > WEATHER_MAX_METRICS || new Set(p.metrics).size !== p.metrics.length)) return
  let date = p.date
  if (date !== null) {
    if (!fold(date).trim() || date.length > MAX_UTTERANCE_CHARS) return
    const vocabulary = dateVocabulary(language)
    // Accept a spaced protocol separator or a verbatim localized phrase.
    // Both still require the modifier and weekday together in the source.
    date = date.replace(/^next(?:\s*:\s*|\s+)/iu, "next:")
    if (!date.startsWith("next:") && exactName(utterance, date)) {
      const words = fold(date).trim().split(/\s+/u)
      const last = words.at(-1)!
      if (vocabulary.days.get(last)?.kind === "weekday" && vocabulary.modifiers.has(words.at(-2) ?? "")) {
        date = "next:" + last
      }
    }
    const next = date.startsWith("next:")
    const entry = vocabulary.days.get(fold(next ? date.slice(5) : date))
    if (next && entry?.kind !== "weekday") return
    if (entry) date = (next ? "next:" : "") + entry.label
    if (date !== prior?.request?.date && !dateRequested(date, utterance, vocabulary, entry)) return
  }
  return { ...p, date }
}

const hasToken = (text: string, word: string) => exactName(text, word)

type Day = { kind: "relative" | "weekday"; index: number; label: string }
type DateVocabulary = { days: Map<string, Day>; months: Map<number, Set<string>>; modifiers: Set<string> }
const DATE_VOCABULARY_CACHE_LIMIT = 8
const dateVocabularies = new Map<string, DateVocabulary>()

function dateVocabulary(language: string): DateVocabulary {
  let requested: string | undefined
  try { requested = Intl.getCanonicalLocales(language)[0] } catch { /* Invalid request tags contribute no data. */ }
  const locales = [...new Set([...(requested ? [requested] : []), ...uiLanguages])]
  const cacheKey = locales.join("|")
  const cached = dateVocabularies.get(cacheKey)
  if (cached) {
    dateVocabularies.delete(cacheKey)
    dateVocabularies.set(cacheKey, cached)
    return cached
  }
  const days = new Map<string, Day>()
  const months = new Map<number, Set<string>>()
  const modifiers = new Set<string>()
  for (const locale of locales) {
    try {
      const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
      for (const index of [0, 1]) {
        const label = relative.format(index, "day")
        days.set(fold(label), { kind: "relative", index, label })
      }
      // Week and month can have different grammatical genders. Use the actual
      // modifier before each noun, not a guessed spelling or a model regex.
      for (const unit of ["week", "month", "year"] as const) {
        const words = fold(relative.format(1, unit)).split(/\s+/u)
        const modifier = words.at(-2)
        if (modifier && /^\p{L}+$/u.test(modifier)) modifiers.add(modifier)
      }
      const weekday = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" })
      for (let index = 0; index < 7; index++) {
        const label = weekday.format(Date.UTC(2024, 0, 7 + index)).toLocaleLowerCase(locale)
        days.set(fold(label), { kind: "weekday", index, label })
      }
      for (const width of ["long", "short"] as const) {
        const formatter = new Intl.DateTimeFormat(locale, { month: width, timeZone: "UTC", calendar: "gregory" })
        for (let month = 1; month <= 12; month++) {
          const names = months.get(month) ?? new Set<string>()
          names.add(fold(formatter.format(Date.UTC(2024, month - 1, 1))).replace(/\.$/u, ""))
          months.set(month, names)
        }
      }
    } catch { /* An unsupported language tag contributes no locale data. */ }
  }
  const vocabulary = { days, months, modifiers }
  dateVocabularies.set(cacheKey, vocabulary)
  if (dateVocabularies.size > DATE_VOCABULARY_CACHE_LIMIT) dateVocabularies.delete(dateVocabularies.keys().next().value!)
  return vocabulary
}

/** Turkish supplies candidate forms; acceptance remains exact and source-bound here. */
export function weatherPlaceStem(utterance: string, place: string, language: string): string | undefined {
  let canonical: string | undefined
  try { canonical = Intl.getCanonicalLocales(language)[0] } catch { return }
  const primary = canonical?.split("-")[0]?.toLowerCase()
  const forms = primary ? localeCopy(uiLanguage(primary) ?? "")?.weatherPlaceForms?.(place) : undefined
  if (!forms?.length) return
  const text = fold(utterance)
  for (const { stem, suffix } of forms) {
    if (!stem) continue
    const escaped = fold(stem).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}['’]?${suffix}n?(?![\\p{L}\\p{N}])`, "iu")
    if (pattern.test(text)) return stem
  }
}

function explicitPlace(utterance: string, place: string, language: string): boolean {
  return exactName(utterance, place) || weatherPlaceStem(utterance, place, language) !== undefined
}

function dateRequested(token: string, utterance: string, vocabulary: ReturnType<typeof dateVocabulary>, entry?: Day): boolean {
  const text = fold(utterance).replace(/\s+/gu, " ")
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(token)) return hasToken(text, token)
  if (entry) {
    if (!token.startsWith("next:")) return hasToken(text, entry.label)
    return [...vocabulary.modifiers].some(modifier => hasToken(text, modifier + " " + entry.label))
  }
  const yearless = /^--([0-9]{2})-([0-9]{2})$/u.exec(token)
  if (!yearless) return false
  const month = Number(yearless[1]), day = Number(yearless[2])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const monthNames = [...(vocabulary.months.get(month) ?? [])]
  const padded = String(day).padStart(2, "0")
  const ordinal = new RegExp(`(?<![\\p{L}\\p{N}])${day}(?:st|nd|rd|th)?(?![\\p{L}\\p{N}])`, "iu").test(text)
  return monthNames.some(name => hasToken(text, name)) && (hasToken(text, padded) || ordinal)
}

export function resolveLocalWeatherDate(token: string | null, timezone: string, referenceTime: string, language = ""): { readonly date: string; readonly offset: number } | undefined {
  const local = (instant: Date) => {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant)
    const value = (type: string) => parts.find(part => part.type === type)?.value
    const year = value("year"), month = value("month"), day = value("day")
    return year && month && day ? `${year}-${month}-${day}` : undefined
  }
  const today = local(new Date(referenceTime))
  if (!today) return
  let offset = 0
  if (token) {
    const next = /^next:/iu.test(token)
    const entry = dateVocabulary(language).days.get(fold(next ? token.slice(5) : token))
    if (entry?.kind === "relative" && !next) offset = entry.index
    else if (entry?.kind === "weekday") {
      const weekday = new Date(`${today}T12:00:00Z`).getUTCDay()
      offset = (entry.index - weekday + 7) % 7 || (next ? 7 : 0)
    } else if (/^--[0-9]{2}-[0-9]{2}$/u.test(token)) {
      const [, month, day] = /^--([0-9]{2})-([0-9]{2})$/u.exec(token)!
      let year = Number(today.slice(0,4)), target = `${year}-${month}-${day}`
      const candidate = new Date(`${target}T00:00:00Z`)
      if (!Number.isFinite(candidate.getTime()) || candidate.toISOString().slice(0,10) !== target) return
      if (target < today) { year++; target = `${year}-${month}-${day}` }
      offset = Math.round((Date.parse(`${target}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
    } else if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(token)) {
      const dt = new Date(`${token}T00:00:00Z`)
      if (!Number.isFinite(dt.getTime()) || dt.toISOString().slice(0, 10) !== token) return
      offset = Math.round((dt.getTime() - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
    } else return
  }
  if (offset < 0 || offset > 15) return
  return { date: new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10), offset }
}

export interface ResolvedWeatherRequest {
  readonly plan: WeatherPlan
  readonly query: WeatherQuery
  readonly request: { readonly mode: WeatherQuery["mode"]; readonly units: WeatherQuery["units"]; readonly metrics: WeatherQuery["metrics"];
    readonly hours: number | null; readonly days: number | null; readonly date: string | null }
}

/** Resolve defaults and the selected local period once, after the place and timezone are known. */
export function resolveWeatherRequest(plan: WeatherPlan, timezone: string, referenceTime: string, language = ""): ResolvedWeatherRequest | undefined {
  if (plan.kind !== "weather" || !plan.mode || !plan.units) return
  const resolvedDate = plan.date ? resolveLocalWeatherDate(plan.date, timezone, referenceTime, language) : undefined
  if (plan.date && (!resolvedDate || plan.mode !== "daily")) return
  const canonicalPlan = resolvedDate ? { ...plan, date: resolvedDate.date } : plan
  const compiled = compileWeatherQuery(canonicalPlan, resolvedDate?.offset ?? 0)
  if (!compiled) return
  const { query } = compiled
  return { plan: canonicalPlan, query, request: {
    mode: query.mode, units: query.units, metrics: query.metrics,
    hours: query.mode === "hourly" ? query.hours! : null,
    days: query.mode === "daily" ? compiled.selectedDays : null,
    date: canonicalPlan.mode === "daily" ? canonicalPlan.date : null
  } }
}

export function weatherQuery(plan: WeatherPlan, dateOffset = 0): WeatherQuery | undefined {
  return compileWeatherQuery(plan, dateOffset)?.query
}

function compileWeatherQuery(plan: WeatherPlan, dateOffset: number): { readonly query: WeatherQuery; readonly selectedDays: number } | undefined {
  if (plan.kind !== "weather" || !plan.mode || !plan.units) return
  const defaults: Record<WeatherQuery["mode"], readonly WeatherMetric[]> = {
    current: ["temperature", "feelsLike", "condition", "precipitation", "windSpeed", "windGusts", "windDirection", "humidity"],
    hourly: ["temperature", "condition", "precipitationProbability", "windSpeed"],
    daily: ["temperatureMin", "temperatureMax", "condition", "precipitationProbability", "precipitation", "windGustsMax", "sunrise", "sunset"]
  }
  const metrics = plan.metrics ?? defaults[plan.mode]
  if (!metrics.length || metrics.length > WEATHER_MAX_METRICS || new Set(metrics).size !== metrics.length || metrics.some(m => !WEATHER_ALLOWED_METRICS[plan.mode!].includes(m))) return
  const selectedDays = plan.mode === "daily" ? plan.days ?? (plan.date ? WEATHER_DEFAULT_SELECTED_DAYS : WEATHER_DEFAULT_DAYS) : 0
  const days = plan.mode === "daily" ? dateOffset + selectedDays : undefined
  const hours = plan.mode === "hourly" ? plan.hours ?? WEATHER_DEFAULT_HOURS : undefined
  if (hours !== undefined && (hours > WEATHER_MAX_HOURS || hours < 1) || days !== undefined && (days > WEATHER_MAX_DAYS || days < 1)) return
  const query: WeatherQuery = { mode: plan.mode, units: plan.units, metrics,
    ...(hours !== undefined ? { hours } : {}), ...(days !== undefined ? { days } : {}) }
  return { query, selectedDays }
}
