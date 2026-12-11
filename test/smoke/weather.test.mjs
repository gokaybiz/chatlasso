import assert from "node:assert/strict"
import { test } from "node:test"
import { makeOpenMeteoWeather } from "chat-lasso/adapters/weather/open-meteo"

test("public weather adapter export is usable without implicit network I/O", () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error("No implicit weather I/O") }
  try {
    const weather = makeOpenMeteoWeather()
    assert.equal(typeof weather.search, "function")
    assert.equal(typeof weather.forecast, "function")
    assert.equal(calls, 0)
  } finally { globalThis.fetch = original }
})
