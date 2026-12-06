import { Effect, Layer } from "effect"
import { NoteStores } from "./note-store-service.js"

/** Concrete persistence is selected at the application boundary and loaded only when a listener needs notes. */
export const liveNoteStores = Layer.succeed(NoteStores, NoteStores.of({
  forDirectory: directory => Effect.tryPromise({
    try: async () => {
      const { makeSqliteNoteStore } = await import("../adapters/storage/sqlite-note-store.js")
      return makeSqliteNoteStore(directory)
    },
    catch: error => error instanceof Error ? error : new Error("Unable to initialize the note store.", { cause: error })
  })
}))
