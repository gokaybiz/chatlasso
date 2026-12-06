/** Exact Telegram peer types avoid collisions between a basic group and a channel with the same numeric ID. */
import { Effect, Schema } from "effect"
import type { ChatSelection } from "../../../core/ports/chat-selection.js"

export type GroupId = `chat:${string}` | `supergroup:${string}`
export type Grants = ReadonlyMap<string, ReadonlySet<string>>
export interface Credentials {
  readonly apiId: number
  readonly apiHash: string
}
const CredentialsInput = Schema.Struct({ apiId: Schema.Number, apiHash: Schema.String })
const GrantInput = Schema.Record(Schema.String, Schema.Array(Schema.String))
const positiveId = /^[1-9]\d{0,18}$/u
export const isTelegramId = (id: string) => typeof id === "string" && positiveId.test(id) && BigInt(id) <= 0x7fff_ffff_ffff_ffffn
// Telegram's documented internal users are not private human correspondents (core.telegram.org/api/peers).
const serviceUsers = new Set(["777000", "1271266957", "1087968824", "136817688", "5434988373"])
export const humanId = (id: string) => isTelegramId(id) && !serviceUsers.has(id)

export function selectionGrants(selection: ChatSelection) {
  const account = selection.account, groups = new Map<string, ReadonlySet<string>>(), directs = new Set<string>()
  const invalid = () => new Error("Telegram selection contains an invalid chat or sender grant.")
  if (typeof account !== "string" || !account.startsWith("telegram:user:") || !humanId(account.slice(14)) || !Array.isArray(selection.chats)) throw invalid()
  for (const grant of selection.chats) {
    if (!grant || typeof grant.id !== "string" || groups.has(grant.id) || directs.has(grant.id)) throw invalid()
    const { id, kind, authors } = grant
    if (kind === "direct" && id.startsWith("user:") && humanId(id.slice(5)) && `telegram:${id}` !== account && authors === undefined) directs.add(id)
    else if (kind === "group" && /^(chat|supergroup):/u.test(id) && isTelegramId(id.slice(id.indexOf(":") + 1)) &&
        Array.isArray(authors) && authors.length && authors.every(humanId) && new Set(authors).size === authors.length) groups.set(id, new Set(authors))
    else throw invalid()
  }
  return { account, groups, directs }
}

export function credentials(env: NodeJS.ProcessEnv): Effect.Effect<Credentials, Error> {
  const id = env.TELEGRAM_API_ID ?? "", apiHash = env.TELEGRAM_API_HASH ?? ""
  const invalid = () => new Error("Telegram requires a positive int32 TELEGRAM_API_ID and a 32-character hexadecimal TELEGRAM_API_HASH.")
  return Effect.gen(function*() {
    const decoded = yield* Schema.decodeUnknownEffect(CredentialsInput)({ apiId: Number(id), apiHash }).pipe(Effect.mapError(invalid))
    if (!/^[1-9]\d*$/u.test(id) || Number(id) > 0x7fff_ffff || !/^[\da-f]{32}$/iu.test(apiHash)) return yield* Effect.fail(invalid())
    return decoded
  })
}

/** Only an operator's explicit group/author pairs may be projected or retained, never wildcards. */
export function allowedGroups(raw: string | undefined): Effect.Effect<Grants, Error> {
  const invalid = () => new Error("TELEGRAM_ALLOWED_GROUPS must map exact chat:<id> or supergroup:<id> keys to nonempty arrays of authorized user ID strings.")
  return Effect.gen(function*() {
    let value: unknown
    try { value = JSON.parse(raw ?? "") } catch { return yield* Effect.fail(invalid()) }
    const decoded = yield* Schema.decodeUnknownEffect(GrantInput)(value).pipe(Effect.mapError(() => invalid())) as Effect.Effect<Record<string, ReadonlyArray<string>>, Error>
    const grants = new Map<string, ReadonlySet<string>>()
    for (const [group, authors] of Object.entries(decoded)) {
      const id = /^(?:chat|supergroup):([1-9]\d{0,18})$/u.exec(group)?.[1]
      if (!id || !isTelegramId(id) || !authors.length || !authors.every(isTelegramId)) return yield* Effect.fail(invalid())
      grants.set(group, new Set(authors))
    }
    if (!grants.size) return yield* Effect.fail(invalid())
    return grants
  }) as Effect.Effect<Grants, Error>
}
