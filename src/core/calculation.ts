import { Option, Schema } from "effect"
import type { CalculatorFunctionGuidance, CalculationRequest, CalculationResult } from "./ports/calculator.js"
import { canonicalUnit, conversionTarget, currencyPercentRatio, dimensionlessCurrencyRatio, expressionCurrencies, finiteScalar, resultUnit, validRequestedResultUnit } from "./ports/calculator-contract.js"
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
export const CalculationStepSchema = Schema.Struct({
  label: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(48))),
  expression: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
})
export const CalculationSteps = Schema.Array(Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(48)),
  expression: CalculationStepSchema.fields.expression
})).check(Schema.isMaxLength(5))
const CalculationPlanSteps = Schema.Array(CalculationStepSchema).check(Schema.isMaxLength(5))
export const CalculationPlanSchema = Schema.Struct({
  kind: Schema.Literals(["calculate", "finish", "clarify", "unavailable", "nonQuantitative"]),
  calls: Schema.Array(CalculationCallSchema).check(Schema.isMaxLength(6)),
  more: Schema.Boolean,
  steps: Schema.optional(CalculationPlanSteps),
  question: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})
export type CalculationPlan = typeof CalculationPlanSchema.Type
// Currency declarations are mechanically derived, never a second model prediction.
export const CalculationProposalSchema = Schema.Struct({
  kind: CalculationPlanSchema.fields.kind,
  more: CalculationPlanSchema.fields.more,
  calls: Schema.Array(Schema.Struct({ expression: CalculationCallSchema.fields.expression, final: Schema.Boolean })).check(Schema.isMaxLength(6)),
  steps: Schema.optional(CalculationSteps)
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
export const CalculatorFunctionGuidanceSchema = Schema.Array(Schema.Struct({
  function: Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,31}$/u)),
  arguments: Schema.Array(Schema.Literals(["radius", "reference", "compared"])).check(Schema.isMaxLength(8))
})).check(Schema.isMaxLength(32))
export const CalculationInputSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(2000)),
  functionGuidance: Schema.optional(CalculatorFunctionGuidanceSchema),
  parent: Schema.optional(CalculationParentSchema),
  observations: Schema.Array(CalculationObservationSchema).check(Schema.isMaxLength(6)),
  correction: Schema.optional(Schema.Union([
    Schema.Literals(["invalidPlan", "unusedResult", "repeatedCall", "missingInputs"]),
    Schema.Struct({ kind: Schema.Literal("invalidExpression"),
      unsupportedIdentifiers: Schema.optional(Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(8))),
      expressions: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMinLength(1), Schema.isMaxLength(6)) })
  ])),
  round: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))
})
export type CalculationInput = typeof CalculationInputSchema.Type

/** Invalid or duplicate metadata is discarded rather than turned into prompt instructions. */
export function checkedCalculatorFunctionGuidance(value: unknown): readonly CalculatorFunctionGuidance[] | undefined {
  try {
    const decoded = Schema.decodeUnknownOption(CalculatorFunctionGuidanceSchema)(value)
    if (Option.isNone(decoded) || new Set(decoded.value.map(item => item.function)).size !== decoded.value.length) return undefined
    const guidance = decoded.value.filter(item => item.arguments.length > 0)
    return guidance.length ? guidance : undefined
  } catch {
    return undefined
  }
}

export const CalculationPacketSchema = Schema.Struct({
  utterance: Schema.String.check(Schema.isMaxLength(2000)),
  functionGuidance: Schema.optional(CalculatorFunctionGuidanceSchema),
  parent: Schema.optional(CalculationParentSchema),
  observations: Schema.Array(CalculationObservationSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  steps: Schema.optional(Schema.Array(Schema.Struct({ label: CalculationStepSchema.fields.label, request: CalculationObservationSchema.fields.request, result: CalculationObservationSchema.fields.result })).check(Schema.isMaxLength(5)))
})
export type CalculationPacket = typeof CalculationPacketSchema.Type
export const CalculationAnswerSchema = Schema.Struct({ answer: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200)) })
export type CalculationAnswer = typeof CalculationAnswerSchema.Type
export const CalculationCheckSchema = Schema.Struct({ packet: CalculationPacketSchema, answer: Schema.String.check(Schema.isMaxLength(1200)) })
export const CalculationVerdictSchema = Schema.Struct({ supported: Schema.Boolean })

const decodePlan = Schema.decodeUnknownOption(CalculationPlanSchema, { onExcessProperty: "error" })
// A malformed conversion can fail structural validation before adapter
// preflight. Only return expressions from a schema-checked proposal.
export function rejectedPlanExpressions(proposal: unknown): readonly string[] {
  const decoded = decodePlan(proposal)
  if (Option.isNone(decoded)) return []
  const { steps, ...primary } = decoded.value
  if (primary.kind !== "calculate") return []
  const invalid = primary.calls.filter(call => {
    if (call.period || /(?<![\w.])periods(?![\w.])/.test(call.expression)) {
      return !resolveCalculationPlan({ ...primary, calls: [call] })
    }
    const currencies = expressionCurrencies(call.expression)
    return currencies.length && !currencies.includes(conversionTarget(call.expression) ?? "") &&
      !dimensionlessCurrencyRatio(call.expression) && !currencyPercentRatio(call.expression)
  })
  if (invalid.length) return invalid.map(call => call.expression)
  if (!steps?.length || primary.more || primary.calls.length !== 1 ||
      !primary.calls[0]?.final || !resolveCalculationPlan(primary)) return []
  return steps.filter(step => !resolveCalculationPlan({ ...primary, steps: [step] })).map(step => step.expression)
}

export function completeAdjacentCurrencyRates(plan: CalculationPlan): CalculationPlan {
  if (plan.kind !== "calculate" || plan.more || plan.calls.length !== 1 || !plan.calls[0]!.final) return plan
  const expression = plan.calls[0]!.expression
  const currencies = expressionCurrencies(expression)
  const target = conversionTarget(expression)
  const percent = target === "%" && currencyPercentRatio(expression)
  if (percent ? currencies.length < 2 : currencies.length < 3 || !target || !currencies.includes(target)) return plan
  const ordered = percent ? currencies : [...currencies.filter(code => code !== target), target]
  const required = ordered.slice(0, -1).map((code, index) => ({
    expression: `1 ${code} -> ${ordered[index + 1]!}`
  }))
  const existing = plan.steps ?? []
  const rates = required.map(step => existing.find(candidate => candidate.expression === step.expression) ?? step)
  const seen = new Set(rates.map(step => step.expression))
  const rest = existing.filter(step => {
    if (/^\s*1\s*([A-Z]{3})\s*->\s*\1\s*$/.test(step.expression)) return false
    if (seen.has(step.expression)) return false
    seen.add(step.expression)
    return true
  })
  return { ...plan, steps: [...rates, ...rest].slice(0, 5) }
}

export function resolveCalculationPlan(proposal: unknown): CalculationPlan | undefined {
  const decoded = decodePlan(proposal)
  if (Option.isNone(decoded)) return
  const value = decoded.value
  if (value.question !== undefined && value.kind !== "clarify") return
  if (value.kind !== "calculate" && value.steps?.length) return
  if (value.kind !== "calculate") return value.calls.length === 0 && !value.more ? value : undefined
  if (!value.calls.length || new Set(value.calls.map(call => call.expression)).size !== value.calls.length ||
      (value.steps?.length && (value.more || value.calls.length !== 1 || !value.calls[0]!.final))) return
  const calls: CalculationPlan["calls"][number][] = []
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
    if (unique.length && !unique.includes(target ?? "") && !dimensionlessCurrencyRatio(expression) && !currencyPercentRatio(expression)) return
    calls.push({ ...call, expression, currencies: unique })
  }
  const steps: NonNullable<CalculationPlan["steps"]>[number][] = []
  for (const step of value.steps ?? []) {
    if (step.label !== undefined && !/^[\p{L}][\p{L}\p{M} .,;:’'-]*[\p{L}\p{M}]$/u.test(step.label)) return
    const matches = [...step.expression.matchAll(/(?<![\w.])periods(?![\w.])/g)]
    let expression = step.expression
    if (matches.length) {
      if (matches.length !== 1) return
      const start = matches[0]!.index!
      const left = expression.slice(0, start).trimEnd()
      const right = expression.slice(start + "periods".length).trimStart()
      if (!(left.endsWith("*") || right.startsWith("*")) ||
          (left && !/[(*+\-]$/.test(left)) || (right && !/^[)*+\-/]/.test(right))) return
      const count = calls.find(call => call.final && call.period)?.period?.count
      if (count === undefined || (count > 1 && [...expression.matchAll(numericTokens)].some(match =>
        Math.abs(numericValue(match[0])) === count &&
        !/^\s*\p{L}/u.test(expression.slice(match.index! + match[0].length))))) return
      expression = expression.replace(/(?<![\w.])periods(?![\w.])/g, `(${count})`)
    }
    if (/^\s*1\s*([A-Z]{3})\s*->\s*\1\s*$/.test(expression)) continue
    const currencies = expressionCurrencies(expression)
    // The host already renders the final expression. Do not execute a
    // targetless copy as a second, ambiguous mixed-currency conversion.
    if (currencies.length > 1 && !expression.includes("->")) {
      const final = calls[0]!.expression
      const body = final.replace(/\s*->\s*[A-Z]{3}\s*$/, "").trim()
      if (body !== final.trim() && (body === expression.trim() || body === `(${expression.trim()})`)) continue
    }
    // An amount in one currency needs no exchange. Make its display unit
    // explicit and let Numbat reject any incompatible result dimension.
    if (currencies.length === 1 && !expression.includes("->") && !dimensionlessCurrencyRatio(expression)) {
      expression = `(${expression}) -> ${currencies[0]}`
      if (expression.length > 256) return
    }
    const target = conversionTarget(expression)
    if (currencies.length && (!target || target !== "%" && !currencies.includes(target) ||
        currencies.some(code => !calls[0]!.currencies.includes(code)) || target === "%" && !currencyPercentRatio(expression))) return
    steps.push({ ...step, expression })
  }
  return { ...value, calls, ...(value.steps && { steps }) }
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
  const prose = answer.replaceAll("−", "-").replace(/(?<!\S)\*\*([^*\n]+)\*\*(?=$|[\s.,;!?])/gu, "$1")
  const numbers = prose.matchAll(/-?\d+(?:[.,\u00a0\u202f ]\d+)*(?:e[+-]?\d+)?/gi)
  return [...numbers].some(match => {
    const token = match[0]
    if (target) {
      const prefixPercent = target === "%" && /%\s*$/u.test(prose.slice(0, match.index))
      const answerUnit = prose.slice(match.index + token.length).match(/^\s+([^\s,.;’'!?]+)/u)?.[1]
      if (!prefixPercent && (!answerUnit || canonicalUnit(answerUnit) !== canonicalUnit(target))) return false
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
