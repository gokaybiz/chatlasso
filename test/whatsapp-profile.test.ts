import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { useMultiFileAuthState } from "@whiskeysockets/baileys"
import { inspectWhatsAppProfile, prepareWhatsAppProfile } from "../src/adapters/msgplatforms/whatsapp/profile.js"
import { HistoryStore } from "../src/adapters/msgplatforms/whatsapp/history.js"
import type { ChatMessage } from "../src/core/message.js"

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "wa-stopped-profile-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  return root
}

test("a stopped legacy profile moves as one directory: same Baileys login, archive, and replay receipts on subsequent starts", async t => {
  const root = await temp(t), old = join(root, "account-default"), current = join(root, "whatsapp-account-default")
  const auth = join(old, "auth"), account = "123@s.whatsapp.net", chat = "456@g.us"
  await mkdir(auth, { recursive: true, mode: 0o700 })
  const { state, saveCreds } = await useMultiFileAuthState(auth)
  state.creds.me = { id: account, name: "Fixture" }; await saveCreds()
  const msg: ChatMessage = { chatId: chat, threadId: chat, id: "original", timestamp: 1000, speaker: "Reader", text: "fixture original",
    fromSelf: false, mentionsSelf: false, isDirect: false, historical: true }
  const store = new HistoryStore(old, account)
  try { store.remember(msg); store.reserveId(chat, "delivered", 1200) } finally { store.close() }
  const inode = (await lstat(old)).ino, file = (await readdir(old)).find(f => f.endsWith(".sqlite"))!, dbInode = (await lstat(join(old, file))).ino
  await writeFile(join(old, "history-fixture.sqlite-wal"), "sidecar fixture", { mode: 0o600 })
  assert.equal((await inspectWhatsAppProfile(root)).authDir, auth)
  assert.deepEqual(await readdir(root), ["account-default"], "inspection did not migrate or create a sibling")
  for (let start = 0; start < 2; start++) {
    const p = await prepareWhatsAppProfile(root)
    assert.equal(p.accountDir, current); assert.equal((await lstat(current)).ino, inode)
    assert.equal((await lstat(join(current, file))).ino, dbInode)
    assert.deepEqual(await readdir(root), ["whatsapp-account-default"])
    assert.equal((await useMultiFileAuthState(p.authDir)).state.creds.me?.id, account)
    assert.equal(await readFile(join(current, "history-fixture.sqlite-wal"), "utf8"), "sidecar fixture")
    const reopened = new HistoryStore(current, account)
    try {
      assert.deepEqual(reopened.select({ ...msg, id: "new", timestamp: 2000 }, { limit: 1 }).map(m => m.text), ["fixture original"])
      assert.equal(reopened.reserveId(chat, "delivered", 1400), undefined)
    } finally { reopened.close() }
  }
})

test("ambiguous, linked, unsafe and locked profile transitions do not modify either account", async t => {
  for (const kind of ["both", "alias", "auth-link", "credential-link", "archive-link", "writable", "locked"]) {
    const root = await temp(t), old = join(root, "account-default"), current = join(root, "whatsapp-account-default")
    const other = await temp(t)
    await writeFile(join(other, "marker"), "untouched", { mode: 0o600 })
    if (kind === "alias") await symlink(other, old)
    else {
      await mkdir(old, { mode: 0o700 })
      if (kind === "auth-link") await symlink(other, join(old, "auth"))
      if (kind === "archive-link") await symlink(join(other, "marker"), join(old, "history-fixture.sqlite"))
      if (kind === "credential-link") { await mkdir(join(old, "auth")); await symlink(join(other, "marker"), join(old, "auth", "creds.json")) }
      if (kind === "writable") await chmod(old, 0o777)
      if (kind === "both") await mkdir(current, { mode: 0o700 })
      if (kind === "locked") await writeFile(join(root, ".whatsapp-profile-transition.lock"), "", { mode: 0o600 })
    }
    const before = (await readdir(root)).sort()
    await assert.rejects(prepareWhatsAppProfile(root), /Both WhatsApp|owned profile|lock the WhatsApp/)
    assert.deepEqual((await readdir(root)).sort(), before)
    assert.equal(await readFile(join(other, "marker"), "utf8"), "untouched")
  }
})
