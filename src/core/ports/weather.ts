import { Effect, Schema } from "effect"

export const WeatherUnits = Schema.Literals(["metric", "imperial"])
export type WeatherUnits = typeof WeatherUnits.Type
export const WeatherMode = Schema.Literals(["current", "hourly", "daily"])
export type WeatherMode = typeof WeatherMode.Type
export const WeatherMetric = Schema.Literals([
  "temperature", "feelsLike", "condition", "precipitation", "precipitationProbability", "snowfall",
  "windSpeed", "windGusts", "windDirection", "humidity", "cloudCover", "pressure", "visibility",
  "temperatureMin", "temperatureMax", "windGustsMax", "uvIndex", "sunrise", "sunset"
])
export type WeatherMetric = typeof WeatherMetric.Type

export const WEATHER_MAX_HOURS = 72
export const WEATHER_MAX_DAYS = 16
export const WEATHER_MAX_METRICS = 10
export const WEATHER_DEFAULT_HOURS = 24
export const WEATHER_DEFAULT_DAYS = 7
export const WEATHER_DEFAULT_SELECTED_DAYS = 1

export const WEATHER_ALLOWED_METRICS: Readonly<Record<WeatherMode, readonly WeatherMetric[]>> = {
  current: ["temperature", "feelsLike", "condition", "precipitation", "snowfall", "windSpeed", "windGusts", "windDirection", "humidity", "cloudCover", "pressure", "visibility"],
  hourly: ["temperature", "feelsLike", "condition", "precipitation", "precipitationProbability", "snowfall", "windSpeed", "windGusts", "windDirection", "humidity", "cloudCover", "pressure", "visibility"],
  daily: ["temperatureMin", "temperatureMax", "condition", "precipitation", "precipitationProbability", "snowfall", "windGustsMax", "uvIndex", "sunrise", "sunset"]
}

export const WeatherPlaceSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  country: Schema.String,
  countryCode: Schema.String,
  admin1: Schema.optional(Schema.String),
  latitude: Schema.Number,
  longitude: Schema.Number,
  timezone: Schema.String,
  kind: Schema.Literals(["populated", "country", "region"])
})
export type WeatherPlace = typeof WeatherPlaceSchema.Type

export const WeatherQuerySchema = Schema.Struct({
  mode: WeatherMode,
  units: WeatherUnits,
  metrics: Schema.Array(WeatherMetric),
  hours: Schema.optional(Schema.Int),
  days: Schema.optional(Schema.Int)
})
export type WeatherQuery = typeof WeatherQuerySchema.Type

export const WeatherValueSchema = Schema.Struct({
  time: Schema.String,
  values: Schema.Record(Schema.String, Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  units: Schema.Record(Schema.String, Schema.String)
})
export type WeatherValue = typeof WeatherValueSchema.Type

export const WeatherDataSchema = Schema.Struct({
  place: WeatherPlaceSchema,
  mode: WeatherMode,
  units: WeatherUnits,
  values: Schema.Array(WeatherValueSchema),
  source: Schema.String.check(Schema.isMaxLength(80), Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N} .&()-]*$/u)),
  sourceUrl: Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^https:\/\/[a-z0-9.-]+(?:\/[a-zA-Z0-9._~:/?#\[\]@!$&'()*+,;=%-]*)?$/u)),
  licenceUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^https:\/\/[a-z0-9.-]+(?:\/[a-zA-Z0-9._~:/?#\[\]@!$&'()*+,;=%-]*)?$/u))),
  fetchedAt: Schema.String,
  validFrom: Schema.String,
  validTo: Schema.String,
  timezone: Schema.String
})
export type WeatherData = typeof WeatherDataSchema.Type

export class WeatherError extends Schema.TaggedError<WeatherError>()("WeatherError", {
  message: Schema.Literal("Weather service unavailable or returned invalid data.")
}) {}

/** Optional capability: constructing a bot/library never implicitly enables network access. */
export interface WeatherService {
  readonly search: (query: string, countryCode: string | undefined, language: string) => Effect.Effect<readonly WeatherPlace[], WeatherError>
  readonly forecast: (place: WeatherPlace, query: WeatherQuery) => Effect.Effect<WeatherData, WeatherError>
}
