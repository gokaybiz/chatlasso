import { Option, Schema } from "effect"
import type { CalculationRequest, CalculationResult } from "./ports/calculator.js"
import { canonicalUnit, conversionTarget, dimensionlessCurrencyRatio, expressionCurrencies, finiteScalar, resultUnit, validRequestedResultUnit } from "./ports/calculator-contract.js"
export { expressionCurrencies } from "./ports/calculator-contract.js"

const Code = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))
export const PeriodBindingSchema = Schema.Struct({
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 })),
  unit: Schema.Literals(["day", "week", "month", "year"]),
  estimated: Schema.Boolean
})
export type PeriodBinding = typeof PeriodBindingSchema.Type
export const CalculationCallSchema = Schema.Struct({
  expression: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  currencies: Schema.Array(Code).check(Schema.isMaxLength(6)),
  final: Schema.Boolean,
  period: Schema.optional(PeriodBindingSchema)
})
export type CalculationCall = typeof CalculationCallSchema.Type
export const CalculationPlanSchema = Schema.Struct({
  kind: Schema.Literals(["calculate", "finish", "clarify", "unavailable", "nonQuantitative"]),
  calls: Schema.Array(CalculationCallSchema).check(Schema.isMaxLength(6)),
  more: Schema.Boolean,
  question: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})
export type CalculationPlan = typeof CalculationPlanSchema.Type
// Currency declarations are mechanically derived, never a second model prediction.
export const CalculationProposalSchema = Schema.Struct({
  kind: CalculationPlanSchema.fields.kind,
  more: CalculationPlanSchema.fields.more,
  calls: Schema.Array(Schema.Struct({ expression: CalculationCallSchema.fields.expression, final: Schema.Boolean })).check(Schema.isMaxLength(6))
})
export const CalculationObservationSchema = Schema.Struct({
  request: Schema.Struct({ expression: Schema.String.check(Schema.isMaxLength(256)), currencies: Schema.Array(Code).check(Schema.isMaxLength(6)), final: Schema.Boolean, period: Schema.optional(PeriodBindingSchema) }),
  result: Schema.Struct({ value: Schema.String.check(Schema.isMaxLength(128)), rateDate: Schema.optional(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))), convertedTo: Schema.optional(Schema.String.check(Schema.isMaxLength(64))) })
})
const CalculationParentSchema = Schema.Struct({
  question: Schema.String.check(Schema.isMaxLength(600)),
  response: Schema.String.check(Schema.isMaxLength(600)),
  clarifications: Schema.optional(Schema.Array(Schema.Struct({
    prompt: Schema.String.check(Schema.isMaxLength(500)),
    answer: Schema.String.check(Schema.isMaxLength(600))
  })).check(Schema.isMaxLength(4)))
})
export type CalculationParent = typeof CalculationParentSchema.Type
export const CalculationInputSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(2000)),
  parent: Schema.optional(CalculationParentSchema),
  observations: Schema.Array(CalculationObservationSchema).check(Schema.isMaxLength(6)),
  correction: Schema.optional(Schema.Literals(["invalidPlan", "unusedResult", "repeatedCall", "missingInputs"])),
  round: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))
})
export type CalculationInput = typeof CalculationInputSchema.Type
export const CalculationPacketSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(2000)),
  parent: Schema.optional(CalculationParentSchema),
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
  if (value.question !== undefined && value.kind !== "clarify") return
  if (value.kind !== "calculate") return value.calls.length === 0 && !value.more ? value : undefined
  if (!value.calls.length || new Set(value.calls.map(call => call.expression)).size !== value.calls.length) return
  const calls = []
  for (const call of value.calls) {
    const token = /(?<![\w.])periods(?![\w.])/g
    const matches = [...call.expression.matchAll(token)]
    let expression = call.expression
    if (call.period) {
      if (matches.length !== 1) return
      const start = matches[0]!.index!
      const left = expression.slice(0, start).trimEnd()
      const right = expression.slice(start + "periods".length).trimStart()
      if (!(left.endsWith("*") || right.startsWith("*")) ||
          (left && !/[(*+\-]$/.test(left)) || (right && !/^[)*+\-/]/.test(right))) return
      // An additional scalar equal to the period count can apply the duration twice.
      // Reject ambiguous products rather than guessing which factor to remove.
      const count = call.period.count
      if (count > 1 && [...expression.matchAll(numericTokens)].some(match =>
        Math.abs(numericValue(match[0])) === count &&
        !/^\s*\p{L}/u.test(expression.slice(match.index! + match[0].length)))) return
      expression = expression.replace(token, `(${call.period.count})`)
    } else if (matches.length) return
    const unique = expressionCurrencies(expression)
    if (new Set(call.currencies).size !== call.currencies.length || unique.length !== call.currencies.length ||
      unique.some(code => !call.currencies.includes(code))) return
    const target = conversionTarget(expression)
    if (unique.length && (!target || !unique.includes(target)) && !dimensionlessCurrencyRatio(expression)) return
    calls.push({ ...call, expression, currencies: unique })
  }
  return { ...value, calls }
}

export function validRateProvenance(request: CalculationRequest, result: CalculationResult): boolean {
  if (!result.value.trim() || !calculationAnswerMatches(result.value, result)) return false
  if (dimensionlessCurrencyRatio(request.expression)) {
    return request.currencies.length === 1 && request.currencies[0] === expressionCurrencies(request.expression)[0] &&
      finiteScalar(result.value) && result.convertedTo === undefined && Boolean(result.rateDate && validRateDate(result.rateDate))
  }
  if (!validRequestedResultUnit(request, result)) return false
  if (!request.currencies.length) return result.rateDate === undefined
  if (!result.rateDate || !/^\d{4}-\d{2}-\d{2}$/.test(result.rateDate)) return false
  return validRateDate(result.rateDate)
}

const validRateDate = (date: string) => {
  const day = Date.parse(date + "T00:00:00Z")
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === date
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

export function calculationAnswerCoversFinals(answer: string, observations: CalculationPacket["observations"], rounds?: readonly number[]): boolean {
  const finals = observations.filter(observation => observation.request.final)
  if (!finals.length || !validCalculationDependencies(observations, rounds) || !finals.every(observation => {
    const { request, result } = observation
    if (!validRateProvenance(request, result)) return false
    return calculationAnswerMatches(answer, result, resultUnit(result.value))
  })) return false
  const bound = finals.filter(observation => observation.request.period)
  if (!bound.length) return true
  const actual = [...answer.matchAll(numericTokens)].map(match => numericValue(match[0]))
  const expected = finals.map(({ result }) => numericLiteral(result.value))
  return actual.length === expected.length && actual.every((value, index) => value === expected[index])
}

/** Each intermediate FX amount must flow into a later-round expression as a numeric token. */
export function validCalculationDependencies(observations: CalculationPacket["observations"], rounds?: readonly number[],
  proposal?: { readonly expressions: readonly string[]; readonly round: number }): boolean {
  if (rounds && rounds.length !== observations.length) return false
  return observations.every((observation, index) => {
    if (observation.request.final || !observation.request.currencies.length) return true
    const output = numericLiteral(observation.result.value)
    if (output === undefined) return false
    if (proposal && rounds && proposal.round > rounds[index]! &&
      proposal.expressions.some(expression => expressionNumbers(expression).includes(output))) return true
    return observations.some((candidate, candidateIndex) => candidateIndex > index &&
      (!rounds || rounds[candidateIndex]! > rounds[index]!) && expressionNumbers(candidate.request.expression).includes(output))
  })
}

export function calculationPlanUsesDependencies(observations: CalculationPacket["observations"], rounds: readonly number[], expressions: readonly string[], round: number): boolean {
  return validCalculationDependencies(observations, rounds, { expressions, round })
}

const numericTokens = /(?<![\w.])-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?![\w.])/gi
const numericValue = (token: string) => Number(token.replaceAll(",", ""))
const numericLiteral = (value: string) => {
  const token = value.trim().match(/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i)?.[0]
  return token === undefined ? undefined : numericValue(token)
}
const expressionNumbers = (expression: string) => [...expression.matchAll(numericTokens)].map(match => numericValue(match[0]))

export type CalculationPlanRequest = CalculationInput
export type CalculationOperationRequest = CalculationRequest
