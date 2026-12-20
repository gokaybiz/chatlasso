import { Cause, Effect } from "effect"
import type { ChatDriver } from "../ports/capabilities.js"
import type { ChatMessage } from "../message.js"

/** Best-effort native typing refreshes remain bounded and scoped to one current request. */
export function withTyping<A, E, R>(driver: ChatDriver, message: ChatMessage, current: () => boolean, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  if (!driver.typing) return work
  const pulse = Effect.suspend(() => current() ? driver.typing!(message) : Effect.void).pipe(
    Effect.timeoutOption("2 seconds"),
    Effect.catchCause(cause => Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.void),
    Effect.asVoid
  )
  return Effect.scoped(Effect.gen(function*() {
    yield* Effect.forkScoped(Effect.forever(Effect.sleep("1 second").pipe(
      Effect.andThen(pulse), Effect.andThen(Effect.sleep("4 seconds")))))
    return yield* work
  }))
}
