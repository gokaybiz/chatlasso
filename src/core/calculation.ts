import { Option, Schema } from "effect"
import type { CalculationRequest, CalculationResult } from "./ports/calculator.js"

const Code = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))
export const CalculationCallSchema = Schema.Struct({
  expression: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  currencies: Schema.Array(Code).check(Schema.isMaxLength(6)),
  final: Schema.Boolean
})
export type CalculationCall = typeof CalculationCallSchema.Type
export const CalculationPlanSchema = Schema.Struct({
  kind: Schema.Literals(["calculate", "finish", "clarify", "unavailable"]),
  calls: Schema.Array(CalculationCallSchema).check(Schema.isMaxLength(6)),
  more: Schema.Boolean
})
export type CalculationPlan = typeof CalculationPlanSchema.Type
// Currency declarations are mechanically derived, never a second model prediction.
export const CalculationProposalSchema = Schema.Struct({
  ...CalculationPlanSchema.fields,
  calls: Schema.Array(Schema.Struct({ expression: CalculationCallSchema.fields.expression, final: Schema.Boolean })).check(Schema.isMaxLength(6))
})
const CURRENCY_CODES = new Set("AUD BGN BRL CAD CHF CNY CZK DKK EUR GBP HKD HUF IDR ILS INR ISK JPY KRW MXN MYR NOK NZD PHP PLN RON RUB SEK SGD THB TRY USD ZAR".split(" "))
export const expressionCurrencies = (expression: string) => [...new Set((expression.match(/\b[A-Z]{3}\b/g) ?? []).filter(code => CURRENCY_CODES.has(code)))]
export const CalculationObservationSchema = Schema.Struct({
  request: Schema.Struct({ expression: Schema.String.check(Schema.isMaxLength(256)), currencies: Schema.Array(Code).check(Schema.isMaxLength(6)), final: Schema.Boolean }),
  result: Schema.Struct({ value: Schema.String.check(Schema.isMaxLength(128)), rateDate: Schema.optional(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))), convertedTo: Schema.optional(Schema.String.check(Schema.isMaxLength(64))) })
})
export const CalculationInputSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(2000)),
  parent: Schema.optional(Schema.Struct({ question: Schema.String.check(Schema.isMaxLength(600)), response: Schema.String.check(Schema.isMaxLength(600)) })),
  observations: Schema.Array(CalculationObservationSchema).check(Schema.isMaxLength(6)),
  round: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))
})
export type CalculationInput = typeof CalculationInputSchema.Type
export const CalculationPacketSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(2000)),
  parent: Schema.optional(Schema.Struct({ question: Schema.String.check(Schema.isMaxLength(600)), response: Schema.String.check(Schema.isMaxLength(600)) })),
  observations: Schema.Array(CalculationObservationSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6))
})
export type CalculationPacket = typeof CalculationPacketSchema.Type
export const CalculationAnswerSchema = Schema.Struct({ answer: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200)) })
export type CalculationAnswer = typeof CalculationAnswerSchema.Type
export const CalculationCheckSchema = Schema.Struct({ packet: CalculationPacketSchema, answer: Schema.String.check(Schema.isMaxLength(1200)) })
export const CalculationVerdictSchema = Schema.Struct({ supported: Schema.Boolean })

const decodePlan = Schema.decodeUnknownOption(CalculationPlanSchema, { onExcessProperty: "error" })
export function resolveCalculationPlan(proposal: unknown): CalculationPlan | undefined {
  const decoded = decodePlan(proposal)
  if (Option.isNone(decoded)) return
  const value = decoded.value
  if (value.kind !== "calculate") return value.calls.length === 0 && !value.more ? value : undefined
  if (!value.calls.length || new Set(value.calls.map(call => call.expression)).size !== value.calls.length) return
  const calls = []
  for (const call of value.calls) {
    const unique = expressionCurrencies(call.expression)
    if (new Set(call.currencies).size !== call.currencies.length || unique.length !== call.currencies.length ||
      unique.some(code => !call.currencies.includes(code))) return
    const target = call.expression.trim().match(/->\s*([A-Z]{3})$/)?.[1]
    if (unique.length && (!target || !unique.includes(target))) return
    calls.push({ ...call, currencies: unique })
  }
  return { ...value, calls }
}

const canonicalUnit = (unit: string) => unit.replaceAll("²", "^2").replaceAll("³", "^3").replaceAll("⁻¹", "^-1")
const resultUnit = (value: string) => value.trim().match(/\s([^\s]+)$/)?.[1]
const conversionTarget = (expression: string) => expression.trim().match(/->\s*(.+)$/u)?.[1]?.trim()
export function validRateProvenance(request: CalculationRequest, result: CalculationResult): boolean {
  if (!result.value.trim() || !calculationAnswerMatches(result.value, result)) return false
  const target = conversionTarget(request.expression)
  const actualUnit = resultUnit(result.value)
  if (target && actualUnit !== target && (request.currencies.length || result.convertedTo !== target)) return false
  if (!request.currencies.length) return result.rateDate === undefined
  if (!result.rateDate || !/^\d{4}-\d{2}-\d{2}$/.test(result.rateDate) || !target ||
      !/^[A-Z]{3}$/.test(target)) return false
  const day = Date.parse(result.rateDate + "T00:00:00Z")
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === result.rateDate
}

export function calculationAnswerMatches(answer: string, result: CalculationResult, target?: string): boolean {
  const expected = Number(result.value.split(" ")[0]!.replaceAll(",", ""))
  if (!Number.isFinite(expected) || !result.value.trim()) return false
  // The calculator uses a decimal point. Reader prose can use localized grouping and decimal marks.
  const prose = answer.replaceAll("−", "-")
  const numbers = prose.matchAll(/-?\d+(?:[.,\u00a0\u202f ]\d+)*(?:e[+-]?\d+)?/gi)
  return [...numbers].some(match => {
    const token = match[0]
    if (target) {
      const answerUnit = prose.slice(match.index + token.length).match(/^\s+([^\s,.;]+)/u)?.[1]
      if (!answerUnit || canonicalUnit(answerUnit) !== canonicalUnit(target)) return false
    }
    const compact = token.replace(/[\u00a0\u202f ]/g, "")
    return [compact, compact.replace(/[.,]/g, mark => mark === "," ? "." : ",")].some(form => {
      if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(form)) return false
      const value = Number(form.replaceAll(",", ""))
      const decimals = form.split(".")[1]?.length ?? 0
      return value === expected || (decimals > 0 && !/e/i.test(form) && value !== 0 &&
        Math.abs(expected - value) <= 0.5 * 10 ** -decimals + Math.abs(expected) * Number.EPSILON)
    })
  })
}

export function calculationAnswerCoversFinals(answer: string, observations: CalculationPacket["observations"]): boolean {
  const finals = observations.filter(observation => observation.request.final)
  return finals.length > 0 && finals.every(observation => {
    const target = conversionTarget(observation.request.expression)
    const actualUnit = resultUnit(observation.result.value)
    if (!calculationAnswerMatches(answer, observation.result, actualUnit)) return false
    if (target && actualUnit !== target && (observation.request.currencies.length || observation.result.convertedTo !== target)) return false
    return !observation.request.currencies.length || !!target && /^[A-Z]{3}$/.test(target)
  })
}

export type CalculationPlanRequest = CalculationInput
export type CalculationOperationRequest = CalculationRequest
