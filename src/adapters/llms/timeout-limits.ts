import { Schema } from "effect"

/** Largest delay supported by Node timers without overflow/clamping. */
export const MAX_TIMEOUT_MS = 2_147_483_647
const TimeoutMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_TIMEOUT_MS))

export function validateTimeoutMs(value: unknown): number {
  if (!Schema.is(TimeoutMs)(value)) {
    throw new Error(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}.`)
  }
  return value
}
