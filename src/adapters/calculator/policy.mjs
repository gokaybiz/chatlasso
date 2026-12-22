import { units as listedUnits } from "./unit-vocabulary.mjs"

const fail = () => { throw new Error("Calculation rejected") }
const functions = {
  sqrt: [], cbrt: [], sin: [], cos: [], tan: [], asin: [], acos: [], atan: [], sinh: [], cosh: [], tanh: [],
  asinh: [], acosh: [], atanh: [], ln: [], log: [], log2: [], log10: [], exp: [], abs: [], floor: [], ceil: [],
  round: [], trunc: [], sqr: [], hypot: [], hypot2: [], hypot3: [], mod: [], gcd: [], lcm: [],
  circle_area: ["radius"], circle_circumference: ["radius"], sphere_area: ["radius"], sphere_volume: ["radius"],
  percentage_change: ["reference", "compared"], increase_by: [], decrease_by: []
}
const functionNames = new Set(Object.keys(functions))
export const functionGuidance = Object.freeze(Object.entries(functions).filter(([, args]) => args.length).map(([name, args]) =>
  Object.freeze({ function: name, arguments: Object.freeze(args) })))
const constants = new Set("pi e tau phi".split(" "))
const currencyAliases = new Set(["EUR", "eur", "euro", "euros", "€"])
const prefixes = new Set("q r y z a f p n u μ µ m c d da h k M G T P E Z Y R Q Ki Mi Gi Ti Pi Ei Zi Yi quecto ronto yocto zepto atto femto pico nano micro milli centi deci deca hecto kilo mega giga tera peta exa zetta yotta ronna quetta kibi mebi gibi tebi pebi exbi zebi yobi".split(" "))
const nonCurrencyUnits = [...listedUnits].filter(unit => !currencyAliases.has(unit))
const units = new Set(nonCurrencyUnits)
// Check prefixes on demand rather than allocating every combination in each worker.
function allowedIdentifier(token, currencyCodes) {
  if (functionNames.has(token) || constants.has(token) || units.has(token)) return true
  if (/^[A-Z]{3}$/.test(token) && currencyCodes.includes(token)) return true
  for (const prefix of prefixes) {
    if (token.startsWith(prefix) && units.has(token.slice(prefix.length))) return true
  }
  return false
}

const tokenize = expression => expression.match(/(?:\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?|\.\d(?:[\d_]*\d)?)(?:[eE][+-]?\d+)?|[\p{L}_][\p{L}\p{M}\p{N}_]*|[°µμΩ′″%€$£¥‰]|->|[+*/^(),-]/gu) ?? []

export function unsupportedIdentifiers(expression, currencyCodes) {
  return tokenize(expression).filter(token => /^[\p{L}_°µμΩ′″%€$£¥‰]/u.test(token) &&
    token !== "periods" && token !== "%" && !allowedIdentifier(token, currencyCodes))
}

export function validate(expression, currencyCodes = []) {
  if (typeof expression !== "string" || expression.length < 1 || expression.length > 256 || !/^[\p{L}\p{N}\p{M}\p{Zs}_.,+*/^(),%°µμΩ′″€$£¥‰>-]+$/u.test(expression)) fail()
  if (expression.includes("**")) fail()
  const percentTarget = /->\s*%\s*$/.test(expression)
  const tokens = tokenize(expression)
  if (!tokens.length || tokens.length > 96 || tokens.join("") !== expression.replace(/\s+/gu, "")) fail()
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (/^(?:\d|\.)/.test(token)) {
      if (/__|^_|_$|_\.|\._|(?:^|\D)_|_(?:\D|$)/.test(token)) fail()
      const n = Number(token.replaceAll("_", ""))
      if (!Number.isFinite(n) || Math.abs(n) > 1e12 || /[eE][+-]?(?:\d{3,}|[2-9]\d)/.test(token)) fail()
    } else if (token === "%") {
      const target = percentTarget && i === tokens.length - 1 && tokens[i - 1] === "->"
      const literal = /^(?:\d|\.)/.test(tokens[i - 1] ?? "") &&
        (i === tokens.length - 1 || /^(?:[+*/,-]|\)|->)$/.test(tokens[i + 1]))
      if (!target && !literal) fail()
    } else if (/^[\p{L}_°µμΩ′″€$£¥‰]/u.test(token)) {
      if (!allowedIdentifier(token, currencyCodes)) fail()
      if (functionNames.has(token) ? tokens[i + 1] !== "(" : tokens[i + 1] === "(") fail()
    } else if (token === "(") { if (++depth > 16) fail() }
    else if (token === ")") { if (--depth < 0) fail() }
    else if (!/^(?:->|[+*/^,-])$/.test(token)) fail()
  }
  if (depth !== 0 || /(?:\+|\*|\/|\^|,|->|-)\s*$/.test(expression)) fail()
}
