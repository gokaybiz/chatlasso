import { readFile } from "node:fs/promises"
import { initSync, Numbat, FormatType } from "./vendor/numbat.mjs"

const MAX_WASM = 4 * 1024 * 1024
import { validate } from "./policy.mjs"
const fail = () => { throw new Error("Calculation rejected") }

function cleanResult(html) {
  const match = /^\s*<span class="numbat-operator">=<\/span> <span class="numbat-value">([^<>\r\n]{1,64})<\/span>(?: <span class="numbat-unit">([^<>\r\n]{1,48})<\/span>)?(?:<span class="numbat-dimmed">    \[<\/span><span class="numbat-type-identifier">[A-Za-z][A-Za-z ]{0,31}<\/span><span class="numbat-dimmed">\]<\/span>)?\n$/.exec(html)
  if (!match) fail()
  const value = match[1].trim().replaceAll(/(?<=\d)_(?=\d)/g, "")
  if (!/^[+-]?(?:\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?|\.\d(?:[\d_]*\d)?)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value))) fail()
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
    const result = cleanResult(numbat.interpret(expression).output).replace(/ ([€$¥£])$/, (_, symbol) =>
      ` ${{ '€': 'EUR', '$': 'USD', '¥': 'JPY', '£': 'GBP' }[symbol]}`)
    parentPort.postMessage({ ok: true, value: result })
  } catch {
    parentPort.postMessage({ ok: false })
  }
})

import { parentPort } from "node:worker_threads"
if (!parentPort) fail()
