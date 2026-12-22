import { Effect, Option } from "effect"
import type { ChatMessage } from "../message.js"
import type { SummaryProvider } from "../ports/capabilities.js"
import type { WeatherData, WeatherService, WeatherPlace } from "../ports/weather.js"
import type { ReplyTarget, WeatherContext } from "../conversation/ask-replies.js"
import { mentionText } from "../i18n/catalog.js"
import { foldWeatherLexeme, resolveWeatherPlan, resolveWeatherRequest, weatherPlaceStem, type WeatherPlan } from "./plan.js"
import { formatWeatherFooter } from "./format.js"
import { decodeWeatherAnswer, decodeWeatherAnswerPacket, weatherAnswerPacket } from "./answer.js"

const weatherPlaceLabels = (place: WeatherPlace) => [place.name, ...(place.admin1 ? [`${place.name}, ${place.admin1}`] : []), `${place.name}${place.admin1 ? `, ${place.admin1}` : ""}, ${place.country}`]

interface WeatherRuntime {
  readonly provider: SummaryProvider
  readonly weather?: WeatherService
  readonly botName: string
  readonly mood?: import("../interaction/persona.js").BotMood
  readonly generate: <A, E>(message: ChatMessage, effect: Effect.Effect<A, E>) => Effect.Effect<Option.Option<A>, E>
  readonly presentation?: (message: ChatMessage) => Effect.Effect<readonly string[], never>
  readonly send: (message: ChatMessage, text: string, origin?: WeatherContext) => Effect.Effect<void, Error>
  readonly ordinary: (message: ChatMessage, utterance: string, language: string, parent: undefined, current: () => boolean, deliveryCheckpoint?: number) => Effect.Effect<void, Error>
}

/** Weather domain workflow; routing admission and native delivery remain owned by Core. */
export function makeWeatherHandler({ provider, weather, botName, mood, generate, presentation, send, ordinary }: WeatherRuntime) {
  const forecastAndAnswer = Effect.fnUntraced(function*(message: ChatMessage, utterance: string, language: string,
    goal: string, plan: WeatherPlan, place: WeatherPlace, origin: WeatherContext, current: () => boolean): Effect.fn.Return<void, Error> {
    const ui = mentionText(language)
    if (!weather) { yield* send(message, ui.weatherUnavailable); return }
    const resolved = resolveWeatherRequest(plan, place.timezone, new Date(message.timestamp).toISOString(), language)
    if (!resolved) { yield* send(message, ui.weatherLimit); return }
    if (!provider.answerWeather || !provider.verifyWeatherAnswer) { yield* send(message, ui.weatherUnavailable); return }
    const fetched = yield* generate(message, weather.forecast(place, resolved.query)
      .pipe(Effect.mapError(() => new Error("weather")), Effect.catch(() => Effect.succeed(null))))
    if (Option.isNone(fetched) || !current()) return
    if (!fetched.value) { yield* send(message, ui.weatherFailed); return }
    const rows = resolved.request.mode === "daily"
      ? fetched.value.values.filter(row => !resolved.request.date || row.time.slice(0, 10) >= resolved.request.date)
        .slice(0, resolved.request.days!)
      : resolved.request.mode === "hourly" ? fetched.value.values.slice(0, resolved.request.hours!) : fetched.value.values
    if (!rows.length || resolved.request.mode === "daily" && rows.length !== resolved.request.days ||
      resolved.request.mode === "hourly" && rows.length !== resolved.request.hours) {
      yield* send(message, ui.weatherFailed); return
    }
    const selectedData: WeatherData = { ...fetched.value, values: rows.map(row => {
      const values = Object.fromEntries(resolved.request.metrics.flatMap(metric => metric in row.values ? [[metric, row.values[metric]!]] : []))
      const units = Object.fromEntries(resolved.request.metrics.flatMap(metric => metric in row.units ? [[metric, row.units[metric]!]] : []))
      return { ...row, values, units }
    }), validFrom: rows[0]!.time, validTo: rows[rows.length - 1]!.time }
    const examples = presentation ? yield* presentation(message) : []
    if (!current()) return
    const decodedPacket = decodeWeatherAnswerPacket({ ...weatherAnswerPacket(utterance, goal, resolved.request, selectedData),
      ...(examples.length ? { presentation: examples.slice(-8).map(example => example.slice(0, 160)) } : {}) })
    if (Option.isNone(decodedPacket)) { yield* send(message, ui.weatherFailed); return }
    const proposal = yield* generate(message, provider.answerWeather(decodedPacket.value, { language, botName, mood })
      .pipe(Effect.map(value => { const decoded = decodeWeatherAnswer(value); return Option.isSome(decoded) ? decoded.value : null }), Effect.catch(() => Effect.succeed(null))))
    if (Option.isNone(proposal) || !current()) return
    if (!proposal.value) { yield* send(message, ui.weatherFailed); return }
    const checked = yield* generate(message, provider.verifyWeatherAnswer({ packet: decodedPacket.value, answer: proposal.value.answer }, { language, botName, mood })
      .pipe(Effect.catch(() => Effect.succeed(false))))
    if (Option.isNone(checked) || !current()) return
    if (!checked.value) { yield* send(message, ui.weatherFailed); return }
    yield* send(message, `${proposal.value.answer}\n\n${formatWeatherFooter(selectedData, language)}`,
      { ...origin, candidates: undefined, place, requestPlan: resolved.plan })
  })

  const handleWeather: (message: ChatMessage, utterance: string, language: string, parent: ReplyTarget | undefined, current: () => boolean, deliveryCheckpoint?: number) => Effect.Effect<void, Error> = Effect.fnUntraced(function*(message: ChatMessage, utterance: string, language: string,
    parent: ReplyTarget | undefined, current: () => boolean, deliveryCheckpoint?: number): Effect.fn.Return<void, Error> {
    const ui = mentionText(language), prior = parent?.kind === "weather" ? parent : undefined
    if (!weather || !provider.planWeather) { yield* send(message, ui.weatherUnavailable); return }
    const priorInput = prior ? { query: prior.query, place: prior.place?.name ?? "", candidates: (prior.candidates ?? []).map(p => `${p.name}${p.admin1 ? `, ${p.admin1}` : ""}, ${p.country}`),
      goal: prior.goal, request: { mode: prior.requestPlan.mode!, units: prior.requestPlan.units!, metrics: prior.requestPlan.metrics,
        hours: prior.requestPlan.hours, days: prior.requestPlan.days, date: prior.requestPlan.date } } : null
    const raw = yield* generate(message, provider.planWeather({ utterance, referenceTime: new Date(message.timestamp).toISOString(), prior: priorInput }, { language, botName })
      .pipe(Effect.catch(() => Effect.succeed(null))))
    if (Option.isNone(raw) || !current()) return
    if (!raw.value) { yield* send(message, ui.weatherFailed); return }
    const proposedPlan = resolveWeatherPlan(raw.value, utterance, priorInput ?? undefined, language)
    if (!proposedPlan) { yield* send(message, ui.weatherClarify, prior); return }
    if (proposedPlan.kind === "ordinary") return yield* ordinary(message, utterance, language, undefined, current, deliveryCheckpoint)
    let plan = proposedPlan
    const oldPlan = prior?.requestPlan
    const changedPlace = !!prior?.place && plan.place !== null &&
      !weatherPlaceLabels(prior.place).some(label => label.toLocaleLowerCase() === plan.place!.toLocaleLowerCase())
    if (oldPlan) {
      const completingPlace = !prior?.place && plan.place !== null && (
        utterance.trim().normalize("NFKC").toLocaleLowerCase() === plan.place.normalize("NFKC").toLocaleLowerCase() ||
        !!prior?.candidates?.length && /^[0-9]+$/u.test(utterance.trim()))
      const mode = completingPlace ? oldPlan.mode : plan.mode ?? oldPlan.mode
      plan = { ...plan,
        countryCode: plan.countryCode ?? (changedPlace ? null : prior?.countryCode ?? oldPlan.countryCode),
        mode, units: completingPlace ? oldPlan.units : plan.units ?? oldPlan.units,
        metrics: completingPlace ? oldPlan.metrics : plan.metrics ?? (mode === oldPlan.mode ? oldPlan.metrics : null),
        hours: completingPlace ? oldPlan.hours : plan.hours ?? (mode === "hourly" && oldPlan.mode === mode ? oldPlan.hours : null),
        days: completingPlace ? oldPlan.days : plan.days ?? (mode === "daily" && oldPlan.mode === mode ? oldPlan.days : null),
        date: completingPlace ? oldPlan.date : plan.date ?? (mode === "daily" && oldPlan.mode === mode ? oldPlan.date : null) }
    }
    plan = { ...plan, mode: plan.mode ?? "current", units: plan.units ?? "metric" }
    const countryCode = plan.countryCode ?? (changedPlace ? undefined : prior?.countryCode)
    const goal = prior?.goal ?? utterance
    const origin: WeatherContext = { kind: "weather", query: plan.place ?? prior?.query ?? "", goal, requestPlan: plan, language,
      ...(prior?.place && { place: prior.place }), ...(prior?.candidates && { candidates: prior.candidates }),
      ...(countryCode && { countryCode }) }

    if (!plan.place && prior?.place) {
      yield* forecastAndAnswer(message, utterance, language, goal, plan, prior.place, origin, current)
      return
    }
    if (!plan.place && !prior?.place) { yield* send(message, ui.weatherCity, origin); return }
    const numericChoice = /^([0-9]+)$/u.exec(utterance.trim())
    const matchingPrior = prior?.candidates?.filter(candidate => weatherPlaceLabels(candidate)
      .some(name => name.toLocaleLowerCase() === plan.place?.toLocaleLowerCase())) ?? []
    if (prior?.candidates && !numericChoice && matchingPrior.length > 1) {
      yield* send(message, ui.weatherChoices(prior.candidates.map(p => `${p.name}${p.admin1 ? `, ${p.admin1}` : ""}, ${p.country}`)), origin)
      return
    }
    if (prior?.candidates && (numericChoice || matchingPrior.length === 1)) {
      const index = numericChoice ? Number(numericChoice[1]) : -1
      const selected = numericChoice ? index >= 1 && index <= prior.candidates.length ? prior.candidates[index - 1] : undefined : matchingPrior[0]
      const selectedName = plan.place
      if (!selected || !selectedName || !weatherPlaceLabels(selected).some(name => name.toLocaleLowerCase() === selectedName.toLocaleLowerCase())) {
        yield* send(message, ui.weatherClarify, prior); return
      }
      yield* forecastAndAnswer(message, utterance, language, goal, plan, selected,
        { ...origin, query: prior.query, countryCode: prior.countryCode }, current)
      return
    }
    const requestedPlace = plan.place ?? prior!.query
    let selectedQuery = requestedPlace
    let candidates = yield* generate(message, weather.search(selectedQuery, countryCode, language)
      .pipe(Effect.mapError(() => new Error("weather")), Effect.catch(() => Effect.succeed(null))))
    if (Option.isNone(candidates) || !current()) return
    if (!candidates.value) { yield* send(message, ui.weatherFailed); return }
    let found = candidates.value
    let exact = found.filter(p => foldWeatherLexeme(p.name) === foldWeatherLexeme(requestedPlace))
    if (!exact.length) {
      const stem = weatherPlaceStem(utterance, requestedPlace, language)
      if (stem && foldWeatherLexeme(stem) !== foldWeatherLexeme(requestedPlace)) {
        candidates = yield* generate(message, weather.search(stem, countryCode, language)
          .pipe(Effect.mapError(() => new Error("weather")), Effect.catch(() => Effect.succeed(null))))
        if (Option.isNone(candidates) || !current()) return
        if (!candidates.value) { yield* send(message, ui.weatherFailed); return }
        selectedQuery = stem
        found = candidates.value
        exact = found.filter(p => foldWeatherLexeme(p.name) === foldWeatherLexeme(stem))
      }
    }
    const cities = exact.filter(p => p.kind === "populated")
    const country = exact.find(p => p.kind === "country")
    if (country) { yield* send(message, ui.weatherCityCountry(country.name), { ...origin, query: country.name, candidates: [], countryCode: country.countryCode }); return }
    if (cities.length > 1) {
      const choices = cities.slice(0, 5)
      yield* send(message, ui.weatherChoices(choices.map(p => `${p.name}${p.admin1 ? `, ${p.admin1}` : ""}, ${p.country}`)),
        { ...origin, query: selectedQuery, candidates: choices, countryCode })
      return
    }
    const place = cities[0]
    if (!place) { yield* send(message, ui.weatherCity, { ...origin, query: selectedQuery, candidates: [], countryCode }); return }
    yield* forecastAndAnswer(message, utterance, language, goal, plan, place, { ...origin, query: selectedQuery }, current)
  })

  return handleWeather
}
