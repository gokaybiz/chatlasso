import { Schema } from "effect"

const RegistrationKey = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,47}$/u))
const unsafeKeys = new Set(["__proto__", "constructor", "prototype"])

/** Validate an entire adapter registry before any selected factory can run. */
export function validateRegistrations<T extends { readonly key: string }>(
  registrations: readonly T[],
  factoryOf: (registration: T) => unknown,
  kind: "provider" | "driver"
): void {
  const keys = new Set<string>()
  for (const registration of registrations) {
    if (!Schema.is(RegistrationKey)(registration.key) || unsafeKeys.has(registration.key)) {
      throw new Error(`Invalid ${kind} registration key; use a safe lowercase bare identifier.`)
    }
    if (keys.has(registration.key)) throw new Error(`Duplicate ${kind} registration key '${registration.key}'.`)
    keys.add(registration.key)
    if (typeof factoryOf(registration) !== "function") {
      throw new Error(`Invalid ${kind} registration '${registration.key}': factory must be callable.`)
    }
  }
}
