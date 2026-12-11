import { Option, Schema } from "effect"
import { MAX_UTTERANCE_CHARS } from "../message.js"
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
  if (p.date !== null && !validDateToken(p.date)) return
  const date = p.date === null ? null : canonicalDate(p.date)
  if (date !== null && !dateRequested(date, utterance) && date !== prior?.request?.date) return
  return { ...p, date }
}

const locativeSuffixes = ["den", "dan", "ten", "tan", "de", "da", "te", "ta"] as const

/** Return one Turkish locative stem only when the exact inflected lexeme occurs in the source. */
export function weatherPlaceStem(utterance: string, place: string, language: string): string | undefined {
  if (!/^tr(?:-|$)/iu.test(language)) return
  const text = fold(utterance)
  for (const suffix of locativeSuffixes) {
    const placeEndsInSuffix = fold(place).endsWith(suffix)
    const stem = placeEndsInSuffix ? place.slice(0, place.length - suffix.length).replace(/[\u0027\u2019]$/u, "") : place
    const stemPattern = fold(stem).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${stemPattern}['’]?${suffix}(?![\\p{L}\\p{N}])`, "iu")
    if (pattern.test(text)) return stem
  }
}

function explicitPlace(utterance: string, place: string, language: string): boolean {
  return exactName(utterance, place) || weatherPlaceStem(utterance, place, language) !== undefined
}

function validDateToken(token: string): boolean {
  const value = canonicalDate(token)
  return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(value) || /^--[0-9]{2}-[0-9]{2}$/u.test(value) ||
    /^(today|tomorrow|hoy|mañana|bugün|yarın|idag|imorgon)$/iu.test(value) ||
    /^(next:)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|pazartesi|salı|çarşamba|perşembe|cuma|cumartesi|pazar|måndag|tisdag|onsdag|torsdag|fredag|lördag|söndag|lunes|martes|miércoles|jueves|viernes|sábado|domingo)$/iu.test(value)
}

const dateLexemes: Readonly<Record<string, string>> = {
  today: "today", tomorrow: "tomorrow", hoy: "hoy", manana: "mañana", bugun: "bugün", yarin: "yarın", idag: "idag", imorgon: "imorgon",
  monday: "monday", tuesday: "tuesday", wednesday: "wednesday", thursday: "thursday", friday: "friday", saturday: "saturday", sunday: "sunday",
  pazartesi: "pazartesi", sali: "salı", carsamba: "çarşamba", persembe: "perşembe", cuma: "cuma", cumartesi: "cumartesi", pazar: "pazar",
  mandag: "måndag", tisdag: "tisdag", onsdag: "onsdag", torsdag: "torsdag", fredag: "fredag", lordag: "lördag", sondag: "söndag",
  lunes: "lunes", martes: "martes", miercoles: "miércoles", jueves: "jueves", viernes: "viernes", sabado: "sábado", domingo: "domingo"
}

function canonicalDate(token: string): string {
  const next = /^(next:)(.*)$/iu.exec(token)
  const prefix = next ? next[1]!.toLocaleLowerCase() : ""
  const value = fold(next ? next[2]! : token)
  return dateLexemes[value] ? `${prefix}${dateLexemes[value]}` : token
}

function dateRequested(token: string, utterance: string): boolean {
  const text = fold(utterance), value = fold(token)
  const hasToken = (word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "iu").test(text)
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(token)) return hasToken(value)
  if (/^(today|tomorrow|hoy|mañana|bugün|yarın|idag|imorgon)$/iu.test(token)) return hasToken(value)
  if (value.startsWith("next:")) return /\b(next|following)\b|nasta|gelecek|proxim[oa]/iu.test(text) && hasToken(fold(value.slice(5)))
  if (/^(monday|tuesday|wednesday|thursday|friday|saturday|sunday|pazartesi|salı|çarşamba|perşembe|cuma|cumartesi|pazar|måndag|tisdag|onsdag|torsdag|fredag|lördag|söndag|lunes|martes|miércoles|jueves|viernes|sábado|domingo)$/iu.test(token)) return hasToken(value)
  const yearless = /^--([0-9]{2})-([0-9]{2})$/u.exec(token)
  if (!yearless) return false
  const month = Number(yearless[1]), day = Number(yearless[2])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const months = [
    ["january","jan","ocak","januari","enero"],["february","feb","şubat","februari","febrero"],["march","mar","mart","mars","marzo"],
    ["april","apr","nisan","april","abril"],["may","mayıs","mayis","maj","mayo"],["june","jun","haziran","juni","junio"],["july","jul","temmuz","juli","julio"],
    ["august","aug","ağustos","augusti","agosto"],["september","sep","eylül","september","septiembre"],["october","oct","ekim","oktober","octubre"],
    ["november","nov","kasım","november","noviembre"],["december","dec","aralık","december","diciembre"]
  ][month - 1]!
  const padded = String(day).padStart(2, "0")
  const ordinal = new RegExp(`(?<![\\p{L}\\p{N}])${day}(?:st|nd|rd|th)?(?![\\p{L}\\p{N}])`, "iu").test(text)
  return months.some(name => hasToken(fold(name))) && (hasToken(padded) || ordinal)
}

export function resolveLocalWeatherDate(token: string | null, timezone: string, referenceTime: string): { readonly date: string; readonly offset: number } | undefined {
  const local = (instant: Date) => {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant)
    const value = (type: string) => parts.find(part => part.type === type)?.value
    const year = value("year"), month = value("month"), day = value("day")
    return year && month && day ? `${year}-${month}-${day}` : undefined
  }
  const today = local(new Date(referenceTime))
  if (!today) return
  const weekdays: Record<string, number> = { monday:1,tuesday:2,wednesday:3,thursday:4,friday:5,saturday:6,sunday:0,pazartesi:1,salı:2,"çarşamba":3,perşembe:4,cuma:5,cumartesi:6,pazar:0,måndag:1,tisdag:2,onsdag:3,torsdag:4,fredag:5,lördag:6,söndag:0,lunes:1,martes:2,"miércoles":3,jueves:4,viernes:5,"sábado":6,domingo:0 }
  let offset = 0
  if (token) {
    const lower = canonicalDate(token).toLocaleLowerCase()
    if (["tomorrow", "mañana", "yarın", "imorgon"].includes(lower)) offset = 1
    else if (lower.startsWith("next:")) {
      const target = weekdays[lower.slice(5)]; if (target === undefined) return
      const weekday = new Date(`${today}T12:00:00Z`).getUTCDay()
      offset = ((target - weekday + 7) % 7) || 7
    } else if (weekdays[lower] !== undefined) {
      const weekday = new Date(`${today}T12:00:00Z`).getUTCDay(), target = weekdays[lower]!
      offset = (target - weekday + 7) % 7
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
    }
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
export function resolveWeatherRequest(plan: WeatherPlan, timezone: string, referenceTime: string): ResolvedWeatherRequest | undefined {
  if (plan.kind !== "weather" || !plan.mode || !plan.units) return
  const resolvedDate = plan.date ? resolveLocalWeatherDate(plan.date, timezone, referenceTime) : undefined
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
