import { uiLanguage, type UiLanguage } from "./language.js"
import type { SummarySlot } from "./summary-scope.js"

interface Notices {
  help: (name: string) => string
  summaryScope: (slot: SummarySlot, name: string, replyIdsGuaranteed?: boolean) => string
  clarify: string; failed: string; unavailable: string; added: string; duplicate: string; full: string; removed: string; notOwned: string; noNotes: string
}
const notices: Record<UiLanguage, Notices> = {
  en: {
    help: name => `Address @${name} in this group. Try “@${name} catch me up on the last week” or ask what the group decided. You can chat without reading history, or ask me to remember, recall or forget a short note. Saved notes are shared in this conversation; to remove your note, repeat its exact text.`,
    clarify:"What would you like me to do? If you mean a particular set of messages or a saved note, please say which.",
    summaryScope: (slot, name, replyIdsGuaranteed) => (slot.missing === "end" ? `Starting on ${slot.start}, through which UTC date (YYYY-MM-DD)?` :
      slot.missing === "start" ? `Ending on ${slot.end}, what is the first UTC date (YYYY-MM-DD)?` :
      "How many recent messages should I summarize, or which UTC days? A duration like “1 week” also works.") +
      (replyIdsGuaranteed ? "" : ` Use Reply if supported, or send @${name} a new summary request with the full scope.`),
    failed:"I couldn't complete that request.", unavailable:"Saved notes are not available for this request.",
    added:"Saved to this conversation’s notes.", duplicate:"You already saved that note here.", full:"This conversation’s notes are full. You can forget one of your notes first.",
    removed:"Removed your note.", notOwned:"I couldn't find that exact note among the ones you saved here.", noNotes:"I found no matching saved notes here."
  },
  tr: {
    help: name => `Bu grupta @${name} diye seslen. Örneğin: “@${name} son haftayı özetler misin?” veya “Hangi tarihte anlaştık?” Geçmişi okumadan sohbet edebilir ya da kısa bir notu kaydetmemi, hatırlatmamı veya unutmamı isteyebilirsin. Notlar bu konuşmada paylaşılır; kendi notunu silmek için tam metnini yaz.`,
    clarify:"Ne yapmamı istersin? Belirli bir mesaj aralığını veya kayıtlı bir notu kastediyorsan hangisi olduğunu söyler misin?",
    summaryScope: (slot, name, replyIdsGuaranteed) => (slot.missing === "end" ? `${slot.start} tarihinden hangi güne kadar özetleyeyim (UTC, YYYY-MM-DD)?` :
      slot.missing === "start" ? `Bitiş tarihi ${slot.end}. Hangi günden başlayayım (UTC, YYYY-MM-DD)?` :
      "Tabii. Ne kadar geriye gideyim? Mesela “son iki gün” ya da “son 50 mesaj” diyebilirsin.") +
      (replyIdsGuaranteed ? "" : ` Yanıtla özelliğini kullanabilir veya aralığın tamamını belirterek @${name} diye yeniden isteyebilirsin.`),
    failed:"Bu isteği tamamlayamadım.", unavailable:"Bu istek için kayıtlı notlara erişilemiyor.",
    added:"Bu konuşmanın notlarına kaydettim.", duplicate:"Bu notu zaten kaydetmişsin.", full:"Bu konuşmanın notları dolu. Önce kendi notlarından birini silebilirsin.",
    removed:"Notunu sildim.", notOwned:"Kaydettiğin notlar arasında bu metni bulamadım.", noNotes:"Burada eşleşen bir not bulamadım."
  },
  sv: {
    help: name => `Skriv @${name} i gruppen. Prova ”@${name} sammanfatta senaste veckan”. Du kan också fråga om samtalet, chatta utan historik eller be mig spara, hitta eller glömma en kort anteckning. Anteckningarna delas här. Upprepa den exakta texten för att ta bort din anteckning.`,
    clarify:"Vad vill du att jag ska göra? Ange gärna vilka meddelanden eller vilken anteckning du menar.",
    summaryScope: (slot, name, replyIdsGuaranteed) => (slot.missing === "end" ? `Från ${slot.start} till och med vilket datum (UTC, YYYY-MM-DD)?` :
      slot.missing === "start" ? `Slutdatum är ${slot.end}. Vilket är startdatumet (UTC, YYYY-MM-DD)?` :
      "Hur många av de senaste meddelandena ska jag sammanfatta, eller vilka datum i UTC? Det går också bra att ange till exempel ”senaste veckan”.") +
      (replyIdsGuaranteed ? "" : ` Använd Svara om det går, eller be @${name} om en ny sammanfattning och ange hela intervallet.`),
    failed:"Jag kunde inte slutföra förfrågan.", unavailable:"Anteckningar är inte tillgängliga för den här förfrågan.",
    added:"Sparat i samtalets anteckningar.", duplicate:"Du har redan sparat den anteckningen här.", full:"Samtalets anteckningar är fulla. Ta först bort en av dina egna.",
    removed:"Din anteckning är borttagen.", notOwned:"Jag hittade ingen av dina anteckningar med exakt den texten.", noNotes:"Jag hittade inga matchande anteckningar här."
  },
  es: {
    help: name => `Escribe @${name} en este grupo. Prueba «@${name} resume la última semana». Puedes preguntar por el chat, conversar sin consultar el historial o pedirme que guarde, recuerde u olvide una nota. Las notas se comparten aquí; para borrar una tuya, repite el texto exacto.`,
    clarify:"¿Qué quieres que haga? Si te refieres a ciertos mensajes o a una nota, dime cuáles.",
    summaryScope: (slot, name, replyIdsGuaranteed) => (slot.missing === "end" ? `Desde el ${slot.start}, ¿hasta qué fecha en UTC (YYYY-MM-DD)?` :
      slot.missing === "start" ? `Para terminar el ${slot.end}, ¿en qué fecha empiezo (UTC, YYYY-MM-DD)?` :
      "¿Cuántos mensajes recientes o qué fechas en UTC quieres que resuma? También puedes indicar «la última semana», por ejemplo.") +
      (replyIdsGuaranteed ? "" : ` Usa Responder si está disponible, o pide a @${name} un nuevo resumen indicando el intervalo completo.`),
    failed:"No pude completar la petición.", unavailable:"Las notas no están disponibles para esta petición.",
    added:"Guardé la nota en esta conversación.", duplicate:"Ya guardaste esa nota aquí.", full:"No caben más notas. Puedes borrar una de las tuyas primero.",
    removed:"Borré tu nota.", notOwned:"No encontré ese texto exacto entre tus notas.", noNotes:"No encontré notas guardadas que coincidan."
  }
}
export const mentionText = (language: string) => notices[uiLanguage(language) ?? "en"]
