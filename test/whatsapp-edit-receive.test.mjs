// Exercise the same SDK receive contract against source; smoke runs it against fresh dist.
process.env.CHAT_TEST_EDIT_RECEIVE_SOURCE = "1"
await import("./smoke/whatsapp-edit-receive.test.mjs")
