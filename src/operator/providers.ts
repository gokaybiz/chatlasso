import { Predicate } from "effect"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { SummaryProvider } from "../core/bot.js"
import { builtinProviders, type ProviderRegistration } from "./builtins.js"
import { validateRegistrations } from "./registration-validation.js"
export function isProvider(value: unknown): value is SummaryProvider {
  return Predicate.isObject(value) && Predicate.isFunction(value.summarize) &&
    (value.merge === undefined || Predicate.isFunction(value.merge)) &&
    (value.selectEvidence === undefined || Predicate.isFunction(value.selectEvidence)) &&
    (value.answer === undefined || Predicate.isFunction(value.answer)) &&
    (value.answerExamples === undefined || Predicate.isFunction(value.answerExamples)) &&
    (value.verifyAnswer === undefined || Predicate.isFunction(value.verifyAnswer)) &&
    (value.reviewAnswer === undefined || Predicate.isFunction(value.reviewAnswer)) &&
    (value.planFollowUp === undefined || Predicate.isFunction(value.planFollowUp)) &&
    (value.verifyFollowUp === undefined || Predicate.isFunction(value.verifyFollowUp)) &&
    (value.answerGeneral === undefined || Predicate.isFunction(value.answerGeneral)) &&
    (value.describeTopics === undefined || Predicate.isFunction(value.describeTopics)) &&
    (value.planIntent === undefined || Predicate.isFunction(value.planIntent)) &&
    (value.planWeather === undefined || Predicate.isFunction(value.planWeather)) &&
    (value.answerWeather === undefined || Predicate.isFunction(value.answerWeather)) &&
    (value.verifyWeatherAnswer === undefined || Predicate.isFunction(value.verifyWeatherAnswer)) &&
    (value.pickMemories === undefined || Predicate.isFunction(value.pickMemories)) &&
    (value.windowReasoner === undefined || (Predicate.isObject(value.windowReasoner) &&
      Predicate.isFunction(value.windowReasoner.plan) && Predicate.isFunction(value.windowReasoner.write) && Predicate.isFunction(value.windowReasoner.check)))
}

export function providerSelection(env: NodeJS.ProcessEnv, registrations: readonly ProviderRegistration[] = builtinProviders) {
  validateRegistrations(registrations, registration => registration.load, "provider")
  const modulePath = env.CHAT_PROVIDER_MODULE?.trim()
  const transport = env.CHAT_MODEL_TRANSPORT
  const model = env.CHAT_MODEL?.trim()
  const effort = env.CHAT_MODEL_EFFORT
  if (modulePath && transport !== undefined) throw new Error("Choose either CHAT_PROVIDER_MODULE or CHAT_MODEL_TRANSPORT, not both.")
  if (modulePath) {
    if (effort !== undefined) throw new Error("CHAT_MODEL_EFFORT is not supported with CHAT_PROVIDER_MODULE; custom modules own effort and budget configuration.")
    return { kind: "module" as const, modulePath }
  }
  if (!transport || !registrations.some(registration => registration.key === transport))
    throw new Error(`Active routing requires CHAT_MODEL_TRANSPORT=${registrations.map(entry => entry.key).join(" or ")}, plus CHAT_MODEL; or configure CHAT_PROVIDER_MODULE.`)
  if (!model) throw new Error("Active routing requires a nonblank CHAT_MODEL.")
  return { kind: "transport" as const, transport, model, effort }
}

function requireActiveProvider(provider: SummaryProvider): SummaryProvider {
  if (!provider.planIntent) throw new Error("Active routing requires a provider with planIntent.")
  return provider
}

export async function loadProvider(env: NodeJS.ProcessEnv, registrations: readonly ProviderRegistration[] = builtinProviders): Promise<SummaryProvider> {
  const selection = providerSelection(env, registrations)
  if (selection.kind === "transport") {
    const registration = registrations.find(entry => entry.key === selection.transport)
    if (!registration) throw new Error("The selected model transport is not registered.")
    return requireActiveProvider(await registration.load(env, selection.model, selection.effort))
  }
  let value: unknown
  try { value = (await import(pathToFileURL(resolve(selection.modulePath)).href)).default }
  catch { throw new Error("Could not load CHAT_PROVIDER_MODULE. Check its path and dependencies.") }
  if (!isProvider(value)) throw new Error("CHAT_PROVIDER_MODULE must export a default SummaryProvider: summarize is required; pickMemories, merge, selectEvidence, answer, answerExamples, verifyAnswer, reviewAnswer, answerGeneral, describeTopics, planFollowUp, verifyFollowUp, planWeather, answerWeather and verifyWeatherAnswer must be methods when provided. Optional windowReasoner requires plan, write and check methods.")
  return requireActiveProvider(value)
}
