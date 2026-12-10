import type { ChatChoice, ChatGrant, ChatInventory, ChatSelection } from "../core/ports/chat-selection.js"
import { allConversations } from "../core/ports/chat-selection.js"
import { cancelled, display, type PrivateTerminal, type Row } from "./checkbox.js"
import { isExactId, preferences, type ListenerChoice, type Preferences } from "./preferences.js"

export interface SelectableDriver {
  readonly key: string
  readonly label: string
  readonly binding?: string
  discover(): Promise<ChatInventory>
}

async function editChats(entry: SelectableDriver, old: ChatSelection | undefined, t: PrivateTerminal, signal?: AbortSignal): Promise<ChatSelection> {
  const { chats, account, manualDirect, groupAuthor, allChats } = await entry.discover()
  if ((account !== undefined && !isExactId(account)) || !Array.isArray(chats) || chats.length > 100_000)
    throw new Error("The driver returned an invalid conversation inventory.")
  const choices = new Map<string, ChatChoice>()
  for (const chat of chats) {
    if (!chat || !isExactId(chat.id) || !["group", "direct"].includes(chat.kind) || typeof chat.name !== "string" || choices.has(chat.id))
      throw new Error("The driver returned an ambiguous or invalid conversation choice.")
    choices.set(chat.id, chat)
  }
  const known = account === old?.account ? old?.chats ?? [] : []
  const selected = new Set<string>(), prior = new Map(known.map(g => [g.id, g]))
  const labels = new Map(known.filter(g => g.kind === "direct" && typeof g.label === "string").map(g => [g.id, g.label!]))
  for (const grant of known) {
    if (!choices.has(grant.id) && grant.kind === "direct" && manualDirect?.accepts(grant.id))
      choices.set(grant.id, { kind: "direct", id: grant.id, name: "Previously selected exact peer" })
    if (choices.get(grant.id)?.kind === grant.kind) selected.add(grant.id)
  }
  for (;;) {
    const list = [...choices.values()]
    const rows: Row[] = list.map(c => ({ label: `[${c.kind === "group" ? "Group" : "DM"}] ${display(labels.get(c.id) ?? c.name).slice(0, 100)}  (${c.id})`, detail: c.id, checked: selected.has(c.id) }))
    if (manualDirect) rows.push({ label: "+ Add an exact direct conversation…" })
    const wildcard = rows.length
    if (allChats === true && account !== undefined) rows.push({ label: "* All eligible conversations and human senders, including future ones", checked: allConversations(known) })
    const indices = await t.choose(`${entry.label}: allow only these conversations`, rows)
    if (allChats === true && account !== undefined && indices.includes(wildcard)) {
      if (indices.length !== 1) throw new Error("Choose either * or individual conversations, not both. Nothing saved.")
      if (await t.input("Type ALL to authorize current and future eligible conversations and senders on this account. Only proceed with the required consent.") !== "ALL") throw cancelled()
      return { account, chats: [{ kind: "all", id: "*" }] }
    }
    selected.clear()
    for (const i of indices) if (list[i]) selected.add(list[i].id)
    if (!manualDirect || !indices.includes(list.length)) break
    const id = await t.input(manualDirect.hint)
    signal?.throwIfAborted()
    let choice: ChatChoice
    if (manualDirect.resolve) {
      choice = await manualDirect.resolve(id, signal)
      signal?.throwIfAborted()
      if (!choice || choice.kind !== "direct" || !isExactId(choice.id) || !manualDirect.accepts(choice.id) || typeof choice.name !== "string" ||
          (choices.has(choice.id) && choices.get(choice.id)?.kind !== "direct"))
        throw new Error("Invalid resolved direct conversation. Nothing saved.")
    } else {
      if (!isExactId(id) || !manualDirect.accepts(id) || (choices.has(id) && choices.get(id)?.kind !== "direct"))
        throw new Error("Invalid direct conversation ID. Nothing saved.")
      choice = choices.get(id) ?? { kind: "direct", id, name: "Exact peer" }
    }
    const label = await t.input("Optional display label for this direct conversation (blank for none).", labels.get(choice.id) ?? "")
    if (label && (label !== label.trim() || label.length > 100 || /[\p{C}\p{Zl}\p{Zp}]/u.test(label)))
      throw new Error("Display labels must be printable text of at most 100 characters. Nothing saved.")
    if (label) labels.set(choice.id, label)
    else labels.delete(choice.id)
    choices.set(choice.id, choice)
    selected.add(choice.id)
  }
  const grants: ChatGrant[] = []
  for (const id of selected) {
    const c = choices.get(id)!
    if (c.kind === "group" && groupAuthor) {
      const was = prior.get(id)
      const input = await t.input(`${display(c.name).slice(0, 100)} (${id}): ${groupAuthor.hint}`, was?.kind === "group" ? was.authors?.join(",") : "")
      const authors = input.split(",").map(s => s.trim())
      if (!authors.every(a => isExactId(a) && groupAuthor.accepts(a)) || new Set(authors).size !== authors.length)
        throw new Error("An explicit list of distinct authorized sender IDs is required. Nothing saved.")
      grants.push({ kind: "group", id, authors })
    } else {
      // If the driver no longer supports expressing a previous author restriction, never drop it silently.
      if (c.kind === "group" && prior.get(id)?.authors) throw new Error("The driver no longer supports the saved sender restrictions. Nothing saved.")
      grants.push({ kind: c.kind, id, ...(c.kind === "direct" && labels.has(id) ? { label: labels.get(id)! } : {}) })
    }
  }
  return { ...(account === undefined ? {} : { account }), chats: grants }
}

export async function configureListeners(catalog: readonly SelectableDriver[], previous: Preferences | undefined, t: PrivateTerminal, signal?: AbortSignal): Promise<Preferences> {
  const old = new Map(previous?.listeners.map(l => [l.driver, l]))
  const indices = await t.choose("Select listening drivers", catalog.map(d => ({ label: d.label, detail: d.key, checked: old.has(d.key) })))
  const listeners: ListenerChoice[] = []
  for (const i of indices) {
    const entry = catalog[i]
    const before = old.get(entry.key)
    listeners.push({ driver: entry.key, ...(entry.binding ? { binding: entry.binding } : {}),
      ...await editChats(entry, before?.binding === entry.binding ? before : undefined, t, signal) })
  }
  const count = listeners.reduce((n, l) => n + l.chats.length, 0)
  const confirmation = count ? await t.input(`Save ${count} permission choice(s) on ${listeners.length} driver(s)? Press Enter to save; Esc cancels. Only select conversations whose participants consent to archiving and model use.`) :
    await t.input("No conversations will be listened to. Type NONE to save this and disable all listeners.")
  if (confirmation !== (count ? "" : "NONE")) throw cancelled()
  return preferences({ version: 1, listeners })
}
