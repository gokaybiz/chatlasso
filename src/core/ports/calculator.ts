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

export interface CalculatorService {
  /** Trusted, public description of this configured service; informational only. */
  readonly publicCapabilities?: readonly string[]
  readonly calculate: (request: CalculationRequest) => Effect.Effect<CalculationResult, Error>
}
