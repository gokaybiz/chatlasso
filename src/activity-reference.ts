import { uiLanguage } from "./language.js"
import { normalizedWords } from "./participants.js"

export interface ActivityIntent { readonly topics: boolean; readonly top: number }
export interface ActivityRow {
  readonly rank: number; readonly count: number; readonly label: string; readonly named: boolean
  /** Driver-local attribution, not a display label. */
  readonly speakerKey?: string
}
export interface ActivitySnapshot {
  readonly intent: ActivityIntent; readonly total: number; readonly language: string; readonly rows: readonly ActivityRow[]
  readonly focus?: number; readonly choices?: readonly number[]
}
const notices = {
  tr: { self: "Bu listedeki yerin:", unnamed: "Bu katılımcının adı listedeki mesajlarda görünmüyor.", unmatched: "Bu listede hangi satırın sana ait olduğunu doğrulayamıyorum.", which: "Hangi sırayı kastediyorsun?", empty: "Listede ayrı bir katılımcı satırı yok." },
  en: { self: "Your place in this list:", unnamed: "No name was available for this row.", unmatched: "I can’t match you to a displayed row.", which: "Which rank do you mean?", empty: "No individual rows were displayed." },
  sv: { self: "Din plats i listan:", unnamed: "Namnet saknas för den här raden.", unmatched: "Jag kan inte koppla dig till en visad rad.", which: "Vilken placering menar du?", empty: "Listan visar inga enskilda rader." },
  es: { self: "Tu puesto en la lista:", unnamed: "No hay un nombre para esta fila.", unmatched: "No puedo identificar tu fila en esta lista.", which: "¿A qué puesto te refieres?", empty: "No hay filas individuales en esta lista." }
}
const neutral = { self: "👤", unnamed: "👤?", unmatched: "👤?", which: "#?", empty: "∅" }
export const share = (n: number, total: number, language: string) => new Intl.NumberFormat(uiLanguage(language) ?? "en", { style: "percent", maximumFractionDigits: 1 }).format(n / total)

// A fast path for unambiguous references to this computed report, not a general intent classifier.
// A compound question about what someone said must still reach grounded Q&A.
const aboutSelf = [
  /^(?:ben )?(?:bu )?(?:listeye|listede|siralamaya) (?:\w+ ){1,3}(?:girmisim|girdim|olmusum|siradayim)$/u,
  /^(?:ben |benim )?(?:kacinciyim|kacinciymisim|kacinci siradayim|(?:yuzdem|oranim|siram|yerim|payim|mesaj sayim)(?: ne| nedir| kac)?|kac mesaj (?:yazmisim|atmisim|attim|yazdim|gondermisim))$/u,
  /^(?:ben|benimki|me|what about me|where do i rank|where am i on (?:the|this) list|what(?: s| is| was) my (?:rank|place|share|percentage|position|message count))$/u,
  /^(?:i (?:am|m|came|was|ranked)|am i) (?:in )?(?:\d+(?:st|nd|rd|th)?|first|second|third|fourth|fifth)(?: place| on the list)?$/u,
  /^(?:how many (?:messages|posts) did i (?:send|write)|vilken plats (?:har|fick) jag|en que puesto estoy)$/u
]
const aboutUnnamed = [
  /^(?:bu |o )?(?:participant|katilimci|isimsiz katilimci|adi gorunmeyen(?: katilimci)?) (?:kim|kimdi|kimdir)(?: acaba)?$/u,
  /^(?:kim (?:bu |o )?(?:participant|katilimci)|who(?: is| s| was) (?:the |that |this )?(?:participant|unnamed participant|unknown (?:participant|sender)))$/u,
  /^(?:vem ar (?:den )?(?:okanda deltagaren|deltagaren)|quien es (?:el |ese )?participante)$/u
]
const aboutFocus = /^(?:yuzde(?:si)?(?: kac)?|orani(?: ne| kac)?|kac mesaj(?:di| yazmis| yazdi)?|adi ne|kimdi|what percentage|what(?: was| is| s) (?:their|the) (?:share|percentage|count)|how many(?: messages)?|vem|hur manga|cuantos mensajes)$/u
const ordinals = ["first birinci", "second ikinci", "third ucuncu", "fourth dorduncu", "fifth besinci", "sixth altinci", "seventh yedinci", "eighth sekizinci", "ninth dokuzuncu", "tenth onuncu"]
function requestedRank(q: string, explicitNumber: boolean, choosing: boolean) {
  let rank: number | undefined
  const pattern = q.split(" ").map(word => {
    const n = /^\d{1,2}(?:st|nd|rd|th|nci|inci|uncu)?$/u.test(word) ? Number.parseInt(word, 10) : ordinals.findIndex(s => s.split(" ").includes(word)) + 1
    if (!n) return word
    rank = n
    return "#"
  }).join(" ")
  if ((choosing || explicitNumber) && pattern === "#") return rank
  if (/^(?:(?:who(?: is| s| was)|what about) (?:number |rank |no |the )?#(?: (?:person|one|participant|place))?|#(?: nci| inci| uncu)? (?:siradaki|sirada|kisi)(?: kim\w*)?|(?:sira|rank|number) #(?: kim)?|kim # sirada)$/u.test(pattern)) return rank
}

export function resolveActivityReply(snapshot: ActivitySnapshot, text: string, requester: { readonly speakerKey?: string | null }) {
  const q = normalizedWords(text).join(" ").replace(/^(?:(?:peki|yani|so|okay|ok|and|well) )+/u, "").replace(/ (?:lutfen|please)$/u, "")
  if (!q || q.length > 200) return
  const code = uiLanguage(snapshot.language), ui = code ? notices[code] : neutral
  const { rows, total, language, focus, choices } = snapshot
  const result = (text: string, focus?: number, choices?: readonly number[]) => ({
    text, snapshot: { ...snapshot, focus, choices }, kind: choices ? "clarification" as const : "answer" as const
  })
  const show = (row: ActivityRow, prefix = row.named ? "" : ui.unnamed) => result(
    [prefix, `${row.rank}. ${row.label}: ${row.count}/${total} (${share(row.count, total, language)})`].filter(Boolean).join("\n"), row.rank)
  const choose = (options: readonly ActivityRow[]) => options.length ? result(`${ui.which} ${options.map(r => `#${r.rank}`).join(", ")}`, undefined, options.map(r => r.rank)) : result(ui.empty)
  if (aboutSelf.some(p => p.test(q))) {
    const self = requester.speakerKey ? rows.find(r => r.speakerKey === requester.speakerKey) : undefined
    return self ? show(self, ui.self) : result(ui.unmatched)
  }
  const focused = rows.find(r => r.rank === focus)
  if (aboutUnnamed.some(p => p.test(q))) {
    const unnamed = rows.filter(r => !r.named)
    if (focused && !focused.named) return show(focused)
    return unnamed.length === 1 ? show(unnamed[0]!) : choose(unnamed.length ? unnamed : rows)
  }
  const rank = requestedRank(q, /^\s*#\d/u.test(text), !!choices)
  if (rank) {
    const row = rows.find(r => r.rank === rank)
    return row ? show(row) : choose(choices ? rows.filter(r => choices.includes(r.rank)) : rows)
  }
  if (focused && aboutFocus.test(q)) return show(focused)
}
