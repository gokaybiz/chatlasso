import { readFile } from "node:fs/promises"
import { parentPort } from "node:worker_threads"
import { initSync, Numbat, FormatType } from "./vendor/numbat.mjs"
import { validate } from "./policy.mjs"

const MAX_WASM = 4 * 1024 * 1024
const RESULT_HTML = /^\s*<span class="numbat-operator">=<\/span> <span class="numbat-value">([^<>\r\n]{1,64})<\/span>(?: <span class="numbat-unit">([^<>\r\n]{1,48})<\/span>)?(?:<span class="numbat-dimmed">    \[<\/span>([^\r\n]+)<span class="numbat-dimmed">\]<\/span>)?\n$/
const DIMENSION_HTML = /^(?: ?<span class="numbat-(?:type-identifier">[A-Za-z][A-Za-z⁰¹²³⁴⁵⁶⁷⁸⁹⁻]{0,47}|operator">[×÷/()]|dimmed"> or )<\/span>)+$/u
const NUMERIC_RESULT = /^[+-]?(?:\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?|\.\d(?:[\d_]*\d)?)(?:e[+-]?\d+)?$/i
const fail = () => { throw new Error("Calculation rejected") }

function cleanResult(html) {
  if (html.length > 4096) fail()
  const match = RESULT_HTML.exec(html)
  if (!match || (match[3] && !DIMENSION_HTML.test(match[3]))) fail()
  const value = match[1].trim().replaceAll(/(?<=\d)_(?=\d)/g, "")
  if (!NUMERIC_RESULT.test(value) || !Number.isFinite(Number(value))) fail()
  return `${value}${match[2] ? ` ${match[2]}` : ""}`
}

parentPort.on("message", async ({ expression, currencies, ratesXml }) => {
  try {
    validate(expression, currencies)
    const wasm = await readFile(new URL("./vendor/numbat_wasm_bg.wasm", import.meta.url))
    if (wasm.byteLength > MAX_WASM) fail()
    initSync({ module: wasm })
    const numbat = Numbat.new(true, false, FormatType.Html)
    if (ratesXml) numbat.set_exchange_rates(ratesXml)
    let result = cleanResult(numbat.interpret(expression).output).replace(/ ([€$¥£])$/, (_, symbol) =>
      ` ${{ '€': 'EUR', '$': 'USD', '¥': 'JPY', '£': 'GBP' }[symbol]}`)
    const temperatureTarget = /->\s*(°[CF])\s*$/.exec(expression)?.[1]
    if (temperatureTarget && /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?$/i.test(result)) result += ` ${temperatureTarget}`
    parentPort.postMessage({ ok: true, value: result })
  } catch {
    parentPort.postMessage({ ok: false })
  }
})

if (!parentPort) fail()
