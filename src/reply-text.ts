import { uiLanguage, type UiLanguage } from "./language.js"

interface ReplyText {
  summaryTooLarge: string; summaryFailed: string; askTooLarge: string; askFailed: string; unsupported: string; refused: string
  notFound(n: number): string; atLimit(n: number): string; moreTime: string; moreMessages: string
}

const notices: Record<UiLanguage, ReplyText> = {
  en: {
    summaryTooLarge: "That window is too large to summarize safely. Try a smaller message count or time range.",
    summaryFailed: "I couldn't retrieve or summarize these messages. Check the service configuration and try again.",
    askTooLarge: "That question window is too large to check safely. Try /ask with a smaller count or shorter time range.",
    askFailed: "I couldn't check these messages for an answer. Please try again.",
    unsupported: "Question answering is not supported by this summary provider.",
    refused: "I can’t perform actions outside this chat; I can only answer questions about the conversation.",
    notFound: n => `I couldn't find an answer in the ${n} available ${n === 1 ? "message" : "messages"} I checked.`,
    atLimit: n => `The message limit (${n}) has been reached.`, moreTime: "Try a longer time range:", moreMessages: "Try a larger message count:"
  },
  tr: {
    summaryTooLarge: "Bu aralık özetlenemeyecek kadar büyük. Daha az mesaj veya daha kısa bir süre deneyin.",
    summaryFailed: "Mesajları alamadım veya özetleyemedim. Ayarları kontrol edip tekrar deneyin.",
    askTooLarge: "Bu aralık tek seferde incelenemeyecek kadar büyük. /ask ile daha az mesaj veya daha kısa bir süre deneyin.",
    askFailed: "Bu mesajlarda yanıtı kontrol edemedim. Lütfen tekrar deneyin.",
    unsupported: "Bu özet sağlayıcısı soru yanıtlamayı desteklemiyor.",
    refused: "Dosya açamam, komut çalıştıramam veya sohbet dışında işlem yapamam. Yalnızca konuşmada geçenleri yanıtlayabilirim.",
    notFound: n => `İncelediğim ${n} mesajda bu sorunun yanıtını bulamadım.`,
    atLimit: n => `Mesaj sınırına (${n}) ulaşıldı.`, moreTime: "Daha geniş bir zaman aralığıyla tekrar deneyin:", moreMessages: "Daha fazla mesajla tekrar deneyin:"
  },
  sv: {
    summaryTooLarge: "Intervallet är för stort för att sammanfatta. Försök med färre meddelanden eller kortare tid.",
    summaryFailed: "Meddelandena kunde inte hämtas eller sammanfattas. Kontrollera inställningarna och försök igen.",
    askTooLarge: "Intervallet är för stort att granska. Försök med färre meddelanden eller en kortare tidsperiod.",
    askFailed: "Jag kunde inte söka efter svaret i meddelandena. Försök igen.",
    unsupported: "Den här sammanfattningstjänsten stöder inte frågor.",
    refused: "Jag kan inte utföra åtgärder utanför chatten. Jag kan bara svara på frågor om samtalet.",
    notFound: n => `Jag hittade inget svar i de ${n} meddelanden jag kontrollerade.`,
    atLimit: n => `Meddelandegränsen (${n}) har nåtts.`, moreTime: "Försök med en längre tidsperiod:", moreMessages: "Försök med fler meddelanden:"
  },
  es: {
    summaryTooLarge: "El intervalo es demasiado grande para resumirlo. Prueba con menos mensajes o un periodo más corto.",
    summaryFailed: "No se pudieron obtener o resumir los mensajes. Revisa la configuración e inténtalo de nuevo.",
    askTooLarge: "El intervalo es demasiado grande para revisarlo. Prueba con menos mensajes o un periodo más corto.",
    askFailed: "No pude buscar la respuesta en estos mensajes. Inténtalo de nuevo.",
    unsupported: "Este proveedor de resúmenes no admite preguntas.",
    refused: "No puedo realizar acciones fuera del chat. Solo puedo responder a preguntas sobre la conversación.",
    notFound: n => `No encontré una respuesta en los ${n} mensajes que revisé.`,
    atLimit: n => `Se alcanzó el límite de mensajes (${n}).`, moreTime: "Prueba con un periodo más amplio:", moreMessages: "Prueba con más mensajes:"
  }
}
const neutral: ReplyText = {
  summaryTooLarge: "⚠ 💬↓ /summarize", summaryFailed: "⚠ /summarize", askTooLarge: "⚠ 💬↓ /ask", askFailed: "⚠ /ask",
  unsupported: "⛔ /ask", refused: "⛔ 🖥 · 💬 ✓", notFound: n => `🔎 ${n} 💬 → ∅`, atLimit: n => `≤ ${n} 💬`, moreTime: "↗ 🕒", moreMessages: "↗ 💬"
}
export const replyText = (language: string): ReplyText => {
  const code = uiLanguage(language)
  return code ? notices[code] : neutral
}

/** Help must not fetch history just to choose its language. Command units are always as shown. */
export function usageText(max: number, timeMax: number, language: string, questionMax: number): string {
  const count = Math.min(50, max)
  const units = "second(s), minute(s), hour(s), day(s), week(s), month(s), year(s)"
  switch (uiLanguage(language)) {
    case "tr": return [`Kullanım: /summarize <1–${max} mesaj veya süre> · /ask <mesaj sayısı veya süre> <soru>`,
      `/summarize ${count} · /summarize 1month · /summarize 3 months`, `/ask ${count} Hangi tarihte anlaştık? · /ask 2 days Ne oldu?`,
      `UTC süreleri: ${units}. Zaman aralığı: en fazla ${timeMax} mesaj. Soru: en fazla ${questionMax} karakter.`,
      "Yalnızca izin verilen gruplarda çalışır. Botu etiketlemek gerekmez. Özel mesajlar yanıtlanmaz."].join("\n")
    case "sv": return [`Kommandon: /summarize <1–${max} meddelanden eller tidsperiod> · /ask <antal eller tid> <fråga>`,
      `/summarize ${count} · /summarize 1month · /summarize 3 months`, `/ask ${count} Vilken dag valde vi? · /ask 2 days Vad hände?`,
      `UTC: ${units}. Högst ${timeMax} meddelanden per tidsperiod och ${questionMax} tecken per fråga.`,
      "Endast tillåtna grupper, inte direktmeddelanden. Du behöver inte nämna botten."].join("\n")
    case "es": return [`Uso: /summarize <1–${max} mensajes o un periodo> · /ask <cantidad o periodo> <pregunta>`,
      `/summarize ${count} · /summarize 1month · /summarize 3 months`, `/ask ${count} ¿Qué día elegimos? · /ask 2 days ¿Qué pasó?`,
      `UTC: ${units}. Máximo: ${timeMax} mensajes por periodo y ${questionMax} caracteres por pregunta.`,
      "Solo en grupos permitidos; no se admiten mensajes directos. No hace falta mencionar al bot."].join("\n")
    case "en": return [`Usage: /summarize <count 1–${max} | amount unit>`, `/ask <count 1–${max} | amount unit> <question up to ${questionMax} characters>`,
      `/summarize ${count} · /summarize 1month · /summarize 3 months`, `/ask ${count} Did we agree on a date? · /ask 2 days What happened?`,
      `UTC ranges: ${units}, up to ${timeMax} available messages.`, "Send the command in an allowed group. Mentioning the bot is optional. Direct messages are ignored."].join("\n")
    default: return [`/summarize ${count} · /summarize 3 months`, `/ask ${count} …? · /ask 2 days …?`, `1–${max} 💬 · UTC: ${units} · ≤ ${timeMax} 💬`].join("\n")
  }
}
