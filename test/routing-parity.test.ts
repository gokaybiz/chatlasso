import assert from "node:assert/strict"
import { test } from "node:test"
import { makeWhatsAppParser } from "../src/adapters/msgplatforms/whatsapp/index.js"
import { parseIrcMessage } from "../src/adapters/msgplatforms/irc.js"
import { routeMessage } from "../src/core/routing.js"

test("WhatsApp and IRC envelopes reach the same routing decision", () => {
  const cases: ReadonlyArray<readonly [string, ("addressed" | "help")?, string?]> = [
    ["@gOkAi where did we agree to meet?", "addressed", "where did we agree to meet?"],
    ["@Gokai", "help"],
    ["Gokai, where did we agree to meet?"],
    ["They wrote “@Gokai plan a meeting”."],
    ["@Gokai /help"],
    ["/ask 3 @Gokai"],
    ["Another message for the group."]
  ]
  for (const historical of [false, true]) {
    const parse = makeWhatsAppParser({ id: "1111@s.whatsapp.net" }, historical)
    for (const [body, kind, utterance] of cases) {
      // The WhatsApp envelope also includes an authenticated account mention. It may be stripped,
      // but it must neither authorize the unaddressed cases nor change the text sent to planning.
      const wa = parse({ key: { remoteJid: "12345@g.us", id: "m", fromMe: false, participant: "2222@s.whatsapp.net" },
        messageTimestamp: 1, message: { extendedTextMessage: { text: "@1111 " + body, contextInfo: { mentionedJid: ["1111@s.whatsapp.net"] } } } })
      const irc = parseIrcMessage({ line: ":Pat!client@fixture PRIVMSG #example :" + body, id: "m", timestamp: 1000, historical, fromSelf: false })
      assert.ok(wa && irc)
      const route = routeMessage(wa, "Gokai")
      assert.deepEqual(route, routeMessage(irc, "Gokai"))
      assert.equal(route?.kind, historical ? undefined : kind)
      if (route?.kind === "addressed") assert.equal(route.utterance, utterance)
    }
  }
})
