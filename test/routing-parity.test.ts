import assert from "node:assert/strict"
import { test } from "node:test"
import { makeWhatsAppParser } from "../src/adapters/msgplatforms/whatsapp/index.js"
import { platformParser } from "../src/core/message.js"
import { routeMessage } from "../src/core/routing.js"

test("routing depends on normalized data, not the native event format", () => {
  const parseFixture = platformParser(({ body, replayed }: { body: string; replayed: boolean }) => ({
    chatId: "test-room", id: "m", timestamp: 1000, speaker: "Reader", text: body,
    historical: replayed, fromSelf: false, isDirect: false
  }))
  const cases: ReadonlyArray<readonly [string, ("addressed" | "help")?, string?]> = [
    ["@gOkAi where did we agree to meet?", "addressed", "where did we agree to meet?"],
    ["@Gokai", "help"],
    ["Gokai, where did we agree to meet?", "addressed", "where did we agree to meet?"],
    ["Gokai selam", "addressed", "selam"],
    ["They wrote “@Gokai plan a meeting”."],
    ["@Gokai /help"],
    ["/ask 3 @Gokai"],
    ["Another message for the group."]
  ]
  for (const historical of [false, true]) {
    const parse = makeWhatsAppParser({ id: "1111@s.whatsapp.net", lid: "9999@lid" }, historical)
    for (const [body, kind, utterance] of cases) {
      // The WhatsApp envelope also includes an authenticated account mention. It may be stripped,
      // but it must neither authorize the unaddressed cases nor change the text sent to planning.
      const barePrefix = /^Gokai(?:$|[\s,;:!?…]|\.+(?=\s|$)|[-–—](?=\s|$))/iu.test(body)
      const wa = parse({ key: { remoteJid: "12345@g.us", id: "m", fromMe: false, participant: "2222@lid", participantAlt: "2222@s.whatsapp.net" },
        messageTimestamp: 1, message: { extendedTextMessage: { text: barePrefix ? body : "@1111 " + body,
          contextInfo: barePrefix ? {} : { mentionedJid: ["1111@s.whatsapp.net"] } } } })
      const synthetic = parseFixture({ body, replayed: historical })
      assert.ok(wa && synthetic)
      const route = routeMessage(wa, "Gokai")
      assert.deepEqual(route, routeMessage(synthetic, "Gokai"))
      assert.equal(route?.kind, historical ? undefined : kind)
      if (route?.kind === "addressed") assert.equal(route.utterance, utterance)
    }
  }
  const prefixedNative = makeWhatsAppParser({ id: "1111@s.whatsapp.net", lid: "9999@lid" }, false)({
    key: { remoteJid: "12345@g.us", id: "guard", fromMe: false, participant: "2222@lid", participantAlt: "2222@s.whatsapp.net" },
    messageTimestamp: 1, message: { extendedTextMessage: { text: "@1111 Gokai selam", contextInfo: { mentionedJid: ["1111@s.whatsapp.net"] } } }
  })
  assert.ok(prefixedNative)
  assert.deepEqual(routeMessage(prefixedNative, "Gokai"), { kind: "addressed", utterance: "selam", target: undefined },
    "the literal standalone public name in the original text may address the bot")
})
