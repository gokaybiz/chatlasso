import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { makeOpenMeteoWeather } from "../src/adapters/weather/open-meteo.js"
import type { WeatherPlace } from "../src/core/ports/weather.js"

const place: WeatherPlace = {
  id: "1", name: "Stockholm", country: "Sweden", countryCode: "SE", latitude: 59.3, longitude: 18.0,
  timezone: "Europe/Stockholm", kind: "populated"
}
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const current = (updates: Record<string, unknown> = {}) => ({
  timezone: "Europe/Stockholm", utc_offset_seconds: 3600,
  current: { time: 1735689600, temperature_2m: 0, apparent_temperature: null, weather_code: 0, precipitation: 0, wind_speed_10m: 0, ...updates.current as object },
  current_units: { temperature_2m: "°C", apparent_temperature: "°C", weather_code: "wmo code", precipitation: "mm", wind_speed_10m: "km/h", ...updates.current_units as object }
})
const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect, { signal: AbortSignal.timeout(2_000) })

test("forecast URLs are fixed, explicitly bounded, and preserve valid null/zero/negative values", async () => {
  let requested!: URL
  let init!: RequestInit
  const service = makeOpenMeteoWeather({ fetch: async (input, options) => {
    requested = new URL(String(input)); init = options!
    return response(current())
  }, now: () => 1_735_689_600_000 })
  const result = await run(service.forecast(place, { mode: "current", units: "metric", metrics: ["temperature", "feelsLike", "condition", "precipitation", "windSpeed"] }))
  assert.equal(requested.origin, "https://api.open-meteo.com")
  assert.equal(requested.pathname, "/v1/forecast")
  assert.equal(requested.searchParams.get("timeformat"), "unixtime")
  assert.equal(init.redirect, "error")
  assert.equal(result.values[0]!.values.temperature, 0)
  assert.equal(result.values[0]!.values.feelsLike, null)
  assert.equal(result.values[0]!.values.windSpeed, 0)
  assert.equal(result.source, "Open-Meteo")
  assert.equal(result.sourceUrl, "https://open-meteo.com/")
  assert.equal(result.fetchedAt, "2025-01-01T00:00:00.000Z")
})

test("geocoder bounds queries and distinguishes country, populated place, and prefix-only regions", async () => {
  let requested!: URL
  const service = makeOpenMeteoWeather({ fetch: async input => {
    requested = new URL(String(input))
    return response({ results: [
      { id: 1, name: "Sweden", latitude: 62, longitude: 15, timezone: "Europe/Stockholm", feature_code: "PCLI", country_code: "SE", country: "Sweden" },
      { id: 2, name: "Stockholm", latitude: 59.3, longitude: 18, timezone: "Europe/Stockholm", feature_code: "PPLC", country_code: "SE", country: "Sweden" },
      { id: 3, name: "Stockholmen", latitude: 59, longitude: 18, timezone: "Europe/Stockholm", feature_code: "ISL", country_code: "SE", country: "Sweden" }
    ] })
  } })
  const places = await run(service.search("  Stockholm  ", "se", "sv-SE"))
  assert.deepEqual(places.map(row => row.kind), ["country", "populated", "region"])
  assert.equal(requested.origin, "https://geocoding-api.open-meteo.com")
  assert.equal(requested.pathname, "/v1/search")
  assert.equal(requested.searchParams.get("count"), "5")
  assert.equal(requested.searchParams.get("countryCode"), "SE")
  assert.equal(requested.searchParams.get("name"), "Stockholm")
})

test("hourly and daily arrays validate lengths and convert provider timestamps without claiming DST-aware daily bounds", async () => {
  let call = 0, requested!: URL
  const service = makeOpenMeteoWeather({ now: () => 1_735_689_900_000, fetch: async input => {
    requested = new URL(String(input))
    call++
    return call === 1 ? response({ timezone: place.timezone, utc_offset_seconds: 7200,
      hourly: { time: [1735689600, 1735693200, 1735696800, 1735700400], temperature_2m: [99, 0, -2, -3] }, hourly_units: { temperature_2m: "°C" } })
      : response({ timezone: place.timezone, utc_offset_seconds: 7200,
        daily: { time: [1735682400], temperature_2m_min: [null], temperature_2m_max: [0], precipitation_sum: [0], snowfall_sum: [null] },
        daily_units: { temperature_2m_min: "°C", temperature_2m_max: "°C", precipitation_sum: "mm", snowfall_sum: "cm" } })
  } })
  const hourly = await run(service.forecast(place, { mode: "hourly", units: "metric", hours: 2, metrics: ["temperature"] }))
  assert.equal(requested.searchParams.get("forecast_hours"), "4")
  assert.equal(hourly.values.length, 2)
  assert.equal(hourly.values[0]!.time, "2025-01-01T01:00:00.000Z")
  assert.equal(hourly.values[1]!.time, "2025-01-01T02:00:00.000Z")
  assert.equal(hourly.validFrom, hourly.values[0]!.time)
  assert.equal(hourly.validTo, hourly.values[1]!.time)
  assert.equal(hourly.values[1]!.values.temperature, -2)
  const daily = await run(service.forecast(place, { mode: "daily", units: "metric", days: 1, metrics: ["temperatureMin", "temperatureMax", "precipitation", "snowfall"] }))
  assert.equal(daily.values[0]!.time, "2025-01-01")
  assert.equal(daily.values[0]!.values.temperatureMin, null)
  assert.equal(daily.values[0]!.values.precipitation, 0)
})

test("daily precipitation probability maps to the max wire field and blank UV units normalize safely", async () => {
  let requested!: URL
  const service = makeOpenMeteoWeather({ now: () => 1_735_689_900_000, fetch: async input => {
    requested = new URL(String(input))
    return response({ timezone: place.timezone, utc_offset_seconds: 3600,
      daily: { time: [1735689600], precipitation_probability_max: [65], uv_index_max: [0] },
      daily_units: { precipitation_probability_max: "%", uv_index_max: "" } })
  } })
  const result = await run(service.forecast(place, { mode: "daily", units: "metric", days: 1, metrics: ["precipitationProbability", "uvIndex"] }))
  assert.equal(requested.searchParams.get("daily"), "precipitation_probability_max,uv_index_max")
  assert.equal(result.values[0]!.values.precipitationProbability, 65)
  assert.equal(result.values[0]!.units.uvIndex, "index")
  assert.equal(result.values[0]!.values.uvIndex, 0)
})

test("metric bindings drive mode-specific request fields, values, units, and local rejection", async () => {
  let requested!: URL
  const service = makeOpenMeteoWeather({ now: () => 1_735_689_900_000, fetch: async input => {
    requested = new URL(String(input))
    return response({ timezone: place.timezone, utc_offset_seconds: 3600,
      hourly: { time: [1735689600, 1735693200, 1735696800], precipitation_probability: [10, 65, 80] },
      hourly_units: { precipitation_probability: "%" } })
  } })
  const result = await run(service.forecast(place, { mode: "hourly", units: "metric", hours: 1, metrics: ["precipitationProbability"] }))
  assert.equal(requested.searchParams.get("hourly"), "precipitation_probability")
  assert.equal(result.values[0]!.values.precipitationProbability, 65)
  assert.equal(result.values[0]!.units.precipitationProbability, "%")

  let calls = 0
  const unsupported = makeOpenMeteoWeather({ fetch: async () => { calls++; return response(current()) } })
  await assert.rejects(run(unsupported.forecast(place, { mode: "current", units: "metric", metrics: ["precipitationProbability"] })), /Weather service unavailable/)
  assert.equal(calls, 0)
})

test("imperial units accept provider mp/h and visibility ft, but reject contradictory units", async () => {
  const service = makeOpenMeteoWeather({ fetch: async () => response({
    timezone: place.timezone, utc_offset_seconds: 0,
    current: { time: 1735689600, wind_speed_10m: 0, visibility: 100 },
    current_units: { wind_speed_10m: "mp/h", visibility: "ft" }
  }) })
  const value = await run(service.forecast(place, { mode: "current", units: "imperial", metrics: ["windSpeed", "visibility"] }))
  assert.equal(value.values[0]!.units.windSpeed, "mph")
  const broken = makeOpenMeteoWeather({ fetch: async () => response({
    timezone: place.timezone, utc_offset_seconds: 0,
    current: { time: 1735689600, wind_speed_10m: 0 }, current_units: { wind_speed_10m: "km/h" }
  }) })
  await assert.rejects(run(broken.forecast(place, { mode: "current", units: "imperial", metrics: ["windSpeed"] })), /Weather service unavailable/)
})

test("HTTP errors, provider errors, malformed schemas, oversized bodies, and invalid periods fail closed", async () => {
  for (const fetch of [
    async () => response({}, 429),
    async () => response({ error: true, reason: "private server detail" }, 400),
    async () => response({ timezone: place.timezone, utc_offset_seconds: 0, current: { time: "bad" }, current_units: {} }),
    async () => new Response("x".repeat(256 * 1024 + 1))
  ]) {
    const service = makeOpenMeteoWeather({ fetch: fetch as typeof globalThis.fetch })
    await assert.rejects(run(service.forecast(place, { mode: "current", units: "metric", metrics: ["temperature"] })), /Weather service unavailable/)
  }
  const service = makeOpenMeteoWeather({ fetch: async () => response(current()) })
  await assert.rejects(run(service.forecast(place, { mode: "hourly", units: "metric", hours: 73, metrics: ["temperature"] })), /Weather service unavailable/)
  const shortArray = makeOpenMeteoWeather({ fetch: async () => response({ timezone: place.timezone, utc_offset_seconds: 0,
    hourly: { time: [1735689600, 1735693200], temperature_2m: [0] }, hourly_units: { temperature_2m: "°C" } }) })
  await assert.rejects(run(shortArray.forecast(place, { mode: "hourly", units: "metric", hours: 2, metrics: ["temperature"] })), /Weather service unavailable/)
})

test("cache is bounded by expiry and cached forecast retains original fetchedAt", async () => {
  let now = 1_735_689_600_000, calls = 0
  const service = makeOpenMeteoWeather({ now: () => now, fetch: async () => { calls++; return response(current()) } })
  const query = { mode: "current" as const, units: "metric" as const, metrics: ["temperature"] as const }
  const first = await run(service.forecast(place, query))
  now += 60_000
  const hit = await run(service.forecast(place, query))
  assert.equal(calls, 1)
  assert.equal(hit.fetchedAt, first.fetchedAt)
  now += 5 * 60_000
  await run(service.forecast(place, query))
  assert.equal(calls, 2)
})

test("future hourly points and temporal cache frames are exact without renewing same-frame hits", async () => {
  let now = Date.parse("2025-01-01T00:59:00Z"), calls = 0
  const service = makeOpenMeteoWeather({ now: () => now, fetch: async input => {
    calls++
    const request = new URL(String(input))
    assert.equal(request.searchParams.get("forecast_hours"), "4")
    const first = Math.floor(now / 3_600_000) * 3600
    return response({ timezone: place.timezone, utc_offset_seconds: 0,
      hourly: { time: [first, first + 3600, first + 7200, first + 10800], temperature_2m: [8, 1, 2, 3] }, hourly_units: { temperature_2m: "°C" } })
  } })
  const query = { mode: "hourly" as const, units: "metric" as const, hours: 2, metrics: ["temperature"] as const }
  const first = await run(service.forecast(place, query))
  const sameFrame = await run(service.forecast(place, query))
  assert.equal(calls, 1)
  assert.equal(sameFrame.fetchedAt, first.fetchedAt)
  assert.deepEqual(first.values.map(row => row.time), ["2025-01-01T01:00:00.000Z", "2025-01-01T02:00:00.000Z"])
  now += 2 * 60_000
  const nextFrame = await run(service.forecast(place, query))
  assert.equal(calls, 2)
  assert.deepEqual(nextFrame.values.map(row => row.time), ["2025-01-01T02:00:00.000Z", "2025-01-01T03:00:00.000Z"])
})

test("hourly user limit remains 72 while fetching 74 validated wire rows", async () => {
  let requested = ""
  const now = Date.parse("2025-01-01T00:05:00Z"), start = Math.floor(now / 3_600_000) * 3600
  const service = makeOpenMeteoWeather({ now: () => now, fetch: async input => {
    requested = new URL(String(input)).searchParams.get("forecast_hours")!
    const time = Array.from({ length: 74 }, (_value, index) => start + index * 3600)
    return response({ timezone: place.timezone, utc_offset_seconds: 0,
      hourly: { time, temperature_2m: time.map((_time, index) => index) }, hourly_units: { temperature_2m: "°C" } })
  } })
  const result = await run(service.forecast(place, { mode: "hourly", units: "metric", hours: 72, metrics: ["temperature"] }))
  assert.equal(requested, "74")
  assert.equal(result.values.length, 72)
  assert.equal(result.values[0]!.time, "2025-01-01T01:00:00.000Z")
  assert.equal(result.values[71]!.time, "2025-01-04T00:00:00.000Z")
})

test("daily cache follows selected IANA civil midnight and validates dimensions and chronology", async () => {
  let now = Date.parse("2025-01-01T22:59:00Z"), calls = 0
  const daily = makeOpenMeteoWeather({ now: () => now, fetch: async () => {
    calls++
    const localDate = new Intl.DateTimeFormat("en-CA", { timeZone: place.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now)
    const time = Math.floor(Date.parse(`${localDate}T00:00:00Z`) / 1000) - 3600
    return response({ timezone: place.timezone, utc_offset_seconds: 3600,
      daily: { time: [time], temperature_2m_min: [-1] }, daily_units: { temperature_2m_min: "°C" } })
  } })
  const query = { mode: "daily" as const, units: "metric" as const, days: 1, metrics: ["temperatureMin"] as const }
  assert.equal((await run(daily.forecast(place, query))).values[0]!.time, "2025-01-01")
  now += 2 * 60_000
  assert.equal((await run(daily.forecast(place, query))).values[0]!.time, "2025-01-02")
  assert.equal(calls, 2)

  for (const body of [
    { hourly: { time: [1735689600, 1735696800, 1735700400, 1735704000], temperature_2m: [0, 1, 2, 3] }, hourly_units: { temperature_2m: "°C" } },
    { hourly: { time: [1735689600, 1735693200, 1735693200, 1735696800], temperature_2m: [0, 1, 2, 3] }, hourly_units: { temperature_2m: "°C" } }
  ]) {
    const malformed = makeOpenMeteoWeather({ now: () => Date.parse("2025-01-01T00:05:00Z"), fetch: async () => response({ timezone: place.timezone, utc_offset_seconds: 0, ...body }) })
    await assert.rejects(run(malformed.forecast(place, { mode: "hourly", units: "metric", hours: 2, metrics: ["temperature"] })), /Weather service unavailable/)
  }
  for (const [updates, unit] of [[{ relative_humidity_2m: 101 }, { relative_humidity_2m: "%" }], [{ wind_speed_10m: -1 }, { wind_speed_10m: "km/h" }], [{ precipitation: -1 }, { precipitation: "mm" }], [{ weather_code: 999 }, { weather_code: "wmo code" }]] as const) {
    const invalid = makeOpenMeteoWeather({ fetch: async () => response(current({ current: updates, current_units: unit })) })
    const metric = Object.keys(updates)[0]!
    const publicMetric = ({ relative_humidity_2m: "humidity", wind_speed_10m: "windSpeed", precipitation: "precipitation", weather_code: "condition" } as const)[metric as keyof typeof updates]
    await assert.rejects(run(invalid.forecast(place, { mode: "current", units: "metric", metrics: [publicMetric] })), /Weather service unavailable/)
  }
  const valid = makeOpenMeteoWeather({ fetch: async () => response(current({ current: { temperature_2m: -1, relative_humidity_2m: 0, precipitation: null, wind_speed_10m: 0 }, current_units: { relative_humidity_2m: "%" } })) })
  const preserved = await run(valid.forecast(place, { mode: "current", units: "metric", metrics: ["temperature", "humidity", "precipitation", "windSpeed"] }))
  assert.deepEqual(preserved.values[0]!.values, { temperature: -1, humidity: 0, precipitation: null, windSpeed: 0 })
})

test("interruption aborts the injected transport", async () => {
  let aborted = false
  const service = makeOpenMeteoWeather({ fetch: async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")) }, { once: true })
  }) })
  await assert.rejects(Effect.runPromise(service.search("Stockholm", undefined, "en"), { signal: AbortSignal.timeout(20) }))
  assert.equal(aborted, true)
})

test("fractional-offset forecasts exclude elapsed instants and invalidate a cached point within the UTC hour", async () => {
  const localPlace = { ...place, timezone: "Asia/Kathmandu" }
  let now = Date.parse("2025-01-01T20:14:00Z"), calls = 0
  const service = makeOpenMeteoWeather({ now: () => now, fetch: async input => {
    calls++
    assert.equal(new URL(String(input)).searchParams.get("forecast_hours"), "4")
    // Observed provider shape: two elapsed instants are possible after the :15 boundary.
    const start = Date.parse("2025-01-01T19:15:00Z") / 1000
    return response({ timezone: localPlace.timezone, utc_offset_seconds: 20700,
      hourly: { time: Array.from({ length: 4 }, (_, i) => start + i * 3600), temperature_2m: [0, 1, 2, 3] },
      hourly_units: { temperature_2m: "°C" } })
  } })
  const query = { mode: "hourly" as const, units: "metric" as const, hours: 2, metrics: ["temperature"] as const }
  assert.equal((await run(service.forecast(localPlace, query))).validFrom, "2025-01-01T20:15:00.000Z")
  now += 2 * 60_000
  const result = await run(service.forecast(localPlace, query))
  assert.equal(calls, 2)
  assert.deepEqual(result.values.map(row => row.time), ["2025-01-01T21:15:00.000Z", "2025-01-01T22:15:00.000Z"])
})

test("daily labels follow documented fixed request-time offset across spring and autumn DST changes", async () => {
  // Official forecast docs: daily boundaries retain the request-time offset throughout the response.
  for (const [instant, offset, firstDate, expected] of [
    ["2025-03-29T12:00:00Z", 3600, "2025-03-29", ["2025-03-29", "2025-03-30", "2025-03-31"]],
    ["2025-10-25T12:00:00Z", 7200, "2025-10-25", ["2025-10-25", "2025-10-26", "2025-10-27"]]
  ] as const) {
    const start = Date.parse(firstDate + "T00:00:00Z") / 1000 - offset
    const service = makeOpenMeteoWeather({ now: () => Date.parse(instant), fetch: async () => response({
      timezone: place.timezone, utc_offset_seconds: offset,
      daily: { time: [start, start + 86400, start + 172800], temperature_2m_min: [-1, 0, 1] },
      daily_units: { temperature_2m_min: "°C" }
    }) })
    const data = await run(service.forecast(place, { mode: "daily", units: "metric", days: 3, metrics: ["temperatureMin"] }))
    assert.deepEqual(data.values.map(row => row.time), expected)
    assert.equal(data.validTo, expected[2])
  }
})

test("malformed solar instants remain typed service failures during normalization", async () => {
  const service = makeOpenMeteoWeather({ now: () => Date.parse("2025-01-01T12:00:00Z"), fetch: async () => response({
    timezone: place.timezone, utc_offset_seconds: 3600,
    daily: { time: [1735686000], sunrise: [1e100] }, daily_units: { sunrise: "unixtime" }
  }) })
  await assert.rejects(run(service.forecast(place, { mode: "daily", units: "metric", days: 1, metrics: ["sunrise"] })), /Weather service unavailable or returned invalid data/)
})
