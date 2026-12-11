import assert from "node:assert/strict"
import { test } from "node:test"
import { copyFor, localeCopy, mentionText, uiLanguage } from "../src/core/i18n/catalog.js"
import { quotaNotice } from "../src/core/runtime/rate-limit.js"
import { groundedNotice } from "../src/core/i18n/grounded.js"

test("complete UI locales are type-checked and preserve exact summary, activity and quota copy", () => {
  assert.equal(copyFor("tr").summary.title, "Sohbet özeti")
  assert.equal(copyFor("sv").activity.title, "Deltagande")
  assert.equal(copyFor("es").activity.unknownName, "Participante sin nombre")
  assert.equal(quotaNotice("tr", 1), "Biraz hızlı gittik. 1 saniye sonra yeniden deneyebilirsin.")
  assert.equal(quotaNotice("tr", 0), undefined)
})

test("weather footer labels live in every typed locale and use established English fallback", () => {
  const labels = ["valid", "retrieved", "source", "place"] as const
  for (const language of ["en", "tr", "sv", "es"]) {
    const footer = copyFor(language).weatherFooter
    for (const key of labels) assert.ok(footer[key].length > 0)
  }
  assert.equal(copyFor("unknown").weatherFooter, copyFor("en").weatherFooter)
  assert.equal(copyFor("tr").weatherFooter.place, "Yer")
  assert.equal(copyFor("sv").weatherFooter.place, "Plats")
  assert.equal(copyFor("es").weatherFooter.place, "Lugar")
})

test("recognized UI codes and unknown neutral/English fallback policies remain distinct", () => {
  for (const code of ["en", "tr", "sv", "es"]) assert.equal(uiLanguage(code), code)
  assert.equal(uiLanguage("de"), undefined)
  assert.equal(uiLanguage("zz"), undefined)
  assert.equal(localeCopy("zz"), undefined)
  assert.equal(copyFor("zz").summary.title, "💬")
  assert.equal(quotaNotice("zz", 1), "You've reached your message limit. Try again in 1 s.")
  assert.equal(mentionText("zz").clarify, mentionText("en").clarify)
  assert.equal(mentionText("__proto__").clarify, mentionText("en").clarify)
  assert.equal(groundedNotice("missing", "Who?", 2, "de"), "“Who?”\nIn diesen Nachrichten habe ich keine Antwort gefunden. · 2 💬")
  assert.equal(groundedNotice("missing", "Who?", 2, "zz"), "“Who?”\n🔎 → ∅ · 2 💬")
  assert.equal(mentionText("tr").summaryScope({ missing: "scope" }, "Gokai", true), "Tabii. Ne kadar geriye gideyim? Mesela “son iki gün” ya da “son 50 mesaj” diyebilirsin.")
})
