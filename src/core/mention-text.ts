import { uiLanguage, type UiLanguage } from "./language.js"

interface Notices {
  help: (name: string) => string
  clarify: string; failed: string; unavailable: string; added: string; duplicate: string; full: string; removed: string; notOwned: string; noNotes: string
}
const notices: Record<UiLanguage, Notices> = {
  en: {
    help: name => `Address @${name} in this group. Try “@${name} catch me up on the last week” or ask what the group decided. You can chat without reading history, or ask me to remember, recall or forget a short note. Saved notes are shared in this conversation; to remove your note, repeat its exact text.`,
    clarify:"What would you like me to do? If you mean a particular set of messages or a saved note, please say which.",
    failed:"I couldn't complete that request.", unavailable:"Saved notes are not available for this request.",
    added:"Saved to this conversation’s notes.", duplicate:"You already saved that note here.", full:"This conversation’s notes are full. You can forget one of your notes first.",
    removed:"Removed your note.", notOwned:"I couldn't find that exact note among the ones you saved here.", noNotes:"I found no matching saved notes here."
  },
  tr: {
    help: name => `Bu grupta @${name} diye seslen. Örneğin: “@${name} son haftayı özetler misin?” veya “Hangi tarihte anlaştık?” Geçmişi okumadan sohbet edebilir ya da kısa bir notu kaydetmemi, hatırlatmamı veya unutmamı isteyebilirsin. Notlar bu konuşmada paylaşılır; kendi notunu silmek için tam metnini yaz.`,
    clarify:"Ne yapmamı istersin? Belirli bir mesaj aralığını veya kayıtlı bir notu kastediyorsan hangisi olduğunu söyler misin?",
    failed:"Bu isteği tamamlayamadım.", unavailable:"Bu istek için kayıtlı notlara erişilemiyor.",
    added:"Bu konuşmanın notlarına kaydettim.", duplicate:"Bu notu zaten kaydetmişsin.", full:"Bu konuşmanın notları dolu. Önce kendi notlarından birini silebilirsin.",
    removed:"Notunu sildim.", notOwned:"Kaydettiğin notlar arasında bu metni bulamadım.", noNotes:"Burada eşleşen bir not bulamadım."
  },
  sv: {
    help: name => `Skriv @${name} i gruppen. Prova ”@${name} sammanfatta senaste veckan”. Du kan också fråga om samtalet, chatta utan historik eller be mig spara, hitta eller glömma en kort anteckning. Anteckningarna delas här. Upprepa den exakta texten för att ta bort din anteckning.`,
    clarify:"Vad vill du att jag ska göra? Ange gärna vilka meddelanden eller vilken anteckning du menar.",
    failed:"Jag kunde inte slutföra förfrågan.", unavailable:"Anteckningar är inte tillgängliga för den här förfrågan.",
    added:"Sparat i samtalets anteckningar.", duplicate:"Du har redan sparat den anteckningen här.", full:"Samtalets anteckningar är fulla. Ta först bort en av dina egna.",
    removed:"Din anteckning är borttagen.", notOwned:"Jag hittade ingen av dina anteckningar med exakt den texten.", noNotes:"Jag hittade inga matchande anteckningar här."
  },
  es: {
    help: name => `Escribe @${name} en este grupo. Prueba «@${name} resume la última semana». Puedes preguntar por el chat, conversar sin consultar el historial o pedirme que guarde, recuerde u olvide una nota. Las notas se comparten aquí; para borrar una tuya, repite el texto exacto.`,
    clarify:"¿Qué quieres que haga? Si te refieres a ciertos mensajes o a una nota, dime cuáles.",
    failed:"No pude completar la petición.", unavailable:"Las notas no están disponibles para esta petición.",
    added:"Guardé la nota en esta conversación.", duplicate:"Ya guardaste esa nota aquí.", full:"No caben más notas. Puedes borrar una de las tuyas primero.",
    removed:"Borré tu nota.", notOwned:"No encontré ese texto exacto entre tus notas.", noNotes:"No encontré notas guardadas que coincidan."
  }
}
export const mentionText = (language: string) => notices[uiLanguage(language) ?? "en"]
