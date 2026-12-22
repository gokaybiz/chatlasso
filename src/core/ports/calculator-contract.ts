import type { CalculationRequest, CalculationResult } from "./calculator.js"

// Use the runtime's generated CLDR currency metadata instead of a Core-maintained
// vocabulary. Calculator adapters still attest actual support and rates per request.
const CURRENCY_CODES = new Set(Intl.supportedValuesOf("currency"))

/** Currency codes are extracted only from explicit, uppercase ISO-like tokens. */
export const expressionCurrencies = (expression: string) =>
  [...new Set((expression.match(/\b[A-Z]{3}\b/g) ?? []).filter(code => CURRENCY_CODES.has(code)))]

export const conversionTarget = (expression: string) => expression.trim().match(/->\s*(.+)$/u)?.[1]?.trim()

/** Candidate syntax for a same-currency ratio; the calculator still validates full expression semantics. */
export const dimensionlessCurrencyRatio = (expression: string): boolean => {
  if (conversionTarget(expression) || !expression.includes("/")) return false
  const matches = expression.match(/\b[A-Z]{3}\b/g) ?? []
  const unique = expressionCurrencies(expression)
  return unique.length === 1 && matches.length >= 2 && matches.every(code => code === unique[0])
}

/** A currency quotient with an explicit percent target is allowed; raw mixed ratios are not. */
export const currencyPercentRatio = (expression: string): boolean => {
  if (conversionTarget(expression) !== "%") return false
  const source = expression.slice(0, expression.lastIndexOf("->"))
  if (!source.includes("/") && !/^\s*percentage_change\s*\(.+,.+\)\s*$/u.test(source)) return false
  const matches = source.match(/\b[A-Z]{3}\b/g) ?? []
  const unique = expressionCurrencies(source)
  return unique.length >= 1 && matches.length >= 2 && matches.every(code => unique.includes(code))
}
export const finiteScalar = (value: string): boolean => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value))

export const resultUnit = (value: string) => value.trim().match(/\s([^\s]+)$/u)?.[1]
export const canonicalUnit = (unit: string) => unit.replaceAll("²", "^2").replaceAll("³", "^3").replaceAll("⁻¹", "^-1").replaceAll("·", "*").replaceAll(/\s+/gu, "")

/** The adapter's conversion attestation never substitutes for an actual result unit. */
export function validRequestedResultUnit(request: CalculationRequest, result: CalculationResult): boolean {
  const target = conversionTarget(request.expression)
  if (!target) return request.currencies.length === 0
  const actual = resultUnit(result.value)
  if (!actual) return false
  if (request.currencies.length) return target === "%"
    ? currencyPercentRatio(request.expression) && actual === "%"
    : request.currencies.includes(target) && CURRENCY_CODES.has(target) && actual === target
  // Only the calculator knows whether a long name and a symbol denote the same unit.
  return actual === target || result.convertedTo === target
}
