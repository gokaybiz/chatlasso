import { Effect, Schema } from "effect"
import {
  WEATHER_ALLOWED_METRICS, WEATHER_DEFAULT_DAYS, WEATHER_DEFAULT_HOURS, WEATHER_MAX_DAYS, WEATHER_MAX_HOURS, WEATHER_MAX_METRICS,
  WeatherDataSchema, WeatherError, WeatherPlaceSchema, WeatherQuerySchema,
  type WeatherData, type WeatherMetric, type WeatherPlace, type WeatherQuery, type WeatherService
} from "../../core/ports/weather.js"

const GEO = "https://geocoding-api.open-meteo.com/v1/search"
const FORECAST = "https://api.open-meteo.com/v1/forecast"
const MAX_BODY = 256 * 1024
const TIMEOUT_MS = 10_000
const geoTtl = 24 * 60 * 60_000
const forecastTtl = 5 * 60_000
const CACHE_MAX = 128
const failed = () => new WeatherError({ message: "Weather service unavailable or returned invalid data." })
type Fetcher = typeof fetch

const numOrNull = Schema.NullOr(Schema.Number)
const GeoWire = Schema.Struct({
  results: Schema.optional(Schema.Array(Schema.Struct({
    id: Schema.Number, name: Schema.String, latitude: Schema.Number, longitude: Schema.Number,
    timezone: Schema.String, feature_code: Schema.String, country_code: Schema.String,
    country: Schema.String, admin1: Schema.optional(Schema.String)
  })))
})
const CurrentWire = Schema.Struct({
  time: Schema.Number,
  temperature_2m: Schema.optional(numOrNull), apparent_temperature: Schema.optional(numOrNull),
  weather_code: Schema.optional(numOrNull), precipitation: Schema.optional(numOrNull),
  snowfall: Schema.optional(numOrNull), wind_speed_10m: Schema.optional(numOrNull),
  wind_gusts_10m: Schema.optional(numOrNull), wind_direction_10m: Schema.optional(numOrNull),
  relative_humidity_2m: Schema.optional(numOrNull), cloud_cover: Schema.optional(numOrNull),
  pressure_msl: Schema.optional(numOrNull), visibility: Schema.optional(numOrNull)
})
const SeriesWire = Schema.Struct({
  time: Schema.Array(Schema.Number),
  temperature_2m: Schema.optional(Schema.Array(numOrNull)), apparent_temperature: Schema.optional(Schema.Array(numOrNull)),
  weather_code: Schema.optional(Schema.Array(numOrNull)), precipitation: Schema.optional(Schema.Array(numOrNull)),
  precipitation_probability: Schema.optional(Schema.Array(numOrNull)), precipitation_probability_max: Schema.optional(Schema.Array(numOrNull)), snowfall: Schema.optional(Schema.Array(numOrNull)), snowfall_sum: Schema.optional(Schema.Array(numOrNull)), precipitation_sum: Schema.optional(Schema.Array(numOrNull)),
  wind_speed_10m: Schema.optional(Schema.Array(numOrNull)), wind_gusts_10m: Schema.optional(Schema.Array(numOrNull)),
  wind_direction_10m: Schema.optional(Schema.Array(numOrNull)), relative_humidity_2m: Schema.optional(Schema.Array(numOrNull)),
  cloud_cover: Schema.optional(Schema.Array(numOrNull)), pressure_msl: Schema.optional(Schema.Array(numOrNull)),
  visibility: Schema.optional(Schema.Array(numOrNull)), temperature_2m_min: Schema.optional(Schema.Array(numOrNull)),
  temperature_2m_max: Schema.optional(Schema.Array(numOrNull)), wind_gusts_10m_max: Schema.optional(Schema.Array(numOrNull)),
  uv_index_max: Schema.optional(Schema.Array(numOrNull)), sunrise: Schema.optional(Schema.Array(Schema.NullOr(Schema.Number))),
  sunset: Schema.optional(Schema.Array(Schema.NullOr(Schema.Number)))
})
const ForecastWire = Schema.Struct({
  error: Schema.optional(Schema.Boolean), reason: Schema.optional(Schema.String),
  timezone: Schema.String, utc_offset_seconds: Schema.Number, current: Schema.optional(CurrentWire), current_units: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  hourly: Schema.optional(SeriesWire), hourly_units: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  daily: Schema.optional(SeriesWire), daily_units: Schema.optional(Schema.Record(Schema.String, Schema.String))
})

type CurrentField = Exclude<keyof typeof CurrentWire.Type, "time">
type SeriesField = Exclude<keyof typeof SeriesWire.Type, "time">
type MetricBinding = { readonly current?: CurrentField; readonly hourly?: SeriesField; readonly daily?: SeriesField }
const bindings: Record<WeatherMetric, MetricBinding> = {
  temperature: { current: "temperature_2m", hourly: "temperature_2m" },
  feelsLike: { current: "apparent_temperature", hourly: "apparent_temperature" },
  condition: { current: "weather_code", hourly: "weather_code", daily: "weather_code" },
  precipitation: { current: "precipitation", hourly: "precipitation", daily: "precipitation_sum" },
  precipitationProbability: { hourly: "precipitation_probability", daily: "precipitation_probability_max" },
  snowfall: { current: "snowfall", hourly: "snowfall", daily: "snowfall_sum" },
  windSpeed: { current: "wind_speed_10m", hourly: "wind_speed_10m" },
  windGusts: { current: "wind_gusts_10m", hourly: "wind_gusts_10m" },
  windDirection: { current: "wind_direction_10m", hourly: "wind_direction_10m" },
  humidity: { current: "relative_humidity_2m", hourly: "relative_humidity_2m" },
  cloudCover: { current: "cloud_cover", hourly: "cloud_cover" },
  pressure: { current: "pressure_msl", hourly: "pressure_msl" },
  visibility: { current: "visibility", hourly: "visibility" },
  temperatureMin: { daily: "temperature_2m_min" },
  temperatureMax: { daily: "temperature_2m_max" },
  windGustsMax: { daily: "wind_gusts_10m_max" },
  uvIndex: { daily: "uv_index_max" },
  sunrise: { daily: "sunrise" },
  sunset: { daily: "sunset" }
}
function expectedUnit(metric: WeatherMetric, units: WeatherQuery["units"]): string | undefined {
  if (["temperature", "feelsLike", "temperatureMin", "temperatureMax"].includes(metric)) return units === "metric" ? "°C" : "°F"
  if (["windSpeed", "windGusts", "windGustsMax"].includes(metric)) return units === "metric" ? "km/h" : "mph"
  if (metric === "precipitation" || metric === "snowfall") return units === "metric" ? metric === "snowfall" ? "cm" : "mm" : "inch"
  if (metric === "visibility") return units === "metric" ? "m" : "ft"
  if (metric === "condition") return "wmo code"
  if (["precipitationProbability", "humidity", "cloudCover"].includes(metric)) return "%"
  if (metric === "windDirection") return "°"
  if (metric === "pressure") return "hPa"
  if (metric === "uvIndex") return "index"
  if (metric === "sunrise" || metric === "sunset") return "unixtime"
  return undefined
}

async function boundedBody(response: Response): Promise<unknown> {
  if (!response.body) throw failed()
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY) { await reader.cancel(); throw failed() }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  return parsed
}

function boundedCache<V>() {
  const entries = new Map<string, { value: V; expires: number }>()
  return {
    get(key: string, now: number): V | undefined {
      const row = entries.get(key)
      if (!row) return undefined
      if (row.expires <= now) { entries.delete(key); return undefined }
      entries.delete(key); entries.set(key, row)
      return row.value
    },
    put(key: string, value: V, now: number, ttl: number) {
      entries.delete(key); entries.set(key, { value, expires: now + ttl })
      while (entries.size > CACHE_MAX) entries.delete(entries.keys().next().value!)
    }
  }
}

export interface OpenMeteoOptions {
  readonly fetch?: Fetcher
  readonly now?: () => number
}

/** Fixed-host, bounded Open-Meteo adapter. No URL, headers or raw provider data cross the port. */
export function makeOpenMeteoWeather(options: OpenMeteoOptions = {}): WeatherService {
  const fetcher = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const geocodes = boundedCache<readonly WeatherPlace[]>()
  const forecasts = boundedCache<WeatherData>()

  const request = Effect.fnUntraced(function*(url: URL): Effect.fn.Return<unknown, WeatherError> {
    return yield* Effect.tryPromise({
      try: async signal => {
        const timeout = AbortSignal.timeout(TIMEOUT_MS)
        const response = await fetcher(url, { redirect: "error", signal: AbortSignal.any([signal, timeout]), headers: { accept: "application/json" } })
        if (!response.ok) throw failed()
        const body = await boundedBody(response)
        if (typeof body !== "object" || body === null || ("error" in body && body.error === true)) throw failed()
        return body
      },
      catch: () => failed()
    })
  })

  return {
    search: (query, countryCode, language) => Effect.gen(function*() {
      const normalized = query.trim().replace(/\s+/g, " ")
      if (!normalized || normalized.length > 120 || (countryCode && !/^[A-Za-z]{2}$/.test(countryCode))) return yield* failed()
      const key = JSON.stringify([normalized.toLocaleLowerCase(), countryCode?.toUpperCase() ?? "", language.toLowerCase()])
      const cached = geocodes.get(key, now())
      if (cached) return cached
      const url = new URL(GEO)
      url.searchParams.set("name", normalized); url.searchParams.set("count", "5")
      url.searchParams.set("language", language.toLowerCase().slice(0, 2))
      if (countryCode) url.searchParams.set("countryCode", countryCode.toUpperCase())
      const wire = yield* request(url).pipe(Effect.flatMap(raw => Schema.decodeUnknownEffect(GeoWire)(raw).pipe(Effect.mapError(() => failed()))))
      const places: WeatherPlace[] = []
      if ((wire.results?.length ?? 0) > 5) return yield* failed()
      for (const row of wire.results ?? []) {
        if (!Number.isFinite(row.latitude) || row.latitude < -90 || row.latitude > 90 || !Number.isFinite(row.longitude) || row.longitude < -180 || row.longitude > 180) return yield* failed()
        try { new Intl.DateTimeFormat("en", { timeZone: row.timezone }) } catch { return yield* failed() }
        const kind = row.feature_code === "PCLI" || row.feature_code === "PCLD" ? "country" : row.feature_code.startsWith("PPL") ? "populated" : "region"
        const decoded = Schema.decodeUnknownSync(WeatherPlaceSchema)({
          id: String(row.id), name: row.name, country: row.country, countryCode: row.country_code,
          ...(row.admin1 ? { admin1: row.admin1 } : {}), latitude: row.latitude, longitude: row.longitude,
          timezone: row.timezone, kind
        })
        places.push(decoded)
      }
      const output = Object.freeze(places)
      geocodes.put(key, output, now(), geoTtl)
      return output
    }).pipe(Effect.mapError(() => failed())),

    forecast: (place, query) => Effect.gen(function*() {
      const validQuery = yield* Schema.decodeUnknownEffect(WeatherQuerySchema)(query).pipe(Effect.mapError(() => failed()))
      const validPlace = yield* Schema.decodeUnknownEffect(WeatherPlaceSchema)(place).pipe(Effect.mapError(() => failed()))
      if (!Number.isFinite(validPlace.latitude) || validPlace.latitude < -90 || validPlace.latitude > 90 || !Number.isFinite(validPlace.longitude) || validPlace.longitude < -180 || validPlace.longitude > 180) return yield* failed()
      const max = validQuery.mode === "hourly" ? WEATHER_MAX_HOURS : validQuery.mode === "daily" ? WEATHER_MAX_DAYS : 1
      const count = validQuery.mode === "hourly" ? validQuery.hours ?? WEATHER_DEFAULT_HOURS : validQuery.mode === "daily" ? validQuery.days ?? WEATHER_DEFAULT_DAYS : 1
      if (!Number.isInteger(count) || count < 1 || count > max || !validQuery.metrics.length || validQuery.metrics.length > WEATHER_MAX_METRICS
        || new Set(validQuery.metrics).size !== validQuery.metrics.length || validQuery.metrics.some(metric => !WEATHER_ALLOWED_METRICS[validQuery.mode].includes(metric))) return yield* failed()
      try { new Intl.DateTimeFormat("en", { timeZone: validPlace.timezone }) } catch { return yield* failed()
      }
      const requestNow = now()
      const temporalFrame = validQuery.mode === "hourly"
        ? Math.floor(requestNow / 3_600_000)
        : validQuery.mode === "daily"
          ? new Intl.DateTimeFormat("en-CA", { timeZone: validPlace.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(requestNow)
          : ""
      const key = JSON.stringify([validPlace.id, validPlace.latitude, validPlace.longitude, validPlace.timezone, validQuery, temporalFrame])
      const cached = forecasts.get(key, requestNow)
      if (cached && (validQuery.mode !== "hourly" || Date.parse(cached.validFrom) > requestNow)) return cached
      const url = new URL(FORECAST)
      url.searchParams.set("latitude", String(validPlace.latitude)); url.searchParams.set("longitude", String(validPlace.longitude))
      url.searchParams.set("timezone", validPlace.timezone); url.searchParams.set("timeformat", "unixtime")
      url.searchParams.set("temperature_unit", validQuery.units === "metric" ? "celsius" : "fahrenheit")
      url.searchParams.set("wind_speed_unit", validQuery.units === "metric" ? "kmh" : "mph")
      url.searchParams.set("precipitation_unit", validQuery.units === "metric" ? "mm" : "inch")
      const resolvedBindings = validQuery.metrics.map(metric => {
        const binding = bindings[metric]
        if (validQuery.mode === "current") return binding.current === undefined ? undefined : { mode: "current" as const, metric, field: binding.current }
        if (validQuery.mode === "hourly") return binding.hourly === undefined ? undefined : { mode: "hourly" as const, metric, field: binding.hourly }
        return binding.daily === undefined ? undefined : { mode: "daily" as const, metric, field: binding.daily }
      })
      if (resolvedBindings.some(binding => binding === undefined)) return yield* failed()
      const apiFields = resolvedBindings.flatMap(binding => binding ? [binding.field] : [])
      const varParam = validQuery.mode === "current" ? "current" : validQuery.mode
      url.searchParams.set(varParam, apiFields.join(","))
      // Fractional-offset zones can include two elapsed points. Validate the bounded overfetch, then select strictly future instants.
      const wireCount = validQuery.mode === "hourly" ? count + 2 : count
      if (validQuery.mode === "hourly") url.searchParams.set("forecast_hours", String(wireCount))
      if (validQuery.mode === "daily") url.searchParams.set("forecast_days", String(count))
      const raw = yield* request(url)
      const wire = yield* Schema.decodeUnknownEffect(ForecastWire)(raw).pipe(Effect.mapError(() => failed()))
      if (wire.error === true || wire.timezone !== validPlace.timezone || !Number.isInteger(wire.utc_offset_seconds) || Math.abs(wire.utc_offset_seconds) > 14 * 3600) return yield* failed()
      const section = validQuery.mode === "current"
        ? wire.current && wire.current_units ? { mode: "current" as const, data: wire.current, units: wire.current_units } : undefined
        : validQuery.mode === "hourly"
          ? wire.hourly && wire.hourly_units ? { mode: "hourly" as const, data: wire.hourly, units: wire.hourly_units } : undefined
          : wire.daily && wire.daily_units ? { mode: "daily" as const, data: wire.daily, units: wire.daily_units } : undefined
      if (!section || Object.keys(section.units).length === 0) return yield* failed()
      const timeValues = section.mode === "current" ? [section.data.time] : section.data.time
      if (!timeValues.length || (validQuery.mode === "current" ? timeValues.length !== 1 : timeValues.length !== wireCount)
        || timeValues.some(time => !Number.isSafeInteger(time) || !Number.isFinite(new Date(time * 1000).getTime()))) return yield* failed()
      const cadence = validQuery.mode === "hourly" ? 3600 : validQuery.mode === "daily" ? 86400 : 0
      if (cadence && timeValues.some((time, index) => index > 0 && time - timeValues[index - 1]! !== cadence)) return yield* failed()
      const selectedIndexes = validQuery.mode === "hourly"
        ? timeValues.map((time, index) => time * 1000 > requestNow ? index : -1).filter(index => index >= 0).slice(0, count)
        : timeValues.map((_time, index) => index)
      if (selectedIndexes.length !== count || validQuery.mode === "hourly" &&
        timeValues[selectedIndexes[0]!]! * 1000 - requestNow > 3_600_000) return yield* failed()
      if (validQuery.mode === "daily") {
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: validPlace.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(requestNow)
        const civilDates = timeValues.map(time => new Date((time + wire.utc_offset_seconds) * 1000).toISOString().slice(0, 10))
        const start = Date.parse(`${today}T00:00:00Z`)
        if (civilDates[0] !== today || civilDates.some((date, index) => date !== new Date(start + index * 86400000).toISOString().slice(0, 10))) return yield* failed()
      }
      const columns: { readonly metric: WeatherMetric; readonly values: readonly (number | null)[]; readonly unit: string }[] = []
      for (const resolved of resolvedBindings) {
        if (!resolved) return yield* failed()
        let rawValues: readonly (number | null)[] | undefined
        if (section.mode === "current" && resolved.mode === "current") {
          const value = section.data[resolved.field]
          rawValues = value === undefined ? undefined : [value]
        } else if (section.mode === "hourly" && resolved.mode === "hourly") {
          rawValues = section.data[resolved.field]
        } else if (section.mode === "daily" && resolved.mode === "daily") {
          rawValues = section.data[resolved.field]
        }
        if (!rawValues || rawValues.length !== timeValues.length) return yield* failed()
        for (const value of rawValues) {
          if (value === null) continue
          const metric = resolved.metric
          const percent = metric === "humidity" || metric === "cloudCover" || metric === "precipitationProbability"
          const nonnegative = ["precipitation", "snowfall", "windSpeed", "windGusts", "windGustsMax", "visibility", "uvIndex"].includes(metric)
          if (!Number.isFinite(value) || percent && (value < 0 || value > 100) || metric === "windDirection" && (value < 0 || value > 360)
            || metric === "condition" && (!Number.isInteger(value) || value < 0 || value > 99)
            || nonnegative && value < 0 || metric === "pressure" && value <= 0) return yield* failed()
        }
        const rawUnit = section.units[resolved.field]
        const unit = rawUnit === "" && resolved.metric === "uvIndex" ? "index" : rawUnit?.replace("mp/h", "mph")
        if (unit === undefined || unit === "" || unit !== expectedUnit(resolved.metric, validQuery.units)) return yield* failed()
        columns.push({ metric: resolved.metric, values: rawValues, unit })
      }
      const values = yield* Effect.try({ try: () => selectedIndexes.map(index => {
        const time = timeValues[index]!
        const instant = validQuery.mode === "daily"
          ? new Date((time + wire.utc_offset_seconds) * 1000).toISOString().slice(0, 10)
          : new Date(time * 1000).toISOString()
        const row: Record<string, number | null | string> = {}
        const rowUnits: Record<string, string> = {}
        for (const column of columns) {
          const value = column.values[index]
          if (value === undefined) throw failed()
          row[column.metric] = (column.metric === "sunrise" || column.metric === "sunset") && value !== null
            ? new Date(value * 1000).toISOString() : value
          rowUnits[column.metric] = column.unit
        }
        return { time: instant, values: row, units: rowUnits }
      }), catch: () => failed() })
      const fetchedAt = new Date(now()).toISOString()
      const result = yield* Schema.decodeUnknownEffect(WeatherDataSchema)({
        place: validPlace, mode: validQuery.mode, units: validQuery.units, values, source: "Open-Meteo", sourceUrl: "https://open-meteo.com/", licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
        fetchedAt, validFrom: values[0]!.time, validTo: values[values.length - 1]!.time, timezone: validPlace.timezone
      }).pipe(Effect.mapError(() => failed()))
      forecasts.put(key, result, now(), forecastTtl)
      return result
    }).pipe(Effect.mapError(() => failed()))
  }
}
