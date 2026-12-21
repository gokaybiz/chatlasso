import { Effect } from "effect"

export interface CalculationRequest {
  readonly expression: string
  /** Distinct ISO-4217 codes explicitly authorized for this calculation. Empty means offline. */
  readonly currencies: readonly string[]
}

export interface CalculationResult {
  /** Plain text numeric result, including any units. */
  readonly value: string
  readonly rateDate?: string
  /** Adapter attestation for a successful non-FX conversion to this exact requested unit expression. */
  readonly convertedTo?: string
}

export interface CalculationWithBreakdown {
  readonly result: CalculationResult
  readonly steps: readonly CalculationResult[]
}

export interface CalculatorService {
  /** Trusted, public description of this configured service; informational only. */
  readonly publicCapabilities?: readonly string[]
  readonly calculate: (request: CalculationRequest) => Effect.Effect<CalculationResult, Error>
  /** Pure syntax preflight. Returns bounded rejected expressions before any calculator I/O. */
  readonly preflight?: (request: CalculationRequest, expressions?: readonly string[]) => readonly string[]
  /** Names from rejected code, never engine diagnostics. */
  readonly unsupportedIdentifiers?: (expression: string) => readonly string[]
  readonly calculateWithBreakdown?: (request: CalculationRequest, expressions: readonly string[]) => Effect.Effect<CalculationWithBreakdown, Error>
}
