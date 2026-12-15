import { Schema } from "effect"
import { MAX_UTTERANCE_CHARS } from "../message.js"
import { WEATHER_MAX_HOURS, WEATHER_MAX_METRICS, WeatherMetric, WeatherMode, WeatherUnits } from "../ports/weather.js"
import { weatherLocalTime } from "./format.js"

const MAX_WEATHER_TEXT = 6_000
const SafeText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_WEATHER_TEXT))

/** Model packet intentionally excludes native identifiers and geocoder coordinates. */
export const WeatherAnswerPacketSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(MAX_UTTERANCE_CHARS)),
  /** Optional, presentation-only examples. Never sent to a weather service. */
  presentation: Schema.optional(Schema.Array(Schema.String.check(Schema.isMaxLength(160))).check(Schema.isMaxLength(8))),
  goal: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_UTTERANCE_CHARS)),
  request: Schema.Struct({ mode: WeatherMode, units: WeatherUnits, metrics: Schema.Array(WeatherMetric).check(Schema.isMaxLength(WEATHER_MAX_METRICS)), hours: Schema.NullOr(Schema.Int), days: Schema.NullOr(Schema.Int), date: Schema.NullOr(Schema.String) }),
  data: Schema.Struct({
    place: Schema.Struct({ name: Schema.String.check(Schema.isMaxLength(120)), admin1: Schema.optional(Schema.String.check(Schema.isMaxLength(120))), country: Schema.String.check(Schema.isMaxLength(120)), timezone: Schema.String.check(Schema.isMaxLength(100)) }),
    mode: WeatherMode, units: WeatherUnits, values: Schema.Array(Schema.Struct({ time: Schema.String.check(Schema.isMaxLength(40)), localTime: Schema.String.check(Schema.isMaxLength(100)),
      readings: Schema.Array(Schema.Struct({ metric: WeatherMetric, value: Schema.NullOr(Schema.Union([Schema.Number, Schema.String])), unit: Schema.String.check(Schema.isMaxLength(30)), localTime: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))) })).check(Schema.isMaxLength(WEATHER_MAX_METRICS)) })).check(Schema.isMaxLength(WEATHER_MAX_HOURS)),
    source: Schema.String, sourceUrl: Schema.String, licenceUrl: Schema.optional(Schema.String), fetchedAt: Schema.String,
    validFrom: Schema.String, validTo: Schema.String, timezone: Schema.String,
    conditionDescriptions: Schema.Array(Schema.Struct({ time: Schema.String, code: Schema.Int, description: Schema.String.check(Schema.isMaxLength(80)) })).check(Schema.isMaxLength(WEATHER_MAX_HOURS))
  })
})
export type WeatherAnswerPacket = typeof WeatherAnswerPacketSchema.Type

export const WeatherAnswerSchema = Schema.Struct({ answer: SafeText })
export type WeatherAnswer = typeof WeatherAnswerSchema.Type
export const WeatherAnswerCheckSchema = Schema.Struct({ packet: WeatherAnswerPacketSchema, answer: SafeText })
export type WeatherAnswerCheck = typeof WeatherAnswerCheckSchema.Type
export const WeatherAnswerVerdictSchema = Schema.Struct({ supported: Schema.Boolean })

const conditionDescriptions: Record<number, string> = {
  0:"Clear sky",1:"Mainly clear",2:"Partly cloudy",3:"Overcast",45:"Fog",48:"Depositing rime fog",
  51:"Light drizzle",53:"Moderate drizzle",55:"Dense drizzle",56:"Light freezing drizzle",57:"Dense freezing drizzle",
  61:"Slight rain",63:"Moderate rain",65:"Heavy rain",66:"Light freezing rain",67:"Heavy freezing rain",
  71:"Slight snow fall",73:"Moderate snow fall",75:"Heavy snow fall",77:"Snow grains",80:"Slight rain showers",
  81:"Moderate rain showers",82:"Violent rain showers",85:"Slight snow showers",86:"Heavy snow showers",
  95:"Thunderstorm",96:"Thunderstorm with slight hail",97:"Heavy thunderstorm",99:"Thunderstorm with heavy hail"
}

export function weatherAnswerPacket(utterance: string, goal: string, request: WeatherAnswerPacket["request"], data: import("../ports/weather.js").WeatherData): WeatherAnswerPacket {
  const { place, ...rest } = data
  const conditionRows = data.values.flatMap(row => {
    const code = row.values.condition
    return typeof code === "number" && Number.isInteger(code)
      ? [{ time: row.time, code, description: conditionDescriptions[code] ?? "Unknown condition code" }] : []
  })
  return { utterance, goal, request, data: { ...rest, conditionDescriptions: conditionRows,
    values: data.values.map(row => ({ time: row.time, localTime: weatherLocalTime(row.time, data.timezone), readings: Object.entries(row.values).map(([metric, value]) => ({ metric: metric as typeof WeatherMetric.Type, value,
      unit: row.units[metric] ?? "", localTime: (metric === "sunrise" || metric === "sunset") && typeof value === "string"
        ? weatherLocalTime(value, data.timezone) : null })) })),
    place: { name: place.name, ...(place.admin1 ? { admin1: place.admin1 } : {}), country: place.country, timezone: place.timezone } } }
}

/** Keep validation here so injected weather adapters cannot smuggle an unbounded prompt. */
export const decodeWeatherAnswerPacket = Schema.decodeUnknownOption(WeatherAnswerPacketSchema, { onExcessProperty: "error" })
export const decodeWeatherAnswer = Schema.decodeUnknownOption(WeatherAnswerSchema, { onExcessProperty: "error" })
