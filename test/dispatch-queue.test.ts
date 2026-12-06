import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { DISPATCH_CAPACITY, DISPATCH_WORKERS, DispatchQueue } from "../src/core/runtime/dispatch-queue.js"

const within = async (promise: Promise<void>) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("dispatch test barrier timed out")), 2_000) })])
  } finally { if (timer) clearTimeout(timer) }
}

test("same-scope requests retain FIFO at 10 and 40 while another scope progresses", async () => {
  for (const count of [10, 40]) {
    const queue = await Effect.runPromise(DispatchQueue.make<string>())
    let releaseA!: () => void
    const blockedA = new Promise<void>(resolve => { releaseA = resolve })
    let beganA!: () => void
    const startedA = new Promise<void>(resolve => { beganA = resolve })
    let finishedB!: () => void
    const completedB = new Promise<void>(resolve => { finishedB = resolve })
    const order: string[] = []
    for (let i = 0; i < count; i++) assert.equal(queue.admit("room/thread-a", `a${i}`, () => `a${i}`), "accepted")
    assert.equal(queue.admit("room/thread-b", "b", () => "b"), "accepted")
    await Effect.runPromise(queue.end())
    const workers = queue.runWorkers(item => Effect.promise(async () => {
      if (item === "a0") { beganA(); await blockedA }
      order.push(item)
      if (item === "b") finishedB()
    }))
    const running = Effect.runPromise(workers)
    await within(startedA)
    await within(completedB)
    assert.equal(order.includes("b"), true, "B must progress while A is blocked")
    assert.equal(order.filter(item => item.startsWith("a")).length, 0, "A's active turn is not complete yet")
    releaseA()
    await running
    assert.deepEqual(order.filter(item => item.startsWith("a")), Array.from({ length: count }, (_, i) => `a${i}`))
    assert.ok(order.indexOf("b") < order.indexOf("a0"), "B completes before blocked A resumes")
  }
})

test("four independent workers are the concurrency ceiling and each scope stays serial", async () => {
  const queue = await Effect.runPromise(DispatchQueue.make<number>())
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let started!: () => void
  const firstWave = new Promise<void>(resolve => { started = resolve })
  let active = 0, peak = 0, startedCount = 0
  for (let i = 0; i < 12; i++) {
    assert.equal(queue.admit(`scope-${i}`, `${i}`, () => i), "accepted")
    assert.equal(queue.admit(`scope-${i}`, `${i}-second`, () => i + 100), "accepted")
  }
  await Effect.runPromise(queue.end())
  const workers = queue.runWorkers(item => Effect.promise(async () => {
    active++
    peak = Math.max(peak, active)
    if (item < 12) {
      startedCount++
      if (startedCount === DISPATCH_WORKERS) started()
      await blocked
    }
    active--
  }))
  const running = Effect.runPromise(workers)
  await within(firstWave)
  assert.equal(peak, DISPATCH_WORKERS)
  release()
  await running
  assert.equal(peak, DISPATCH_WORKERS)
  assert.equal(queue.pendingCount, 0)
})

test("capacity counts active and waiting work; duplicates and rejected IDs remain distinct", async () => {
  const queue = await Effect.runPromise(DispatchQueue.make<number>())
  let accepted = 0, full = 0
  for (let i = 0; i < 300; i++) {
    const result = queue.admit(`scope-${i}`, `id-${i}`, () => i)
    if (result === "accepted") accepted++
    if (result === "full") full++
  }
  assert.equal(accepted, DISPATCH_CAPACITY)
  assert.equal(full, 44)
  assert.equal(queue.pendingCount, DISPATCH_CAPACITY)
  assert.equal(queue.admit("scope-0", "id-0", () => assert.fail("duplicate charged")), "duplicate")
  assert.equal(queue.admit("scope-299", "id-299", () => assert.fail("overflow charged")), "full")
  const seen: number[] = []
  let first!: () => void
  const processedOne = new Promise<void>(resolve => { first = resolve })
  const running = Effect.runPromise(queue.runWorkers(item => Effect.sync(() => {
    seen.push(item)
    if (seen.length === 1) first()
  })))
  await processedOne
  assert.equal(queue.admit("scope-299", "id-299", () => 299), "accepted", "capacity rejection did not reserve the ID")
  await Effect.runPromise(queue.end())
  await running
  assert.equal(seen.length, DISPATCH_CAPACITY + 1)
  assert.equal(queue.pendingCount, 0)
})

test("finite drain is clean and cancellation interrupts a blocked job", async () => {
  const drained = await Effect.runPromise(DispatchQueue.make<number>())
  for (let i = 0; i < 7; i++) drained.admit("one", String(i), () => i)
  await Effect.runPromise(drained.end())
  const received: number[] = []
  await Effect.runPromise(drained.runWorkers(item => Effect.sync(() => { received.push(item) })))
  assert.deepEqual(received, [0, 1, 2, 3, 4, 5, 6])
  assert.equal(drained.pendingCount, 0)

  const interrupted = await Effect.runPromise(DispatchQueue.make<number>())
  interrupted.admit("blocked", "id", () => 1)
  let began!: () => void
  const started = new Promise<void>(resolve => { began = resolve })
  const abort = new AbortController()
  const running = Effect.runPromise(interrupted.runWorkers(() => Effect.sync(began).pipe(Effect.andThen(Effect.never))), { signal: abort.signal })
  await started
  abort.abort()
  await assert.rejects(running)
  assert.equal(interrupted.pendingCount, 0, "cancellation releases active queue capacity")
})
