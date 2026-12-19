import assert from "node:assert/strict"
import test from "node:test"
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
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

test("additive provenance migration preserves old note text and deletion ownership as unknown", async t => {
  const parent = await mkdtemp(join(tmpdir(), "mention-memory-migration-"))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const directory = join(parent, "private")
  await mkdir(directory, { mode: 0o700 })
  const db = new DatabaseSync(join(directory, "memory.sqlite"))
  db.exec(`CREATE TABLE notes (namespace TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL,
    author TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(namespace,chat,thread,author,text));
    INSERT INTO notes VALUES ('acct','room','thread','owner','preserved note');`)
  db.close()
  const store = makeSqliteMemory(directory), scope = { namespace: "acct", chatId: "room", threadId: "thread" }
  assert.deepEqual(await run(store.list(scope)), [{ text: "preserved note" }])
  assert.equal(await run(store.add(scope, "owner", "preserved note", { savedByLabel: "New label" })), "duplicate")
  assert.equal(await run(store.add(scope, "teacher", "source-backed note", { savedByLabel: "Ravi", sourceLabel: "Mira", sourceTime: Date.UTC(2025, 0, 2) })), "added")
  assert.deepEqual(await run(store.list(scope)), [{ text: "preserved note" },
    { text: "source-backed note", savedByLabel: "Ravi", sourceLabel: "Mira", sourceTime: Date.UTC(2025, 0, 2) }])
  const reopened = makeSqliteMemory(directory)
  assert.deepEqual(await run(reopened.list(scope)), [{ text: "preserved note" },
    { text: "source-backed note", savedByLabel: "Ravi", sourceLabel: "Mira", sourceTime: Date.UTC(2025, 0, 2) }])
  assert.equal(await run(store.forget(scope, "someone-else", "preserved note")), false)
  assert.equal(await run(store.forget(scope, "owner", "preserved note")), true)
})

test("SQLite group deletion candidates are unique, scoped, and conditional on the original row", async t => {
  const directory = await mkdtemp(join(tmpdir(), "note-candidate-")); t.after(() => rm(directory, { recursive: true, force: true }))
  const memory = makeSqliteMemory(directory), scope = { namespace: "account", chatId: "group", threadId: "group" }
  await run(memory.add(scope, "author-a", "unlabeled exact"))
  const candidate = await run(memory.groupDeletionCandidate!(scope, "unlabeled exact"))
  assert.equal(candidate?.author, "author-a"); assert.equal(candidate?.unlabeled, true)
  assert.equal(await run(memory.groupDeletionCandidate!( { ...scope, chatId: "other" }, "unlabeled exact")), undefined)
  assert.equal(await run(candidate!.removeIfUnchanged()), true)
  assert.equal(await run(candidate!.removeIfUnchanged()), false)

  await run(memory.add(scope, "author-a", "replace me"))
  const stale = await run(memory.groupDeletionCandidate!(scope, "replace me"))
  assert.equal(await run(memory.forget(scope, "author-a", "replace me")), true)
  await run(memory.add(scope, "author-a", "replace me"))
  assert.equal(await run(stale!.removeIfUnchanged()), false)
  assert.equal((await run(memory.list(scope))).some(note => note.text === "replace me"), true)

  await run(memory.add(scope, "author-b", "duplicate exact"))
  await run(memory.add(scope, "author-c", "duplicate exact"))
  assert.equal(await run(memory.groupDeletionCandidate!(scope, "duplicate exact")), undefined)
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
    assert.deepEqual(await run(memory.list(scope)), [{ text: "Launch is Friday" }, { text: "Launch is Friday" }])
    assert.equal(await run(memory.forget(scope, "author-b", "Launch")), false)
    assert.deepEqual(await run(memory.list({ ...scope, namespace: "whatsapp/account-b" })), [])
    assert.deepEqual(await run(memory.list({ ...scope, threadId: "thread-b" })), [])
    assert.equal(await run(memory.forget(scope, "author-b", "Launch is Friday")), true)
    assert.equal(await run(memory.forget(scope, "author-b", "Launch is Friday")), false)
    assert.deepEqual(await run(memory.list(scope)), [{ text: "Launch is Friday" }])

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
