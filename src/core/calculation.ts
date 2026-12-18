import { Option, Schema } from "effect"
import type { CalculationRequest, CalculationResult } from "./ports/calculator.js"

const Code = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))
export const CalculationPlanSchema = Schema.Struct({
  kind: Schema.Literals(["calculate", "clarify", "unavailable"]),
  expression: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  currencies: Schema.Array(Code).check(Schema.isMaxLength(2))
})
export type CalculationPlan = typeof CalculationPlanSchema.Type
export const CalculationInputSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(2000)),
  parent: Schema.optional(Schema.Struct({ question: Schema.String.check(Schema.isMaxLength(600)), response: Schema.String.check(Schema.isMaxLength(600)) }))
})
export type CalculationInput = typeof CalculationInputSchema.Type
export const CalculationPacketSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(2000)),
  parent: Schema.optional(Schema.Struct({ question: Schema.String.check(Schema.isMaxLength(600)), response: Schema.String.check(Schema.isMaxLength(600)) })),
  request: Schema.Struct({ expression: Schema.String, currencies: Schema.Array(Code) }),
  result: Schema.Struct({ value: Schema.String.check(Schema.isMaxLength(128)), rateDate: Schema.optional(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))) })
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
  if (value.kind !== "calculate") return value.expression === null && value.currencies.length === 0 ? value : undefined
  if (!value.expression || value.currencies.length !== 0 && value.currencies.length !== 2 || new Set(value.currencies).size !== value.currencies.length) return
  const mentioned = [...value.expression.matchAll(/\b[A-Z]{3}\b/g)].map(match => match[0])
  if (value.currencies.length === 0 ? mentioned.length !== 0 : mentioned.length !== 2 || mentioned[0] !== value.currencies[0] || mentioned[1] !== value.currencies[1] || !value.expression.trimEnd().endsWith(`-> ${value.currencies[1]}`) || !/^(?:\(?[\d._]+\)?|\([^()]+\))\s+[A-Z]{3}\s*->\s*[A-Z]{3}$/.test(value.expression)) return
  return value
}

export function validRateProvenance(request: CalculationRequest, result: CalculationResult): boolean {
  if (!request.currencies.length) return result.rateDate === undefined
  if (!result.rateDate || !/^\d{4}-\d{2}-\d{2}$/.test(result.rateDate) ||
      !result.value.endsWith(` ${request.currencies[1]}`)) return false
  const day = Date.parse(result.rateDate + "T00:00:00Z")
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === result.rateDate
}

export function calculationAnswerMatches(answer: string, result: CalculationResult): boolean {
  const expected = Number(result.value.split(" ")[0]!.replaceAll(",", ""))
  if (!Number.isFinite(expected) || !result.value.trim()) return false
  // The calculator uses a decimal point. Reader prose can use localized grouping and decimal marks.
  const numbers = answer.replaceAll("−", "-").match(/-?\d+(?:[.,\u00a0\u202f ]\d+)*(?:e[+-]?\d+)?/gi) ?? []
  return numbers.some(token => {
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

export type CalculationPlanRequest = CalculationInput
export type CalculationOperationRequest = CalculationRequest
