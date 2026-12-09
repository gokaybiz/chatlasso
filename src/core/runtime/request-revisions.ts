import { Effect, Option } from "effect"
import type { ChatMessage } from "../message.js"
import type { Route } from "../routing.js"

const MAX_FRAMES = 128
const RETENTION_MS = 30 * 60_000
interface Frame<T> {
  readonly binding: string
  readonly route: Route<T>
  readonly expires: number
  readonly changed: Set<() => void>
  readonly pending: Set<ChatMessage>
  retained: boolean
  sequence: number
  current: ChatMessage
  parent?: T
}

/** Bounded normalized request context, never raw SDK payloads or account credentials. */
export class RequestRevisions<T> {
  private readonly frames = new Map<string, Frame<T>>()
  constructor(private readonly now: () => number,
    private readonly continuation: (message: ChatMessage) => { readonly utterance: string } | undefined = () => undefined) {}

  accept(message: ChatMessage, routeMessage: () => Route<T> | undefined): { readonly route: Route<T> | undefined; readonly current: () => boolean } | undefined {
    this.prune()
    const revision = message.revision, key = this.key(message), binding = this.binding(message)
    let frame = this.frames.get(key), normalRoute: Route<T> | undefined
    if (!revision) {
      if (frame) return
      normalRoute = routeMessage()
      if (!normalRoute) return
    } else {
      if (!Number.isSafeInteger(revision.sequence) || revision.sequence < 1 || !Number.isSafeInteger(revision.editedAt) ||
        revision.editedAt < message.timestamp || revision.editedAt > 8_640_000_000_000_000 ||
        message.historical !== false || !message.speakerKey?.trim()) return
      if (frame) {
        if (frame.binding !== binding || revision.sequence <= frame.sequence ||
          revision.editedAt < (frame.current.revision?.editedAt ?? message.timestamp)) return
        frame.sequence = revision.sequence
        frame.current = message
        frame.pending.add(message)
        this.notify(frame)
        const candidate = routeMessage() ?? this.continuation(message)
        if (!candidate) return { route: undefined, current: () => this.isCurrent(message) }
        const route: Route<T> = !("utterance" in candidate) ? { kind: "help" } :
          frame.route.kind === "help" ? { kind: "addressed", utterance: candidate.utterance } : { ...frame.route, utterance: candidate.utterance }
        return { route, current: () => this.isCurrent(message) }
      }
      normalRoute = routeMessage()
      if (!normalRoute) return
    }
    frame = { binding, route: normalRoute!, expires: this.now() + RETENTION_MS, sequence: revision?.sequence ?? 0, current: message,
      changed: new Set(), pending: new Set([message]), retained: false }
    this.frames.set(key, frame)
    return { route: frame.route, current: () => this.isCurrent(message) }
  }

  isCurrent(message: ChatMessage) {
    const key = this.key(message), frame = this.frames.get(key)
    if (!frame) return false
    if (frame.expires <= this.now()) { this.remove(key); return false }
    return frame.current === message
  }
  /** Pending work is already bounded by dispatch capacity; retention must not cancel an ordinary burst. */
  finish(message: ChatMessage, admitted: boolean) {
    const key = this.key(message), frame = this.frames.get(key)
    if (!frame?.pending.delete(message)) return
    frame.retained ||= admitted
    if (!frame.pending.size) {
      if (!frame.retained) this.remove(key)
      else { this.frames.delete(key); this.frames.set(key, frame) }
    }
    let completed = [...this.frames.values()].filter(value => !value.pending.size).length
    for (const [id, value] of this.frames) {
      if (completed <= MAX_FRAMES) break
      if (!value.pending.size) { this.remove(id); completed-- }
    }
  }
  authorizeParent(message: ChatMessage, parent: T) {
    const frame = this.frames.get(this.key(message))
    if (frame?.current === message) frame.parent = parent
  }
  authorizedParent(message: ChatMessage, parent: T) {
    return this.isCurrent(message) && this.frames.get(this.key(message))?.parent === parent
  }

  /** Cancellation is limited to generation. Native delivery must settle and retain its receipt. */
  generate<A, E, R>(message: ChatMessage, effect: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> {
    return Effect.suspend(() => {
      if (!this.isCurrent(message)) return Effect.succeed(Option.none<A>())
      const frame = this.frames.get(this.key(message))!
      const changed = Effect.callback<void>(resume => {
        const done = () => resume(Effect.void)
        frame.changed.add(done)
        if (!this.isCurrent(message)) done()
        return Effect.sync(() => { frame.changed.delete(done) })
      })
      const invalidated = Effect.raceFirst(changed, Effect.sleep(Math.max(0, frame.expires - this.now())))
      return Effect.raceFirst(Effect.map(effect, Option.some), Effect.as(invalidated, Option.none<A>()))
    })
  }

  private key(m: ChatMessage) { return JSON.stringify([m.chatId, m.threadId, m.id]) }
  private binding(m: ChatMessage) {
    return JSON.stringify([m.chatId, m.threadId, m.id, m.isDirect, m.speakerKey, m.timestamp, m.sequence ?? null, m.replyToId ?? null, m.fromSelf, m.selfOrigin])
  }
  private notify(frame: Frame<T>) { for (const changed of [...frame.changed]) changed(); frame.changed.clear() }
  private remove(key: string) {
    const frame = this.frames.get(key)
    this.frames.delete(key)
    if (frame) this.notify(frame)
  }
  private prune() { for (const [key, frame] of this.frames) if (frame.expires <= this.now()) this.remove(key) }
}
