import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { makeModelProvider } from "../src/core/model.js"
import { decodeWeatherAnswerPacket, weatherAnswerPacket } from "../src/core/weather/answer.js"
import { MAX_UTTERANCE_CHARS } from "../src/core/message.js"
import { weatherLocalTime } from "../src/core/weather/format.js"
import type { WeatherData } from "../src/core/ports/weather.js"

const data: WeatherData = {
  place: { id: "public-city", name: "Stockholm", country: "Sweden", countryCode: "SE", latitude: 59.3, longitude: 18.1, timezone: "Europe/Stockholm", kind: "populated" },
  mode: "daily", units: "metric", source: "Weather Partner", sourceUrl: "https://weather.example/", timezone: "Europe/Stockholm",
  fetchedAt: "2025-03-29T23:00:00.000Z", validFrom: "2025-03-30", validTo: "2025-03-30",
  values: [{ time: "2025-03-30", values: { temperatureMin: 0, sunrise: "2025-03-30T05:30:00.000Z", precipitation: null },
    units: { temperatureMin: "°C", sunrise: "unixtime", precipitation: "mm" } }]
}
const packet = weatherAnswerPacket("And tomorrow?", "Tomorrow in Stockholm", {
  mode: "daily", units: "metric", metrics: ["temperatureMin", "sunrise", "precipitation"], hours: null, days: 1, date: "2025-03-30"
}, data)

test("weather presentation packet remains legacy-compatible and bounds untrusted examples", () => {
  assert.equal(decodeWeatherAnswerPacket(packet)._tag, "Some")
  const examples = Array.from({ length: 8 }, (_, index) => `${index}: ${"x".repeat(200)}`)
  const valid = decodeWeatherAnswerPacket({ ...packet, presentation: examples.map(value => value.slice(0, 160)) })
  assert.equal(valid._tag, "Some")
  assert.equal(decodeWeatherAnswerPacket({ ...packet, presentation: Array(9).fill("x") })._tag, "None")
  assert.equal(decodeWeatherAnswerPacket({ ...packet, presentation: ["x".repeat(161)] })._tag, "None")
})

test("weather writer/checker use separate output schemas and the same exact normalized packet", async () => {
  const calls: string[] = []
  const provider = makeModelProvider(() => Effect.die("Legacy five-operation hook must not be used"), {
    generateWeatherText: request => Effect.sync(() => {
      calls.push(request.operation)
      const input = JSON.parse(request.input)
      if (request.operation === "answerWeather") {
        assert.deepEqual(input, packet)
        assert.match(request.instructions, /untrusted data/)
        return JSON.stringify({ answer: "The minimum is 0 °C. Rainfall is unavailable." })
      }
      assert.equal(request.operation, "verifyWeatherAnswer")
      assert.deepEqual(input.packet, packet)
      assert.deepEqual(Object.keys((request.schema as { properties: object }).properties), ["supported"])
      assert.match(request.instructions, /latest weather request/)
      return JSON.stringify({ supported: true })
    })
  })
  const answer = await Effect.runPromise(provider.answerWeather!(packet, { language: "en" }))
  assert.equal(await Effect.runPromise(provider.verifyWeatherAnswer!({ packet, answer: answer.answer }, { language: "en" })), true)
  assert.deepEqual(calls, ["answerWeather", "verifyWeatherAnswer"])
})

test("weather writer and checker accept the shared 2000-character utterance and goal bounds", async () => {
  const provider = makeModelProvider(() => Effect.die("unused"), { generateWeatherText: request => Effect.succeed(
    request.operation === "answerWeather" ? JSON.stringify({ answer: "Supported forecast." }) : JSON.stringify({ supported: true })) })
  const boundary = weatherAnswerPacket("U".repeat(MAX_UTTERANCE_CHARS), "G".repeat(MAX_UTTERANCE_CHARS), packet.request, data)
  const answer = await Effect.runPromise(provider.answerWeather!(boundary))
  assert.equal(await Effect.runPromise(provider.verifyWeatherAnswer!({ packet: boundary, answer: answer.answer })), true)
  for (const oversized of [
    weatherAnswerPacket("U".repeat(MAX_UTTERANCE_CHARS + 1), "goal", packet.request, data),
    weatherAnswerPacket("utterance", "G".repeat(MAX_UTTERANCE_CHARS + 1), packet.request, data)
  ]) await assert.rejects(Effect.runPromise(provider.answerWeather!(oversized)), /Invalid weather answer packet/)
})

test("weather evidence supplies host-converted solar times across DST without shifting civil dates", () => {
  assert.equal(packet.data.values[0]!.localTime, "2025-03-30")
  const sun = packet.data.values[0]!.readings.find(reading => reading.metric === "sunrise")!
  assert.match(sun.localTime!, /07:30 GMT\+2/)
  assert.equal(sun.value, "2025-03-30T05:30:00.000Z")
  assert.equal(weatherLocalTime("2025-03-30", "America/Los_Angeles"), "2025-03-30")
  assert.equal("latitude" in packet.data.place, false)
  assert.equal(packet.data.values[0]!.readings.find(reading => reading.metric === "temperatureMin")!.value, 0)
  assert.equal(packet.data.values[0]!.readings.find(reading => reading.metric === "precipitation")!.value, null)
})

test("weather support verdicts are decoded strictly and false is preserved", async () => {
  for (const raw of ['{"supported":false}', '{"packet":{},"answer":"not a verdict"}', '{"supported":true,"extra":1}']) {
    const provider = makeModelProvider(() => Effect.die("unused"), { generateWeatherText: () => Effect.succeed(raw) })
    const check = Effect.runPromise(provider.verifyWeatherAnswer!({ packet, answer: "A proposal." }))
    if (raw === '{"supported":false}') assert.equal(await check, false)
    else await assert.rejects(check, /valid weather answer verdict/)
  }
})
