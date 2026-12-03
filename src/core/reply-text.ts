import { uiLanguage, type UiLanguage } from "./language.js"

/** Only a grounded answer or a question inviting clarification can itself be quoted to continue /ask. */
export interface BotReply { readonly text: string; readonly followUp: "answer" | "clarification" | null }
export const botReply = (text: string, followUp: BotReply["followUp"] = null): BotReply => ({ text, followUp })

interface ReplyText {
  summaryTooLarge: string; summaryFailed: string; askTooLarge: string; askFailed: string; unsupported: string; refused: string
  generalFailed: string; generalUnsupported: string; generalUnknown: string; generalRefused: string
  evidenceTooLarge: string; unconfirmed: string; whichPerson(labels: readonly string[]): string; limitedHistory(n: number): string
  atLimit(n: number): string; moreTime: string; moreMessages: string; sampleScope(scanned: number, shown: number): string; exampleInsufficient: string
}

// Display only short inline labels from this conversation; don't turn a display name into chat markup.
const choices = (labels: readonly string[]) => labels.slice(0, 3).map(s => s.replace(/[\p{C}\s]+/gu, " ").replace(/[*_`~@]/gu, "").slice(0, 100)).join(" / ") + (labels.length > 3 ? " …" : "")
const sameNames = (labels: readonly string[]) => new Set(labels).size < labels.length

const notices: Record<UiLanguage, ReplyText> = {
  en: {
    summaryTooLarge: "That window is too large to summarize safely. Try a smaller message count or time range.",
    summaryFailed: "I couldn't retrieve or summarize these messages. Check the service configuration and try again.",
    askTooLarge: "That question window is too large to check safely. Try /ask with a smaller count or shorter time range.",
    evidenceTooLarge: "Too many relevant passages to compare in one answer. Ask about a more specific person, event or date.",
    unconfirmed: "I couldn't verify an answer from the available context.",
    whichPerson: labels => sameNames(labels) ? "More than one participant uses that name. Can you quote a message or add a detail?" :
      `Which participant do you mean? Use one of these display names: ${choices(labels)}`,
    limitedHistory: n => `Only the latest ${n} available messages in this period are in scope; older messages were not searched.`,
    askFailed: "I couldn't check these messages for an answer. Please try again.",
    unsupported: "Question answering is not supported by this summary provider.",
    refused: "I can’t perform actions outside this chat; I can only answer questions about the conversation.",
    generalFailed: "I couldn't provide a standalone answer. Please try again.", generalUnsupported: "Standalone questions are not supported by this provider.",
    generalUnknown: "I don't know for sure, and I can't check live sources.", generalRefused: "I can answer questions, but I can't perform outside actions like opening files or running commands.",
    atLimit: n => `The message limit (${n}) has been reached.`, moreTime: "Try a longer time range:", moreMessages: "Try a larger message count:",
    sampleScope: (scanned, shown) => `I scanned ${scanned} accessible messages; this answer uses examples from ${shown} selected messages, not an exhaustive comparison.`, exampleInsufficient: "These selected examples aren't enough to compare reliably. Could you narrow the person, event or time?"
  },
  tr: {
    summaryTooLarge: "Bu aralık özetlenemeyecek kadar büyük. Daha az mesaj veya daha kısa bir süre deneyin.",
    summaryFailed: "Mesajları alamadım veya özetleyemedim. Ayarları kontrol edip tekrar deneyin.",
    askTooLarge: "Bu aralık tek seferde incelenemeyecek kadar büyük. /ask ile daha az mesaj veya daha kısa bir süre deneyin.",
    evidenceTooLarge: "İlgili mesajlar tek bir yanıtta karşılaştırılamayacak kadar uzun. Soruda kişiyi, olayı veya tarihi biraz daha belirtir misiniz?",
    unconfirmed: "Eldeki bilgilerle bu sorunun yanıtını doğrulayamadım.",
    whichPerson: labels => sameNames(labels) ? "Bu adı kullanan birden fazla katılımcı var. Bir mesajından alıntı yapabilir veya bir ayrıntı verebilir misin?" :
      `Hangi katılımcıyı kastediyorsunuz? Aşağıdaki adlardan birini yazın: ${choices(labels)}`,
    limitedHistory: n => `Bu aralıktaki son ${n} mesaj kapsamda; daha eski mesajlar aranmadı.`,
    askFailed: "Bu mesajlarda yanıtı kontrol edemedim. Lütfen tekrar deneyin.",
    unsupported: "Bu özet sağlayıcısı soru yanıtlamayı desteklemiyor.",
    refused: "Dosya açamam, komut çalıştıramam veya sohbet dışında işlem yapamam. Yalnızca konuşmada geçenleri yanıtlayabilirim.",
    generalFailed: "Soruyu yanıtlayamadım. Lütfen tekrar deneyin.", generalUnsupported: "Bu sağlayıcı sohbet geçmişinden bağımsız soruları desteklemiyor.",
    generalUnknown: "Emin değilim. Güncel bilgiyi buradan doğrulayamıyorum.", generalRefused: "Soru yanıtlayabilirim ama dosya açamam, komut çalıştıramam veya internette arama yapamam.",
    atLimit: n => `Mesaj sınırına (${n}) ulaşıldı.`, moreTime: "Daha geniş bir zaman aralığıyla tekrar deneyin:", moreMessages: "Daha fazla mesajla tekrar deneyin:",
    sampleScope: (scanned, shown) => `Erişilebilen ${scanned} mesaj tarandı; bu yanıt seçilen ${shown} mesajdan örnekler içerir, tüm mesajları karşılaştırmaz.`, exampleInsufficient: "Seçilen örnekler güvenilir bir karşılaştırma için yeterli değil. Kişiyi, olayı veya zamanı biraz daha belirtir misiniz?"
  },
  sv: {
    summaryTooLarge: "Intervallet är för stort för att sammanfatta. Försök med färre meddelanden eller kortare tid.",
    summaryFailed: "Meddelandena kunde inte hämtas eller sammanfattas. Kontrollera inställningarna och försök igen.",
    askTooLarge: "Intervallet är för stort att granska. Försök med färre meddelanden eller en kortare tidsperiod.",
    evidenceTooLarge: "För många relevanta avsnitt för ett enda svar. Precisera personen, händelsen eller datumet.", unconfirmed: "Jag kunde inte bekräfta ett svar utifrån den tillgängliga informationen.",
    whichPerson: labels => sameNames(labels) ? "Flera deltagare använder det namnet. Kan du citera ett meddelande eller ge en detalj?" :
      `Vilken deltagare menar du? Ange ett av dessa visningsnamn: ${choices(labels)}`,
    limitedHistory: n => `Bara de senaste ${n} tillgängliga meddelandena inom perioden ingår; äldre meddelanden söktes inte igenom.`,
    askFailed: "Jag kunde inte söka efter svaret i meddelandena. Försök igen.",
    unsupported: "Den här sammanfattningstjänsten stöder inte frågor.",
    refused: "Jag kan inte utföra åtgärder utanför chatten. Jag kan bara svara på frågor om samtalet.",
    generalFailed: "Jag kunde inte ge ett fristående svar. Försök igen.", generalUnsupported: "Den här leverantören stöder inte fristående frågor.",
    generalUnknown: "Jag är inte säker och kan inte kontrollera det mot en aktuell källa.", generalRefused: "Jag kan svara på frågor men inte öppna filer, köra kommandon eller söka på nätet.",
    atLimit: n => `Meddelandegränsen (${n}) har nåtts.`, moreTime: "Försök med en längre tidsperiod:", moreMessages: "Försök med fler meddelanden:",
    sampleScope: (scanned, shown) => `${scanned} tillgängliga meddelanden genomsöktes; svaret använder exempel från ${shown} utvalda meddelanden och är ingen fullständig jämförelse.`, exampleInsufficient: "De utvalda exemplen räcker inte för en tillförlitlig jämförelse. Kan du precisera personen, händelsen eller tiden?"
  },
  es: {
    summaryTooLarge: "El intervalo es demasiado grande para resumirlo. Prueba con menos mensajes o un periodo más corto.",
    summaryFailed: "No se pudieron obtener o resumir los mensajes. Revisa la configuración e inténtalo de nuevo.",
    askTooLarge: "El intervalo es demasiado grande para revisarlo. Prueba con menos mensajes o un periodo más corto.",
    evidenceTooLarge: "Hay demasiados pasajes relevantes para compararlos en una respuesta. Especifica la persona, el hecho o la fecha.", unconfirmed: "No pude confirmar una respuesta con la información disponible.",
    whichPerson: labels => sameNames(labels) ? "Varias personas usan ese nombre. ¿Puedes citar un mensaje o dar algún detalle?" :
      `¿A qué participante te refieres? Indica uno de estos nombres: ${choices(labels)}`,
    limitedHistory: n => `Solo se incluyen los últimos ${n} mensajes disponibles del periodo; no se buscaron los anteriores.`,
    askFailed: "No pude buscar la respuesta en estos mensajes. Inténtalo de nuevo.",
    unsupported: "Este proveedor de resúmenes no admite preguntas.",
    refused: "No puedo realizar acciones fuera del chat. Solo puedo responder a preguntas sobre la conversación.",
    generalFailed: "No pude ofrecer una respuesta independiente. Inténtalo de nuevo.", generalUnsupported: "Este proveedor no admite preguntas independientes.",
    generalUnknown: "No lo sé con certeza y no puedo comprobarlo en una fuente actual.", generalRefused: "Puedo responder preguntas, pero no abrir archivos, ejecutar comandos ni buscar en Internet.",
    atLimit: n => `Se alcanzó el límite de mensajes (${n}).`, moreTime: "Prueba con un periodo más amplio:", moreMessages: "Prueba con más mensajes:",
    sampleScope: (scanned, shown) => `Se revisaron ${scanned} mensajes accesibles; esta respuesta usa ejemplos de ${shown} mensajes seleccionados, no una comparación exhaustiva.`, exampleInsufficient: "Estos ejemplos seleccionados no bastan para comparar con fiabilidad. ¿Puedes precisar la persona, el hecho o el periodo?"
  }
}
const neutral: ReplyText = {
  evidenceTooLarge: "🔎 💬↓ /ask", unconfirmed: "⚠ 🔎 /ask", whichPerson: labels => sameNames(labels) ? "👤? 💬?" : `👤? ${choices(labels)}`, limitedHistory: n => `⚠ 🕒 ≤ ${n} 💬.`,
  summaryTooLarge: "⚠ 💬↓ /summarize", summaryFailed: "⚠ /summarize", askTooLarge: "⚠ 💬↓ /ask", askFailed: "⚠ /ask",
  unsupported: "⛔ /ask", refused: "⛔ 🖥 · 💬 ✓", generalFailed: "⚠ /ask -1", generalUnsupported: "⛔ /ask -1", generalUnknown: "❔ 🌐", generalRefused: "⛔ 🖥", atLimit: n => `≤ ${n} 💬`, moreTime: "↗ 🕒", moreMessages: "↗ 💬",
  sampleScope: (scanned, shown) => `🔎 ${scanned} 💬 · 🧾 ${shown} 💬`, exampleInsufficient: "⚠ 🧾? /ask"
}
export const replyText = (language: string): ReplyText => {
  const code = uiLanguage(language)
  return code ? notices[code] : neutral
}

/** Help must not fetch history just to choose its language. Command units are always as shown. */
export function usageText(max: number, timeMax: number, language: string, questionMax: number): string {
  const count = Math.min(50, max)
  const units = "second(s), minute(s), hour(s) (h), day(s), week(s), month(s), year(s)"
  switch (uiLanguage(language)) {
    case "tr": return [`Kullanım: /summarize <1–${max} mesaj veya süre> · /ask <mesaj sayısı veya süre> <soru> · /ask -1 <genel soru> (sohbet geçmişi kullanılmaz)`,
      `/summarize ${count} · /summarize 1month · /summarize 3 months`, `/ask ${count} Hangi tarihte anlaştık? · /ask 72h Ne oldu?`,
      `UTC süreleri: ${units}. Zaman aralığı: en fazla ${timeMax} mesaj. Soru: en fazla ${questionMax} karakter.`,
      "Yalnızca izin verilen gruplarda çalışır. Botu etiketlemek gerekmez. WhatsApp’ta geçmişe dayalı /ask yanıtını alıntılayarak devam edebilirsiniz. Özel mesajlar yanıtlanmaz."].join("\n")
    case "sv": return [`Kommandon: /summarize <1–${max} meddelanden eller tidsperiod> · /ask <antal eller tid> <fråga> · /ask -1 <allmän fråga> (ingen chatthistorik)`,
      `/summarize ${count} · /summarize 1month · /summarize 3 months`, `/ask ${count} Vilken dag valde vi? · /ask 2 days Vad hände?`,
      `UTC: ${units}. Högst ${timeMax} meddelanden per tidsperiod och ${questionMax} tecken per fråga.`,
      "Endast tillåtna grupper, inte direktmeddelanden. Du behöver inte nämna botten. Citera ett /ask-svar i WhatsApp för att fortsätta."].join("\n")
    case "es": return [`Uso: /summarize <1–${max} mensajes o un periodo> · /ask <cantidad o periodo> <pregunta> · /ask -1 <pregunta general> (sin historial)`,
      `/summarize ${count} · /summarize 1month · /summarize 3 months`, `/ask ${count} ¿Qué día elegimos? · /ask 2 days ¿Qué pasó?`,
      `UTC: ${units}. Máximo: ${timeMax} mensajes por periodo y ${questionMax} caracteres por pregunta.`,
      "Solo en grupos permitidos; no se admiten mensajes directos. No hace falta mencionar al bot. En WhatsApp, responde citando la respuesta de /ask para continuar."].join("\n")
    case "en": return [`Usage: /summarize <count 1–${max} | amount unit>`, `/ask <count 1–${max} | amount unit> <question up to ${questionMax} characters> · /ask -1 <general question> (no chat history)`,
      `/summarize ${count} · /summarize 1month · /summarize 3 months`, `/ask ${count} Did we agree on a date? · /ask 72h What happened?`,
      `UTC ranges: ${units}, up to ${timeMax} available messages.`, "Send the command in an allowed group. Mentioning the bot is optional. In WhatsApp, quote a history-based /ask reply to follow up. Direct messages are ignored."].join("\n")
    default: return [`/summarize ${count} · /summarize 3 months`, `/ask ${count} …? · /ask 2 days …? · /ask -1 …? 🚫💬`, `1–${max} 💬 · UTC: ${units} · ≤ ${timeMax} 💬`].join("\n")
  }
}
