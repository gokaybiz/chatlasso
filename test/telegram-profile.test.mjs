import assert from "node:assert/strict"
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { telegramProfile, readTelegramProfile, saveTelegramProfile, telegramProfileExists } from "../src/adapters/msgplatforms/telegram/profile.ts"

test("saved synthetic session cannot be replaced by a different account or read through an insecure profile", async t => {
  const root = await mkdtemp(join(tmpdir(), "chat-profile-permissions-")); t.after(() => rm(root, { force: true, recursive: true }))
  const p = telegramProfile(root), original = { accountId: "67", session: "synthetic-only" }
  assert.equal(await telegramProfileExists(root), false)
  await saveTelegramProfile(root, original)
  await assert.rejects(saveTelegramProfile(root, { accountId: "68", session: "other-fixture" }), /different Telegram account/)
  assert.deepEqual(await readTelegramProfile(root), original)
  if (process.platform !== "win32") {
    const duplicate = join(root, "hardlink"); await link(p.sessionFile, duplicate)
    await assert.rejects(readTelegramProfile(root), /invalid or insecure/); await rm(duplicate)
    await chmod(p.sessionFile, 0o644); await assert.rejects(readTelegramProfile(root), /invalid or insecure/)
    await chmod(p.sessionFile, 0o600); await chmod(p.accountDir, 0o755)
    await assert.rejects(telegramProfileExists(root), /invalid or insecure/)
    await assert.rejects(readTelegramProfile(root), /invalid or insecure/)
    await rm(p.accountDir, { recursive: true }); const other = join(root, "unrelated")
    await mkdir(other, { mode: 0o700 }); await symlink(other, p.accountDir)
    await assert.rejects(telegramProfileExists(root), /invalid or insecure/, "a dangling session in a linked directory is not an invitation to log in")
    await writeFile(join(other, "session.json"), JSON.stringify(original), { mode: 0o600 })
    await assert.rejects(readTelegramProfile(root), /invalid or insecure/)
  }
})
