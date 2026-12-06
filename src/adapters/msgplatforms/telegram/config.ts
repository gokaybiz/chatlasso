/** Exact Telegram peer types avoid collisions between a basic group and a channel with the same numeric ID. */
export type GroupId = `chat:${string}` | `supergroup:${string}`
export type Grants = ReadonlyMap<string, ReadonlySet<string>>
export interface Credentials {
  readonly apiId: number
  readonly apiHash: string
  readonly token: string
  readonly botId: string
}
const positiveId = /^[1-9]\d{0,18}$/u
export const isTelegramId = (id: string) => positiveId.test(id) && BigInt(id) <= 0x7fff_ffff_ffff_ffffn

export function credentials(env: NodeJS.ProcessEnv): Credentials {
  const id = env.TELEGRAM_API_ID ?? "", apiHash = env.TELEGRAM_API_HASH ?? "", token = env.TELEGRAM_BOT_TOKEN ?? ""
  const botId = /^([1-9]\d{0,18}):[\w-]{20,128}$/u.exec(token)?.[1]
  if (!positiveId.test(id) || Number(id) > 0x7fff_ffff || !/^[\da-f]{32}$/iu.test(apiHash) || !botId || !isTelegramId(botId))
    throw new Error("Telegram requires TELEGRAM_API_ID, TELEGRAM_API_HASH and a BotFather TELEGRAM_BOT_TOKEN.")
  return { apiId: Number(id), apiHash, token, botId }
}

/** Only an operator's explicit group/author pairs may be projected or retained, never wildcards. */
export function allowedGroups(raw: string | undefined): Grants {
  const invalid = () => new Error("TELEGRAM_ALLOWED_GROUPS must map exact chat:<id> or supergroup:<id> keys to nonempty arrays of authorized user ID strings.")
  let value: unknown
  try { value = JSON.parse(raw ?? "") } catch { throw invalid() }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid()
  const grants = new Map<string, ReadonlySet<string>>()
  for (const [group, authors] of Object.entries(value)) {
    const id = /^(?:chat|supergroup):([1-9]\d{0,18})$/u.exec(group)?.[1]
    if (!id || !isTelegramId(id) || !Array.isArray(authors) || !authors.length ||
        !authors.every((a: unknown) => typeof a === "string" && isTelegramId(a))) throw invalid()
    grants.set(group, new Set<string>(authors))
  }
  if (!grants.size) throw invalid()
  return grants
}
