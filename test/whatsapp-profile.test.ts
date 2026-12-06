import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { inspectWhatsAppProfile, prepareWhatsAppProfile } from "../src/adapters/msgplatforms/whatsapp/profile.js"

test("WhatsApp uses only its canonical profile and leaves legacy state untouched", async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-profile-")); t.after(() => rm(root, { force: true, recursive: true }))
  const legacy = join(root, "account-default"), marker = join(legacy, "private-marker")
  await mkdir(legacy, { recursive: true, mode: 0o700 }); await writeFile(marker, "untouched", { mode: 0o600 })
  const before = await inspectWhatsAppProfile(root)
  assert.equal(before.accountDir, join(root, "whatsapp-account-default"))
  assert.equal(before.credentialsFileStatus, "missing")
  assert.deepEqual(await readdir(legacy), ["private-marker"])
  const profile = await prepareWhatsAppProfile(root)
  assert.equal(profile.accountDir, join(root, "whatsapp-account-default"))
  assert.equal(await readFile(marker, "utf8"), "untouched")
  assert.deepEqual((await readdir(root)).sort(), ["account-default", "whatsapp-account-default"])
  assert.deepEqual(await readdir(profile.authDir), [])
})

test("canonical profile paths reject links and unsafe ownership modes without touching legacy data", async t => {
  const root = await mkdtemp(join(tmpdir(), "wa-profile-")); t.after(() => rm(root, { force: true, recursive: true }))
  const canonical = join(root, "whatsapp-account-default")
  await mkdir(canonical, { mode: 0o700 }); await chmod(canonical, 0o777)
  await assert.rejects(prepareWhatsAppProfile(root), /owned profile paths/)
  assert.deepEqual(await readdir(root), ["whatsapp-account-default"])
})
