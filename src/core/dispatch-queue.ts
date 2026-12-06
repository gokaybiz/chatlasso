import { Cause, Effect, Queue } from "effect"

export const DISPATCH_CAPACITY = 256
export const DISPATCH_WORKERS = 4

/** Synchronous bounded admission with FIFO turns across independent scopes. */
export class DispatchQueue<A> {
  private readonly ready: Queue.Queue<string, import("effect").Cause.Done>
  private readonly lanes = new Map<string, { items: A[]; active: boolean }>()
  private readonly accepted = new Set<string>()
  private pending = 0
  private closed = false

  private constructor(ready: Queue.Queue<string, import("effect").Cause.Done>) {
    this.ready = ready
  }

  static make<A>(): Effect.Effect<DispatchQueue<A>> {
    return Effect.map(Queue.make<string, import("effect").Cause.Done>({ capacity: DISPATCH_CAPACITY, strategy: "dropping" }),
      ready => new DispatchQueue<A>(ready))
  }

  /** Counts active work against capacity; rejected work is never remembered as accepted. */
  admit(scope: string, id: string, item: A): "accepted" | "duplicate" | "full" {
    const identity = JSON.stringify([scope, id])
    if (this.accepted.has(identity)) return "duplicate"
    if (this.closed || this.pending >= DISPATCH_CAPACITY) return "full"

    let lane = this.lanes.get(scope)
    if (!lane) {
      lane = { items: [], active: false }
      this.lanes.set(scope, lane)
      // At most one ready token exists per lane, hence at most DISPATCH_CAPACITY tokens.
      if (!Queue.offerUnsafe(this.ready, scope)) {
        this.lanes.delete(scope)
        return "full"
      }
    }
    lane.items.push(item)
    this.pending++
    this.accepted.add(identity)
    if (this.accepted.size > 4096) this.accepted.delete(this.accepted.values().next().value!)
    return "accepted"
  }

  take(scope: string): A | undefined {
    const lane = this.lanes.get(scope)
    if (!lane || lane.active || lane.items.length === 0) return undefined
    lane.active = true
    return lane.items.shift()
  }

  /** Completes one turn and requeues the lane at the tail only after its active job ends. */
  complete(scope: string): void {
    const lane = this.lanes.get(scope)
    if (!lane?.active) return
    lane.active = false
    this.pending--
    if (lane.items.length === 0) this.lanes.delete(scope)
    else if (!Queue.offerUnsafe(this.ready, scope)) throw new Error("Dispatch ready-lane capacity invariant violated")
    if (this.closed && this.pending === 0) Queue.endUnsafe(this.ready)
  }

  get pendingCount(): number { return this.pending }

  end(): Effect.Effect<boolean> {
    this.closed = true
    return this.pending === 0 ? Queue.end(this.ready) : Effect.succeed(true)
  }

  runWorkers(f: (item: A) => Effect.Effect<unknown>): Effect.Effect<void> {
    const worker: Effect.Effect<void> = Effect.suspend(() => Queue.take(this.ready).pipe(
      Effect.flatMap(scope => {
        const item = this.take(scope)
        if (item === undefined) return worker
        return f(item).pipe(Effect.ensuring(Effect.sync(() => this.complete(scope))), Effect.andThen(worker))
      }),
      Effect.catch(error => Cause.isDone(error) ? Effect.void : Effect.die(error))
    ))
    return Effect.all(Array.from({ length: DISPATCH_WORKERS }, () => worker), { concurrency: DISPATCH_WORKERS, discard: true })
  }
}
