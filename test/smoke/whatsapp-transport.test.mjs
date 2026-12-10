import test from "node:test"
import assert from "node:assert/strict"
import { socketHistoryOptions } from "../../dist/adapters/msgplatforms/whatsapp/transport.js"

test("compiled WhatsApp transport disables history sync for passive sockets only", () => {
  assert.deepEqual(socketHistoryOptions("live"), {})
  const passive = socketHistoryOptions("passive")
  assert.equal(passive.syncFullHistory, false)
  assert.equal(passive.shouldSyncHistoryMessage(), false)
})
