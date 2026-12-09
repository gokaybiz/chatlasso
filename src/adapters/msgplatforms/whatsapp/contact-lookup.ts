import { USyncQuery, USyncUser, jidNormalizedUser } from "@whiskeysockets/baileys"
import type { Socket } from "./transport.js"
import { isServiceJid } from "./config.js"
import { isOwnPhone, nativeUsers } from "./identity.js"

/** A cancelled SDK query can still settle later. Observe it, but never consume its late result. */
function whileActive<A>(promise: Promise<A>, signal: AbortSignal): Promise<A> {
  return new Promise((resolve, reject) => {
    let finished = false
    const finish = (f: () => void) => {
      if (finished) return
      finished = true
      signal.removeEventListener("abort", abort)
      f()
    }
    const abort = () => finish(() => reject(signal.reason ?? new Error("WhatsApp contact lookup cancelled.")))
    promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)))
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  })
}

/** Fresh native metadata only. Phone numbers are queries, never durable conversation identities. */
export async function lookupContactLid(socket: Socket, phone: string, ownLid: string, signal: AbortSignal, check: () => void): Promise<string> {
  check()
  signal.throwIfAborted()
  const pn = `${phone}@s.whatsapp.net`
  if (!/^[1-9]\d{6,14}$/u.test(phone) || isServiceJid(pn) || isOwnPhone(socket.user, pn))
    throw new Error("Invalid WhatsApp contact lookup.")
  if (!socket.onWhatsApp || !socket.executeUSyncQuery) throw new Error("WhatsApp native metadata lookup is unavailable.")
  const registered = await whileActive(socket.onWhatsApp(phone), signal)
  signal.throwIfAborted(); check()
  const exact = registered?.filter(row => row.exists && nativeUsers(row.jid)?.pn === pn) ?? []
  if (exact.length !== 1) throw new Error("WhatsApp could not verify one exact account for that phone number.")
  const query = new USyncQuery().withLIDProtocol().withContext("background").withUser(new USyncUser().withId(pn))
  const mapping = await whileActive(socket.executeUSyncQuery(query), signal)
  signal.throwIfAborted(); check()
  const matches = mapping?.list.filter(row => typeof row.id === "string" && jidNormalizedUser(row.id) === pn && typeof row.lid === "string") ?? []
  if (matches.length !== 1) throw new Error("WhatsApp returned no unique current LID mapping.")
  const aliases = nativeUsers(matches[0]!.id, matches[0]!.lid)
  if (!aliases?.lid || aliases.pn !== pn || aliases.lid === ownLid || isOwnPhone(socket.user, aliases.pn) || isServiceJid(aliases.lid))
    throw new Error("WhatsApp returned an invalid or conflicting account mapping.")
  return aliases.lid
}
