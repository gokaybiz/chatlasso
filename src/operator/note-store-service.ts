import { Context, Effect } from "effect"
import type { MemoryStore } from "../core/ports/memory.js"

/** Lazily constructs a note store for a private, already-scoped directory. */
export class NoteStores extends Context.Service<NoteStores, {
  forDirectory(directory: string): Effect.Effect<MemoryStore, Error>
}>()("chat-lasso/operator/NoteStores") {}
