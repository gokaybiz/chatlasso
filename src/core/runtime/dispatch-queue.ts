import { Cause, Effect, Queue } from "effect"

export const DISPATCH_CAPACITY = 256
export const DISPATCH_WORKERS = 4
interface Item<A> { readonly id: string; readonly value: A }

/** One ready token per nonempty, inactive lane. A worker only returns a lane after delivery. */
export class DispatchQueue<A> {
  private readonly lanes = new Map<string, Item<A>[]>()
  private readonly unfinished = new Set<string>()
  private readonly recent = new Set<string>()
  private closed = false
  private constructor(private readonly ready: Queue.Queue<string, Cause.Done>) {}

  static make<A>(): Effect.Effect<DispatchQueue<A>> {
    return Effect.map(Queue.make<string, Cause.Done>({ capacity: DISPATCH_CAPACITY, strategy: "dropping" }), q => new DispatchQueue<A>(q))
  }

  /** Don't charge quota or construct work for duplicates and capacity rejects. */
  admit(scope: string, id: string, prepare: () => A | undefined): "accepted" | "duplicate" | "full" | "filtered" {
    const key = JSON.stringify([scope, id])
    if (this.unfinished.has(key) || this.recent.has(key)) return "duplicate"
    if (this.closed || this.unfinished.size >= DISPATCH_CAPACITY) return "full"
    const value = prepare()
    if (value === undefined) return "filtered"
    const item = { id: key, value }, lane = this.lanes.get(scope)
    this.unfinished.add(key)
    if (lane) lane.push(item)
    else {
      this.lanes.set(scope, [item])
      this.schedule(scope)
    }
    return "accepted"
  }

  private schedule(scope: string) {
    // At most one ready token per unfinished scope; the queue has one slot per allowed job.
    if (!Queue.offerUnsafe(this.ready, scope)) throw new Error("Dispatch ready-lane capacity invariant violated")
  }

  private complete(scope: string, id: string) {
    this.unfinished.delete(id)
    this.recent.add(id)
    if (this.recent.size > 4096) this.recent.delete(this.recent.values().next().value!)
    if (this.lanes.get(scope)!.length) this.schedule(scope)
    else this.lanes.delete(scope)
    if (this.closed && this.pendingCount === 0) Queue.endUnsafe(this.ready)
  }

  get pendingCount() { return this.unfinished.size }

  end(): Effect.Effect<boolean> {
    this.closed = true
    return this.pendingCount === 0 ? Queue.end(this.ready) : Effect.succeed(true)
  }

  runWorkers(f: (item: A) => Effect.Effect<unknown>): Effect.Effect<void> {
    const turn = Effect.flatMap(Queue.take(this.ready), scope => {
      const item = this.lanes.get(scope)!.shift()!
      return Effect.suspend(() => f(item.value)).pipe(Effect.ensuring(Effect.sync(() => this.complete(scope, item.id))))
    })
    const worker = Effect.forever(turn).pipe(Effect.catch(error => Cause.isDone(error) ? Effect.void : Effect.die(error)))
    return Effect.all(Array.from({ length: DISPATCH_WORKERS }, () => worker), { concurrency: DISPATCH_WORKERS, discard: true })
  }
}
