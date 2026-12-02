// A search outcome is known locally. Never publish an unverified model-written explanation of why
// something was absent. Quote the user's information question, not the rejected answer or an old turn.
function subject(question: string) {
  const line = question.replace(/[\p{C}\s]+/gu, " ").trim(), end = line.search(/[?？؟]/u)
  const chars = Array.from(end > 0 ? line.slice(0, end + 1) : line)
  return chars.length <= 160 ? chars.join("") : chars.slice(0, 159).join("") + "…"
}

// Compact UI strings for history languages outside the four full command/help translations.
// The separately displayed number is the actual scope size, not a model estimate or a citation.
const outcomes: Readonly<Record<string, readonly [string, string]>> = {
  af:["Ek het geen antwoord in hierdie boodskappe gevind nie.","Ek kon nie die antwoord uit hierdie boodskappe bevestig nie."],
  am:["በእነዚህ መልዕክቶች ውስጥ መልስ አላገኘሁም።","ከእነዚህ መልዕክቶች መልሱን ማረጋገጥ አልቻልኩም።"],
  ar:["لم أجد جوابًا في هذه الرسائل.","لم أتمكن من تأكيد الإجابة من هذه الرسائل."],
  be:["У гэтых паведамленнях я не знайшоў адказу.","Гэтыя паведамленні не дазваляюць пацвердзіць адказ."],
  bg:["Не открих отговор в тези съобщения.","Не успях да потвърдя отговора от тези съобщения."],
  bn:["এই বার্তাগুলোতে উত্তর খুঁজে পাইনি।","এই বার্তাগুলো থেকে উত্তরটি নিশ্চিত করতে পারিনি।"],
  cs:["V těchto zprávách se mi nepodařilo najít odpověď.","Z těchto zpráv se odpověď nepodařilo ověřit."],
  da:["Jeg fandt ikke et svar i disse beskeder.","Jeg kunne ikke bekræfte svaret ud fra disse beskeder."],
  de:["In diesen Nachrichten habe ich keine Antwort gefunden.","Anhand dieser Nachrichten konnte ich die Antwort nicht bestätigen."],
  el:["Δεν βρήκα απάντηση σε αυτά τα μηνύματα.","Δεν μπόρεσα να επιβεβαιώσω την απάντηση από αυτά τα μηνύματα."],
  eo:["Mi ne trovis respondon en ĉi tiuj mesaĝoj.","Mi ne povis konfirmi la respondon per ĉi tiuj mesaĝoj."],
  et:["Ma ei leidnud nendest sõnumitest vastust.","Ma ei saanud nende sõnumite põhjal vastust kinnitada."],
  fa:["در این پیام‌ها پاسخی پیدا نکردم.","نتوانستم پاسخ را با این پیام‌ها تأیید کنم."],
  fi:["En löytänyt näistä viesteistä vastausta.","En voinut vahvistaa vastausta näiden viestien perusteella."],
  fr:["Je n’ai pas trouvé de réponse dans ces messages.","Ces messages ne m’ont pas permis de confirmer la réponse."],
  ga:["Níor aimsigh mé freagra sna teachtaireachtaí seo.","Ní raibh mé in ann an freagra a dheimhniú leis na teachtaireachtaí seo."],
  gu:["આ સંદેશાઓમાં મને જવાબ મળ્યો નથી.","આ સંદેશાઓ પરથી હું જવાબની પુષ્ટિ કરી શક્યો નથી."],
  he:["לא מצאתי תשובה בהודעות האלה.","לא הצלחתי לאמת את התשובה מתוך ההודעות האלה."],
  hi:["मुझे इन संदेशों में जवाब नहीं मिला।","इन संदेशों से जवाब की पुष्टि नहीं हो सकी।"],
  hu:["Ezekben az üzenetekben nem találtam választ.","Ezekből az üzenetekből nem tudtam megerősíteni a választ."],
  hy:["Այս հաղորդագրություններում պատասխան չգտա։","Այս հաղորդագրություններով չկարողացա հաստատել պատասխանը։"],
  id:["Saya tidak menemukan jawaban dalam pesan-pesan ini.","Saya tidak bisa memastikan jawabannya dari pesan-pesan ini."],
  is:["Ég fann ekki svar í þessum skilaboðum.","Ég gat ekki staðfest svarið út frá þessum skilaboðum."],
  it:["Non ho trovato una risposta in questi messaggi.","Non ho potuto confermare la risposta sulla base di questi messaggi."],
  ja:["これらのメッセージには答えが見つかりませんでした。","これらのメッセージからは答えを確認できませんでした。"],
  kk:["Бұл хабарламалардан жауап таппадым.","Бұл хабарламалардан жауапты растай алмадым."],
  km:["ខ្ញុំមិនបានរកឃើញចម្លើយនៅក្នុងសារទាំងនេះទេ។","ខ្ញុំមិនអាចបញ្ជាក់ចម្លើយដោយផ្អែកលើសារទាំងនេះបានទេ។"],
  kn:["ಈ ಸಂದೇಶಗಳಲ್ಲಿ ಉತ್ತರ ಸಿಗಲಿಲ್ಲ.","ಈ ಸಂದೇಶಗಳಿಂದ ಉತ್ತರವನ್ನು ದೃಢಪಡಿಸಲು ಸಾಧ್ಯವಾಗಲಿಲ್ಲ."],
  ko:["이 메시지들에서는 답을 찾지 못했어요.","이 메시지만으로는 답을 확인할 수 없었어요."],
  la:["In his nuntiis responsum non inveni.","Ex his nuntiis responsum confirmare non potui."],
  lt:["Šiose žinutėse atsakymo neradau.","Pagal šias žinutes atsakymo patvirtinti nepavyko."],
  lv:["Šajos ziņojumos neatradu atbildi.","Pēc šiem ziņojumiem nevarēju apstiprināt atbildi."],
  mk:["Не најдов одговор во овие пораки.","Не можев да го потврдам одговорот од овие пораки."],
  mn:["Эдгээр зурвасаас хариулт олсонгүй.","Эдгээр зурвасаар хариултыг баталгаажуулж чадсангүй."],
  my:["ဒီမက်ဆေ့ချ်တွေထဲမှာ အဖြေကို ရှာမတွေ့ပါဘူး။","ဒီမက်ဆေ့ချ်တွေအရ အဖြေကို အတည်မပြုနိုင်ပါဘူး။"],
  nl:["Ik heb in deze berichten geen antwoord gevonden.","Ik kon het antwoord op basis van deze berichten niet bevestigen."],
  no:["Jeg fant ikke noe svar i disse meldingene.","Jeg kunne ikke bekrefte svaret ut fra disse meldingene."],
  pl:["W tych wiadomościach nie udało się znaleźć odpowiedzi.","Na podstawie tych wiadomości nie udało się potwierdzić odpowiedzi."],
  pt:["Não encontrei uma resposta nestas mensagens.","Não consegui confirmar a resposta com base nestas mensagens."],
  ro:["Nu am găsit un răspuns în aceste mesaje.","Nu am putut confirma răspunsul pe baza acestor mesaje."],
  ru:["В этих сообщениях не нашлось ответа.","По этим сообщениям не удалось подтвердить ответ."],
  sk:["V týchto správach sa nepodarilo nájsť odpoveď.","Z týchto správ sa odpoveď nepodarilo overiť."],
  sr:["У овим порукама нема довољно информација за одговор.","На основу ових порука нисам могао да потврдим одговор."],
  ta:["இந்தச் செய்திகளில் பதில் கிடைக்கவில்லை.","இந்தச் செய்திகளிலிருந்து பதிலை உறுதிப்படுத்த முடியவில்லை."],
  te:["ఈ సందేశాల్లో సమాధానం దొరకలేదు.","ఈ సందేశాల ఆధారంగా సమాధానాన్ని నిర్ధారించలేకపోయాను."],
  th:["ไม่พบคำตอบในข้อความเหล่านี้","ยืนยันคำตอบจากข้อความเหล่านี้ไม่ได้"],
  tk:["Bu habarlardan jogap tapmadym.","Bu habarlar esasynda jogaby tassyklap bilmedim."],
  tl:["Wala akong nakitang sagot sa mga mensaheng ito.","Hindi ko makumpirma ang sagot mula sa mga mensaheng ito."],
  tt:["Бу хәбәрләрдә җавап тапмадым.","Бу хәбәрләргә таянып җавапны раслый алмадым."],
  uk:["У цих повідомленнях не вдалося знайти відповіді.","За цими повідомленнями не вдалося підтвердити відповідь."],
  ur:["مجھے ان پیغامات میں جواب نہیں ملا۔","ان پیغامات سے جواب کی تصدیق نہیں ہو سکی۔"],
  vi:["Mình không tìm thấy câu trả lời trong những tin nhắn này.","Mình không thể xác nhận câu trả lời từ những tin nhắn này."],
  yi:["איך האָב נישט געפֿונען קיין ענטפֿער אין די דאָזיקע מעלדונגען.","איך האָב נישט געקענט באַשטעטיקן דעם ענטפֿער לויט די דאָזיקע מעלדונגען."],
  zh:["我没有在这些消息中找到答案。","仅凭这些消息，我无法证实答案。"]
}

export function groundedNotice(kind: "missing" | "unverified", question: string, count: number, language: string): string {
  const missing = kind === "missing", q = subject(question)
  switch (language) {
    case "tr": return missing ? `İncelediğim ${count} mesajda “${q}” sorusunun yanıtını bulamadım.` : `Baktığım ${count} mesajdan “${q}” sorusuna doğrulanabilir bir yanıt çıkaramadım.`
    case "en": { const unit = count === 1 ? "message" : "messages"
      return missing ? `I couldn't find an answer to “${q}” in the ${count} ${unit} I checked.` : `I couldn't verify an answer to “${q}” from the ${count} ${unit} I checked.` }
    case "sv": return missing ? `Jag hittade inget svar på ”${q}” bland de ${count} meddelanden jag gick igenom.` : `Jag kunde inte bekräfta ett svar på ”${q}” utifrån de ${count} meddelanden jag gick igenom.`
    case "es": return missing ? `No encontré respuesta a «${q}» en los mensajes que revisé (${count}).` : `No pude confirmar una respuesta a «${q}» con los mensajes que revisé (${count}).`
    default: { const phrases = Object.hasOwn(outcomes, language) ? outcomes[language] : undefined
      return `“${q}”\n${phrases?.[missing ? 0 : 1] ?? (missing ? "🔎 → ∅" : "⚠ 🔎")} · ${count} 💬` }
  }
}
