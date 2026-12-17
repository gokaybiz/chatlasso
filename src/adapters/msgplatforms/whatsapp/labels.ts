import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { jidNormalizedUser, type GroupMetadata } from "@whiskeysockets/baileys"
import { participantTag, publicContactLabel } from "./messages.js"
import { nativeUsers } from "./identity.js"
import { directJid } from "./config.js"

/** Resolve only metadata supplied by this exact group, and only explicit, unambiguous PN/LID pairs. */
export function groupPublicNames(metadata: GroupMetadata, chat: string, synced: ReadonlyMap<string, string>) {
  const pairs = metadata.participants.map(participant => {
    const users = nativeUsers(participant.id, participant.lid, participant.phoneNumber)
    return users ? { participant, users } : undefined
  }).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
  const pnToLids = new Map<string, Set<string>>(), lidToPns = new Map<string, Set<string>>()
  for (const { users } of pairs) if (users.pn && users.lid) {
    const lids = pnToLids.get(users.pn) ?? new Set<string>(); lids.add(users.lid); pnToLids.set(users.pn, lids)
    const pns = lidToPns.get(users.lid) ?? new Set<string>(); pns.add(users.pn); lidToPns.set(users.lid, pns)
  }
  const names = new Map<string, string>()
  for (const { participant, users } of pairs) {
    const lid = users.lid
    if (!lid) continue
    const name = publicContactLabel(participant) ?? synced.get(lid) ?? (
      users.pn && pnToLids.get(users.pn)?.size === 1 && lidToPns.get(lid)?.size === 1 ? synced.get(users.pn) : undefined
    )
    if (name) names.set(participantTag(chat, lid), name)
  }
  return names
}

export interface AliasFile {
  readonly version: 1
  readonly account: string
  readonly groups: Readonly<Record<string, Readonly<Record<string, string>>>>
}

const validLabel = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 64 && /\p{L}/u.test(value) && /^[\p{L}\p{M}\p{N}_. -]+$/u.test(value.trim())

/** Optional private local aliases are keyed by authenticated account, exact group and stable speaker key. */
export async function readGroupAliases(accountDir: string, account: string, chat: string): Promise<ReadonlyMap<string, string>> {
  const path = join(accountDir, "aliases.json")
  try {
    const file = await lstat(path), uid = process.getuid?.()
    if (!file.isFile() || file.nlink !== 1 || (uid !== undefined && file.uid !== uid) || (file.mode & 0o077) !== 0) return new Map()
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
    if (!parsed || typeof parsed !== "object") return new Map()
    const data = parsed as Partial<AliasFile>
    if (data.version !== 1 || data.account !== account || !data.groups || typeof data.groups !== "object") return new Map()
    const room = data.groups[chat]
    if (!room || typeof room !== "object" || Array.isArray(room)) return new Map()
    const names = new Map<string, string>()
    for (const [key, name] of Object.entries(room)) if (/^[0-9a-f]{64}$/u.test(key) && validLabel(name)) names.set(key, name.trim())
    return names
  } catch { return new Map() }
}

/** Normalize exact participant IDs before metadata is used; malformed identifiers never enter joins. */
export function publicContactNames(contacts: readonly { readonly id?: string; readonly notify?: string; readonly username?: string }[]) {
  const names = new Map<string, string>()
  for (const contact of contacts) {
    if (typeof contact.id !== "string" || !directJid(contact.id)) continue
    let id: string
    try { id = jidNormalizedUser(contact.id) } catch { continue }
    const name = publicContactLabel(contact)
    if (name) names.set(id, name)
  }
  return names
}
