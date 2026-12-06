import type { Effect } from "effect"

/** The host may disclose exactly one confirmed URL to this named reader. No ambient chat context. */
export interface LinkReader {
  readonly name: string
  allows(url: string): boolean
  read(url: string): Effect.Effect<{ readonly title: string; readonly text: string }, Error>
}

/** Syntactic public DNS names only; the bundled reader also requires an exact operator allowlist.
 * This is not a DNS/IP safety check for a general-purpose HTTP client: the host never dials these names. */
export function publicLinkHost(host: string): boolean {
  const labels = host.toLowerCase().split(".")
  return host.length <= 253 && labels.length >= 2 &&
    labels.every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(s)) &&
    /^[a-z]{2,63}$/u.test(labels.at(-1)!) &&
    !/(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|onion|arpa|invalid|test)$/iu.test(host)
}

/** Reject unsupported input intact. Never turn a URL containing credentials or a query into a shareable prefix. */
export function publicHttpsUrl(raw: string): URL | undefined {
  if (typeof raw !== "string" || raw.length > 2000 || /[\s\p{Cc}\p{Cf}\\?#]/u.test(raw) ||
    /%(?![\da-f]{2})|%(?:0[\da-f]|1[\da-f]|7f|5c|3f|23)/iu.test(raw)) return
  const host = /^https:\/\/([^/]+)(?:\/|$)/iu.exec(raw)?.[1]
  if (!host || !publicLinkHost(host)) return
  try {
    const url = new URL(raw)
    return url.protocol === "https:" && url.hostname === host.toLowerCase() ? url : undefined
  } catch { return }
}
