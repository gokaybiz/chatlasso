import type { WeatherData } from "../ports/weather.js"
import { copyFor } from "../i18n/catalog.js"

/** Preserve civil dates; convert instants with the named zone, including DST and offset. */
export function weatherLocalTime(time: string, zone: string, language = "en"): string {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(time)) return time
  const locales: Record<string, string> = { en: "en-GB", tr: "tr-TR", sv: "sv-SE", es: "es-ES" }
  return new Intl.DateTimeFormat(locales[language] ?? "en-GB", { timeZone: zone,
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset"
  }).format(new Date(time))
}

/** Host-owned provenance footer. Forecast prose must be written and checked by the weather capability. */
export function formatWeatherFooter(data: WeatherData, language: string): string {
  const labels = copyFor(language).weatherFooter
  const place = `${data.place.name}${data.place.admin1 ? `, ${data.place.admin1}` : ""}, ${data.place.country}`
  return `${labels.place}: ${place}. ${labels.valid}: ${weatherLocalTime(data.validFrom, data.timezone, language)} — ${weatherLocalTime(data.validTo, data.timezone, language)} (${data.timezone}); ${labels.retrieved} ${weatherLocalTime(data.fetchedAt, data.timezone, language)}.\n${labels.source}: ${data.source}, ${data.sourceUrl}${data.licenceUrl ? ` (${data.licenceUrl})` : ""}.`
}
