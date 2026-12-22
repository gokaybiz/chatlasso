import { Effect } from "effect"
import { Worker } from "node:worker_threads"
import { functionGuidance, unsupportedIdentifiers, validate } from "./policy.mjs"
import type { CalculationRequest, CalculatorService } from "../../core/ports/calculator.js"
import { conversionTarget, currencyPercentRatio, dimensionlessCurrencyRatio, expressionCurrencies, finiteScalar, resultUnit } from "../../core/ports/calculator-contract.js"

const ECB_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"
const MAX_XML_BYTES = 64 * 1024
const FETCH_TIMEOUT_MS = 4_000
const CALCULATION_TIMEOUT_MS = 2_000
const CACHE_TTL_MS = 30 * 60_000
const MAX_CURRENCIES = 6
const MAX_WAITING = 16
const failed = () => new Error("Calculation unavailable or invalid.")
type Fetcher = typeof fetch
export interface NumbatCalculatorOptions {
  readonly fetch?: Fetcher
  readonly now?: () => number
}
type Rates = { readonly date: string; readonly xml: string; readonly fetchedAt: number; readonly codes: ReadonlySet<string> }

function boundedCache() {
  let value: Rates | undefined
  return {
    get(now: number) { return value && now >= value.fetchedAt && now - value.fetchedAt < CACHE_TTL_MS ? value : undefined },
    put(next: Rates) { value = next }
  }
}

async function readBounded(response: Response) {
  if (!response.ok || response.body === null) throw failed()
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_XML_BYTES) { await reader.cancel(); throw failed() }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
}

function parseRates(xml: string, now: number): Rates {
  if (/(?:="[^"'<>]*'|='[^"'<>]*")/.test(xml)) throw failed()
  const shape = /^\s*(?:<\?xml version="1\.0" encoding="UTF-8"\?>\s*)?<gesmes:Envelope\b(?=[^>]*xmlns:gesmes=["']http:\/\/www\.gesmes\.org\/xml\/2002-08-01["'])(?=[^>]*xmlns=["']http:\/\/www\.ecb\.int\/vocabulary\/2002-08-01\/eurofxref["'])[^>]*>\s*(?:<gesmes:subject>[^<]{1,80}<\/gesmes:subject>\s*)?(?:<gesmes:Sender>\s*<gesmes:name>[^<]{1,80}<\/gesmes:name>\s*<\/gesmes:Sender>\s*)?<Cube>\s*<Cube time=["']\d{4}-\d{2}-\d{2}["']>\s*(?:<Cube currency=["'][A-Z]{3}["'] rate=["'][0-9]+(?:\.[0-9]+)?["']\s*\/>\s*)+<\/Cube>\s*<\/Cube>\s*<\/gesmes:Envelope>\s*$/
  if (xml.length > MAX_XML_BYTES || /<!DOCTYPE|<!ENTITY/i.test(xml) || !shape.test(xml)) throw failed()
  const dates = [...xml.matchAll(/<Cube\s+time=["'](\d{4}-\d{2}-\d{2})["']\s*>/g)]
  if (dates.length !== 1) throw failed()
  const date = dates[0]![1]!
  const day = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date || day > now || now - day > 7 * 86_400_000) throw failed()
  const codes = new Set(["EUR"])
  const seen = new Set<string>()
  const rows: string[] = []
  for (const match of xml.matchAll(/<Cube\s+currency=["']([A-Z]{3})["']\s+rate=["']([0-9]+(?:\.[0-9]+)?)[\'"]\s*\/>/g)) {
    const code = match[1]!, rate = Number(match[2])
    if (seen.has(code) || code === "EUR" || !Number.isFinite(rate) || rate <= 0 || rate > 1e9) throw failed()
    seen.add(code); codes.add(code); rows.push(`<Cube currency="${code}" rate="${rate}"/>`)
  }
  if (!seen.size || (xml.match(/<Cube\s+currency=/g) ?? []).length !== seen.size) throw failed()
  const cleanXml = `<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube><Cube time="${date}">${rows.join("")}</Cube></Cube></gesmes:Envelope>`
  return { date, xml: cleanXml, fetchedAt: now, codes }
}

function validateRequest(request: CalculationRequest): string[] {
  if (!request || typeof request.expression !== "string" || !Array.isArray(request.currencies) || request.currencies.length > MAX_CURRENCIES) throw failed()
  const codes = Array.from(request.currencies)
  if (request.expression.length < 1 || request.expression.length > 256 || codes.some(code => typeof code !== "string" || !/^[A-Z]{3}$/.test(code)) || new Set(codes).size !== codes.length) throw failed()
  const unique = expressionCurrencies(request.expression)
  if (unique.length !== codes.length || unique.some(code => !codes.includes(code))) throw failed()
  validate(request.expression, codes)
  if (codes.length && !codes.includes(conversionTarget(request.expression) ?? "") && !dimensionlessCurrencyRatio(request.expression) && !currencyPercentRatio(request.expression)) throw failed()
  return codes
}

function validStep(expression: string, currencies: readonly string[]): boolean {
  const found = expressionCurrencies(expression)
  if (found.some(code => !currencies.includes(code))) return false
  validate(expression, found)
  const target = conversionTarget(expression)
  return !found.length || (!!target && (target === "%" ? currencyPercentRatio(expression) : found.includes(target))) || dimensionlessCurrencyRatio(expression) || currencyPercentRatio(expression)
}

function preflight(request: CalculationRequest, expressions: readonly string[] = []): readonly string[] {
  const rejected: string[] = []
  try { validateRequest(request) } catch { rejected.push(typeof request?.expression === "string" ? request.expression.slice(0, 256) : "") }
  const currencies = Array.isArray(request?.currencies) ? request.currencies : []
  for (const expression of expressions.slice(0, 6)) {
    try {
      if (typeof expression !== "string" || !validStep(expression, currencies)) rejected.push(typeof expression === "string" ? expression.slice(0, 256) : "")
    } catch { rejected.push(typeof expression === "string" ? expression.slice(0, 256) : "") }
  }
  return rejected.slice(0, 6)
}

export function makeNumbatCalculator(options: NumbatCalculatorOptions = {}): CalculatorService {
  const fetcher = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const cache = boundedCache()
  let active = 0
  const waiting: Array<() => void> = []
  const acquire = async (signal: AbortSignal) => {
    if (signal.aborted) throw failed()
    if (active >= 2) {
      if (waiting.length >= MAX_WAITING) throw failed()
      await new Promise<void>((resolve, reject) => {
        const wake = () => { signal.removeEventListener("abort", abort); resolve() }
        const abort = () => { const i = waiting.indexOf(wake); if (i >= 0) waiting.splice(i, 1); reject(failed()) }
        waiting.push(wake); signal.addEventListener("abort", abort, { once: true })
      })
    }
    if (signal.aborted) throw failed()
    active++
    let released = false
    return () => { if (released) return; released = true; active--; waiting.shift()?.() }
  }
  const loadRates = async (signal: AbortSignal, codes: readonly string[]) => {
    const time = now(), cached = cache.get(time)
    if (cached) {
      if (codes.some(code => !cached.codes.has(code))) throw failed()
      return cached
    }
    const response = await fetcher(ECB_URL, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]), headers: { accept: "application/xml" } })
    const rates = parseRates(await readBounded(response), now())
    if (codes.some(code => !rates.codes.has(code))) throw failed()
    cache.put(rates)
    return rates
  }
  const runWorker = async (signal: AbortSignal, expression: string, currencies: readonly string[], rates?: Rates, expressions?: readonly string[]) => {
    const target = conversionTarget(expression)
    const dimensionlessRatio = dimensionlessCurrencyRatio(expression)
    const percentRatio = currencyPercentRatio(expression)
    const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      execArgv: []
    })
    return await new Promise<{ readonly value: string; readonly values?: readonly string[] }>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error, value?: string, values?: readonly string[]) => {
        if (settled) return
        settled = true; clearTimeout(timer); signal.removeEventListener("abort", abort)
        void worker.terminate()
        if (error || value === undefined) reject(failed()); else resolve({ value, ...(values && { values }) })
      }
      const abort = () => finish(failed())
      const timer = setTimeout(() => finish(failed()), CALCULATION_TIMEOUT_MS)
      signal.addEventListener("abort", abort, { once: true })
      worker.once("message", (message: unknown) => {
        if (typeof message !== "object" || message === null || !("ok" in message) || message.ok !== true || !("value" in message) || typeof message.value !== "string") finish(failed())
        else if (currencies.length && (dimensionlessRatio || percentRatio) && !finiteScalar(message.value.replace(/ %$/, ""))) finish(failed())
        else if (currencies.length && percentRatio && !message.value.endsWith(" %")) finish(failed())
        else if (currencies.length && !dimensionlessRatio && !percentRatio && (!target || !message.value.endsWith(` ${target}`))) finish(failed())
        else if (expressions && (!("values" in message) || !Array.isArray(message.values) || message.values.length !== expressions.length || message.values.some((value: unknown) => typeof value !== "string"))) finish(failed())
        else finish(undefined, message.value, expressions && "values" in message ? message.values as readonly string[] : undefined)
      })
      worker.once("error", () => finish(failed()))
      worker.once("exit", code => { if (code !== 0) finish(failed()) })
      worker.postMessage({ expression, ...(expressions && { expressions }), currencies, ratesXml: rates?.xml })
    })
  }
  const resultFor = (expression: string, value: string, rates?: Rates) => {
    const target = conversionTarget(expression)
    const actualUnit = resultUnit(value)
    const usesRates = expressionCurrencies(expression).length > 0
    return { value, ...(rates && usesRates ? { rateDate: rates.date } : {}), ...(!usesRates && target && actualUnit && actualUnit !== target ? { convertedTo: target } : {}) }
  }
  const calculateWithBreakdown: NonNullable<CalculatorService["calculateWithBreakdown"]> = (request, expressions) => Effect.tryPromise({
    try: async signal => {
      const snapshot = { expression: request.expression, currencies: request.currencies }
      const currencies = validateRequest(snapshot)
      if (!Array.isArray(expressions) || expressions.length > 5) throw failed()
      const supplementary = expressions.map(expression => {
        if (typeof expression !== "string") throw failed()
        const found = expressionCurrencies(expression)
        if (found.some(code => !currencies.includes(code))) throw failed()
        validate(expression, found)
        return expression
      })
      const release = await acquire(signal)
      try {
        const rates = currencies.length ? await loadRates(signal, currencies) : undefined
        const output = await runWorker(signal, snapshot.expression, currencies, rates, [snapshot.expression, ...supplementary])
        const values = output.values
        if (!values || values.length !== supplementary.length + 1) throw failed()
        for (const [index, expression] of supplementary.entries()) {
          const value = values[index + 1]!
          const target = conversionTarget(expression)
          const ratio = dimensionlessCurrencyRatio(expression)
          const percentRatio = currencyPercentRatio(expression)
          if (currencies.length && (ratio || percentRatio) && !finiteScalar(percentRatio ? value.replace(/ %$/, "") : value)) throw failed()
          if (percentRatio && currencies.length && !value.endsWith(" %")) throw failed()
          if (target && target !== "%" && currencies.length && !value.endsWith(` ${target}`)) throw failed()
        }
        return { result: resultFor(snapshot.expression, values[0]!, rates), steps: supplementary.map((expression, index) => resultFor(expression, values[index + 1]!, rates)) }
      } finally { release() }
    },
    catch: () => failed()
  })
  return {
    functionGuidance,
    publicCapabilities: Object.freeze(["Numbat: arithmetic, scientific calculations and unit conversions", "Dated European Central Bank reference exchange rates; not live trading quotes"]),
    preflight,
    unsupportedIdentifiers: expression => unsupportedIdentifiers(expression, expressionCurrencies(expression)),
    calculateWithBreakdown,
    calculate: (request: CalculationRequest) => Effect.tryPromise({
      try: async signal => {
        const snapshot = { expression: request.expression, currencies: request.currencies }
        const currencies = validateRequest(snapshot)
        const release = await acquire(signal)
        try {
          const rates = currencies.length ? await loadRates(signal, currencies) : undefined
          const output = await runWorker(signal, snapshot.expression, currencies, rates)
          const target = conversionTarget(snapshot.expression)
          const actualUnit = resultUnit(output.value)
          return { value: output.value, ...(rates ? { rateDate: rates.date } : {}), ...(!rates && target && actualUnit && actualUnit !== target ? { convertedTo: target } : {}) }
        } finally { release() }
      },
      catch: () => failed()
    })
  }
}
