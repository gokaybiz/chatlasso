import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { proto } from "@whiskeysockets/baileys"
import { replayCapture } from "../scripts/replay-capture.js"

function packet(id: string, text: string, fromMe = false, room = "12345@g.us") {
  const bytes = proto.WebMessageInfo.encode({
    key: { id, remoteJid: room, participant: "123@s.whatsapp.net", fromMe },
    messageTimestamp: 100, pushName: "Fixture label", message: { conversation: text }
  }).finish()
  return JSON.stringify({ originalWebMessageInfoBase64: Buffer.from(bytes).toString("base64") })
}

test("capture replay decodes native envelopes; only masked rows reach the in-process fixture", async t => {
  const dir = await mkdtemp(join(tmpdir(), "replay-check-"))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const file = join(dir, "input.ndjson"), ordinary = packet("one", "Do not print this synthetic line.")
  await writeFile(file, [ordinary, ordinary, packet("two", "@Gokai remember something"), packet("three", "/help"),
    packet("four", "Own body", true), packet("five", "Gokai, only a name")].join("\n"))
  assert.deepEqual(await replayCapture(file), {
    captureRows: 6, distinctNative: 5, selfExcluded: 1, unreadablePeer: 0, interactions: 2,
    eligibleReplayed: 2, checked: 2, plans: 1, historyReads: 1, summaryMaps: 1, localDeliveries: 1
  })
  await writeFile(file, packet("only", "@Gokai an archived request"))
  assert.deepEqual(await replayCapture(file), {
    captureRows: 1, distinctNative: 1, selfExcluded: 0, unreadablePeer: 0, interactions: 1,
    eligibleReplayed: 0, checked: 0, plans: 1, historyReads: 1, summaryMaps: 0, localDeliveries: 1
  })
  await writeFile(file, [ordinary, packet("other", "foreign", false, "98765@g.us")].join("\n"))
  await assert.rejects(replayCapture(file), /single-group/)
})
