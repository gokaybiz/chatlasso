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

export interface MemoryStore {
  list(scope: MemoryScope): Effect.Effect<readonly string[], Error>
  add(scope: MemoryScope, author: string, text: string): Effect.Effect<"added" | "duplicate" | "full", Error>
  forget(scope: MemoryScope, author: string, text: string): Effect.Effect<boolean, Error>
}

export interface MemoryQuery {
  readonly utterance: string
  readonly notes: readonly string[]
}

/** Validate model-selected 1-based slots and map them only to actual note text. */
export function selectedNotes(slots: unknown, notes: readonly string[]): readonly string[] | undefined {
  if (!Array.isArray(slots)) return
  const selected: string[] = []
  const seen = new Set<number>()
  for (const slot of slots) {
    if (!Number.isSafeInteger(slot) || (slot as number) < 1 || (slot as number) > notes.length || seen.has(slot as number)) return
    seen.add(slot as number)
    selected.push(notes[(slot as number) - 1]!)
  }
  return selected
}
