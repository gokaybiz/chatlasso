import type { Effect } from "effect"

export const MAX_NOTES = 16
export const MAX_NOTE_CHARS = 240

export interface MemoryIdentity {
  readonly namespace: string
  readonly author: string
}

export interface MemoryScope {
  readonly namespace: string
  readonly chatId: string
  readonly threadId: string
}

export interface MemoryProvenance {
  readonly savedByLabel?: string
  readonly sourceLabel?: string
  readonly sourceTime?: number
}

export interface MemoryEntry extends MemoryProvenance { readonly text: string }

/** Public attribution is display-only; strip controls and bound it before persistence or rendering. */
export function publicMemoryLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const label = value.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 120).trim()
  return label || undefined
}

export interface MemoryStore {
  list(scope: MemoryScope): Effect.Effect<readonly MemoryEntry[], Error>
  add(scope: MemoryScope, author: string, text: string, provenance?: MemoryProvenance): Effect.Effect<"added" | "duplicate" | "full", Error>
  forget(scope: MemoryScope, author: string, text: string): Effect.Effect<boolean, Error>
  /** Optional bounded, read-only view of this author's notes for safe exact-match recovery. */
  listOwned?(scope: MemoryScope, author: string): Effect.Effect<readonly MemoryEntry[], Error>
  /** Optional unique exact scoped candidate for guarded group deletion; never used for ordinary reads. */
  groupDeletionCandidate?(scope: MemoryScope, text: string, matches?: (entry: MemoryEntry) => boolean): Effect.Effect<{
    readonly author: string
    readonly unlabeled: boolean
    readonly removeIfUnchanged: () => Effect.Effect<boolean, Error>
  } | undefined, Error>
}

export interface MemoryQuery {
  readonly utterance: string
  readonly notes: readonly MemoryEntry[]
}

/** Validate model-selected 1-based slots and map them only to actual note text. */
export function selectedNotes<T>(slots: unknown, notes: readonly T[]): readonly T[] | undefined {
  if (!Array.isArray(slots)) return
  const selected: T[] = []
  const seen = new Set<number>()
  for (const slot of slots) {
    if (!Number.isSafeInteger(slot) || (slot as number) < 1 || (slot as number) > notes.length || seen.has(slot as number)) return
    seen.add(slot as number)
    selected.push(notes[(slot as number) - 1]!)
  }
  return selected
}
