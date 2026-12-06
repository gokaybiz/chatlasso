// Compile-only regression fixture: included by typecheck, never executed by the test runner.
import { Effect, Layer } from "effect"
import { activeListeners } from "../src/operator/listeners.js"
import { NoteStores } from "../src/operator/note-store-service.js"

export function checkRequiredNoteStoreEnvironment(program: ReturnType<typeof activeListeners>): void {
  // @ts-expect-error The NoteStores requirement must be provided before running this program.
  Effect.runPromise(program)

  const provided = program.pipe(Effect.provide(Layer.succeed(NoteStores, {
    forDirectory: () => Effect.die("Compile-only factory must never execute")
  })))
  Effect.runPromise(provided)
}
