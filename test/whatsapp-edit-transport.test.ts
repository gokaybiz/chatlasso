import assert from "node:assert/strict"
import test from "node:test"
import { proto, type WASocket } from "@whiskeysockets/baileys"
import { checkedEditSender } from "../src/adapters/msgplatforms/whatsapp/transport.js"

test("checked WhatsApp edit relay adds the native edit attribute and accepts only its reserved protocol ID", async () => {
  const protocol = proto.Message.create({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
    key: { remoteJid: "room@g.us", id: "owned-reply", fromMe: true }, editedMessage: { conversation: "replacement" }, timestampMs: 42 } })
  let attrs: unknown
  const send = checkedEditSender((async (_chat, _message, options) => {
    attrs = options.additionalAttributes
    return options.messageId
  }) as WASocket["relayMessage"])
  await send("room@g.us", protocol, { messageId: "protocol-nonce" })
  assert.deepEqual(attrs, { edit: "1" })
  await assert.rejects(checkedEditSender((async (_chat, _message, options) => `${options.messageId}-wrong`) as WASocket["relayMessage"])(
    "room@g.us", protocol, { messageId: "protocol-nonce" }), /confirm/)
})

test("checked WhatsApp edit relay rejects arbitrary, foreign and protocol-ID targets before SDK IO", async () => {
  let calls = 0
  const send = checkedEditSender((async () => { calls++; return "nonce" }) as WASocket["relayMessage"])
  const invalid = [
    proto.Message.create({ conversation: "not an edit" }),
    proto.Message.create({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      key: { remoteJid: "other@g.us", id: "owned-reply", fromMe: true }, editedMessage: { conversation: "x" } } }),
    proto.Message.create({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      key: { remoteJid: "room@g.us", id: "owned-reply", fromMe: false }, editedMessage: { conversation: "x" } } })
  ]
  for (const message of invalid) await assert.rejects(send("room@g.us", message, { messageId: "nonce" }))
  assert.equal(calls, 0)
})
