import assert from "node:assert/strict"
import test from "node:test"
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { makeSqliteMemory } from "../src/adapters/storage/sqlite-note-store.js"
import { MAX_NOTE_CHARS } from "../src/core/ports/memory.js"

const run = <A>(effect: Effect.Effect<A, Error>) => Effect.runPromise(effect)

test("private note storage rejects linked directories, files and SQLite sidecars without touching their targets", { skip: process.platform === "win32" }, async t => {
  const parent = await mkdtemp(join(tmpdir(), "note-store-isolation-"))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const scope = { namespace: "fixture", chatId: "room", threadId: "room" }
  const other = join(parent, "other")
  await mkdir(other, { mode: 0o700 })
  const marker = join(other, "marker")
  await writeFile(marker, "fixture", { mode: 0o600 })
  for (const kind of ["directory", "file", "hardlink", "sidecar"]) {
    const dir = join(parent, kind)
    if (kind === "directory") await symlink(other, dir)
    else {
      await mkdir(dir, { mode: 0o700 })
      if (kind === "hardlink") await link(marker, join(dir, "memory.sqlite"))
      else await symlink(marker, join(dir, kind === "file" ? "memory.sqlite" : "memory.sqlite-wal"))
    }
    await assert.rejects(run(makeSqliteMemory(dir).add(scope, "owner", "note")), /Memory store operation failed/)
    assert.equal(await readFile(marker, "utf8"), "fixture"); assert.deepEqual(await readdir(other), ["marker"])
  }
})

test("SQLite memory is lazy, private, persistent, scope-separated, owner-exact and bounded", async () => {
  const parent = await mkdtemp(join(tmpdir(), "mention-memory-test-"))
  const directory = join(parent, "private")
  try {
    const memory = makeSqliteMemory(directory)
    assert.equal((await import("node:fs")).existsSync(directory), false)
    const scope = { namespace: "whatsapp/account-a", chatId: "same-chat", threadId: "thread-a" }
    assert.equal(await run(memory.add(scope, "author-a", "Launch is Friday")), "added")
    assert.equal(await run(memory.add(scope, "author-a", "Launch is Friday")), "duplicate")
    assert.equal(await run(memory.add(scope, "author-b", "Launch is Friday")), "added")
    assert.deepEqual(await run(memory.list(scope)), ["Launch is Friday", "Launch is Friday"])
    assert.equal(await run(memory.forget(scope, "author-b", "Launch")), false)
    assert.deepEqual(await run(memory.list({ ...scope, namespace: "whatsapp/account-b" })), [])
    assert.deepEqual(await run(memory.list({ ...scope, threadId: "thread-b" })), [])
    assert.equal(await run(memory.forget(scope, "author-b", "Launch is Friday")), true)
    assert.equal(await run(memory.forget(scope, "author-b", "Launch is Friday")), false)
    assert.deepEqual(await run(memory.list(scope)), ["Launch is Friday"])

    const otherScope = { namespace: "acct", chatId: "chat", threadId: "thread" }
    for (let n = 0; n < 16; n++) assert.equal(await run(memory.add(otherScope, `a${n}`, `note ${n}`)), "added")
    assert.equal(await run(memory.add(otherScope, "a0", "note 0")), "duplicate")
    assert.equal(await run(memory.add(otherScope, "extra", "seventeenth")), "full")
    await assert.rejects(run(memory.add(otherScope, "a", "x".repeat(MAX_NOTE_CHARS + 1))), /Invalid memory entry/)
    const simultaneous = await Promise.all(Array.from({ length: 20 }, (_, n) => run(memory.add({ namespace: "atomic", chatId: "c", threadId: "t" }, `author-${n}`, `value-${n}`))))
    assert.equal(simultaneous.filter(result => result === "added").length, 16)
    assert.equal(simultaneous.filter(result => result === "full").length, 4)
    assert.equal((await run(memory.list({ namespace: "atomic", chatId: "c", threadId: "t" }))).length, 16)

    const restarted = makeSqliteMemory(directory)
    assert.equal(await run(restarted.forget(scope, "author-a", "Launch is Friday")), true)
    assert.deepEqual(await run(restarted.list(scope)), [])
    assert.equal((await stat(directory)).mode & 0o777, 0o700)
    assert.equal((await stat(join(directory, "memory.sqlite"))).mode & 0o777, 0o600)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})
