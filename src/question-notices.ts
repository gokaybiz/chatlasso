// A search outcome is known locally. Never publish an unverified model-written explanation of why
// something was absent. Quote the user's information question, not the rejected answer or an old turn.
function subject(question: string) {
  const line = question.replace(/[\p{C}\s]+/gu, " ").trim(), end = line.search(/[?？؟]/u)
  const chars = Array.from(end > 0 ? line.slice(0, end + 1) : line)
  return chars.length <= 160 ? chars.join("") : chars.slice(0, 159).join("") + "…"
}

// Compact UI strings for history languages outside the four full command/help translations.
// The separately displayed number is the actual scope size, not a model estimate or a citation.
const outcomes: Readonly<Record<string, readonly [missing: string, unverified: string, discussionAbsent: string]>> = {
  af:["Ek het geen antwoord in hierdie boodskappe gevind nie.","Ek kon nie die antwoord uit hierdie boodskappe bevestig nie.","Ek het geen bespreking van dié onderwerp in hierdie boodskappe gevind nie."],
  am:["በእነዚህ መልዕክቶች ውስጥ መልስ አላገኘሁም።","ከእነዚህ መልዕክቶች መልሱን ማረጋገጥ አልቻልኩም።","በመረመርኳቸው መልዕክቶች ውስጥ ስለዚህ ጉዳይ ውይይት አላገኘሁም።"],
  ar:["لم أجد جوابًا في هذه الرسائل.","لم أتمكن من تأكيد الإجابة من هذه الرسائل.","لم أجد نقاشًا حول هذا الموضوع في الرسائل التي راجعتها."],
  be:["У гэтых паведамленнях я не знайшоў адказу.","Гэтыя паведамленні не дазваляюць пацвердзіць адказ.","У прагледжаных паведамленнях я не знайшоў абмеркавання гэтай тэмы."],
  bg:["Не открих отговор в тези съобщения.","Не успях да потвърдя отговора от тези съобщения.","Не открих обсъждане на тази тема в прегледаните съобщения."],
  bn:["এই বার্তাগুলোতে উত্তর খুঁজে পাইনি।","এই বার্তাগুলো থেকে উত্তরটি নিশ্চিত করতে পারিনি।","যে বার্তাগুলো দেখেছি, সেগুলোতে এ বিষয়ে কোনো আলোচনা পাইনি।"],
  cs:["V těchto zprávách se mi nepodařilo najít odpověď.","Z těchto zpráv se odpověď nepodařilo ověřit.","V prohlédnutých zprávách jsem nenašel žádnou zmínku o tomto tématu."],
  da:["Jeg fandt ikke et svar i disse beskeder.","Jeg kunne ikke bekræfte svaret ud fra disse beskeder.","Jeg fandt ingen omtale af emnet i de beskeder, jeg gennemgik."],
  de:["In diesen Nachrichten habe ich keine Antwort gefunden.","Anhand dieser Nachrichten konnte ich die Antwort nicht bestätigen.","In den geprüften Nachrichten habe ich keine Erwähnung dieses Themas gefunden."],
  el:["Δεν βρήκα απάντηση σε αυτά τα μηνύματα.","Δεν μπόρεσα να επιβεβαιώσω την απάντηση από αυτά τα μηνύματα.","Δεν βρήκα αναφορά σε αυτό το θέμα στα μηνύματα που εξέτασα."],
  eo:["Mi ne trovis respondon en ĉi tiuj mesaĝoj.","Mi ne povis konfirmi la respondon per ĉi tiuj mesaĝoj.","En la trarigarditaj mesaĝoj mi ne trovis mencion pri tiu temo."],
  et:["Ma ei leidnud nendest sõnumitest vastust.","Ma ei saanud nende sõnumite põhjal vastust kinnitada.","Läbivaadatud sõnumites ei leidnud ma selle teema kohta ühtegi mainimist."],
  fa:["در این پیام‌ها پاسخی پیدا نکردم.","نتوانستم پاسخ را با این پیام‌ها تأیید کنم.","در پیام‌هایی که بررسی کردم، اشاره‌ای به این موضوع ندیدم."],
  fi:["En löytänyt näistä viesteistä vastausta.","En voinut vahvistaa vastausta näiden viestien perusteella.","En löytänyt tästä aiheesta mainintaa tarkistamistani viesteistä."],
  fr:["Je n’ai pas trouvé de réponse dans ces messages.","Ces messages ne m’ont pas permis de confirmer la réponse.","Je n’ai vu aucune mention de ce sujet dans les messages que j’ai consultés."],
  ga:["Níor aimsigh mé freagra sna teachtaireachtaí seo.","Ní raibh mé in ann an freagra a dheimhniú leis na teachtaireachtaí seo.","Ní fhaca mé aon tagairt don ábhar seo sna teachtaireachtaí a léigh mé."],
  gu:["આ સંદેશાઓમાં મને જવાબ મળ્યો નથી.","આ સંદેશાઓ પરથી હું જવાબની પુષ્ટિ કરી શક્યો નથી.","મેં તપાસેલા સંદેશાઓમાં આ વિષયનો કોઈ ઉલ્લેખ મળ્યો નથી."],
  he:["לא מצאתי תשובה בהודעות האלה.","לא הצלחתי לאמת את התשובה מתוך ההודעות האלה.","לא מצאתי אזכור לנושא הזה בהודעות שבדקתי."],
  hi:["मुझे इन संदेशों में जवाब नहीं मिला।","इन संदेशों से जवाब की पुष्टि नहीं हो सकी।","मैंने जिन संदेशों की जाँच की, उनमें इस विषय का कोई ज़िक्र नहीं मिला।"],
  hu:["Ezekben az üzenetekben nem találtam választ.","Ezekből az üzenetekből nem tudtam megerősíteni a választ.","Az átnézett üzenetekben nem találtam említést erről a témáról."],
  hy:["Այս հաղորդագրություններում պատասխան չգտա։","Այս հաղորդագրություններով չկարողացա հաստատել պատասխանը։","Ստուգածս հաղորդագրություններում այս թեմայի մասին հիշատակում չգտա։"],
  id:["Saya tidak menemukan jawaban dalam pesan-pesan ini.","Saya tidak bisa memastikan jawabannya dari pesan-pesan ini.","Saya tidak menemukan pembahasan tentang topik ini dalam pesan yang saya periksa."],
  is:["Ég fann ekki svar í þessum skilaboðum.","Ég gat ekki staðfest svarið út frá þessum skilaboðum.","Ég fann ekkert um þetta efni í skilaboðunum sem ég fór yfir."],
  it:["Non ho trovato una risposta in questi messaggi.","Non ho potuto confermare la risposta sulla base di questi messaggi.","Nei messaggi che ho controllato non ho trovato riferimenti a questo argomento."],
  ja:["これらのメッセージには答えが見つかりませんでした。","これらのメッセージからは答えを確認できませんでした。","確認したメッセージには、この話題への言及は見当たりませんでした。"],
  kk:["Бұл хабарламалардан жауап таппадым.","Бұл хабарламалардан жауапты растай алмадым.","Қарап шыққан хабарламалардан бұл тақырып туралы талқылау таппадым."],
  km:["ខ្ញុំមិនបានរកឃើញចម្លើយនៅក្នុងសារទាំងនេះទេ។","ខ្ញុំមិនអាចបញ្ជាក់ចម្លើយដោយផ្អែកលើសារទាំងនេះបានទេ។","ខ្ញុំមិនឃើញមានការពិភាក្សាអំពីប្រធានបទនេះនៅក្នុងសារដែលខ្ញុំបានពិនិត្យទេ។"],
  kn:["ಈ ಸಂದೇಶಗಳಲ್ಲಿ ಉತ್ತರ ಸಿಗಲಿಲ್ಲ.","ಈ ಸಂದೇಶಗಳಿಂದ ಉತ್ತರವನ್ನು ದೃಢಪಡಿಸಲು ಸಾಧ್ಯವಾಗಲಿಲ್ಲ.","ನಾನು ಪರಿಶೀಲಿಸಿದ ಸಂದೇಶಗಳಲ್ಲಿ ಈ ವಿಷಯದ ಪ್ರಸ್ತಾಪ ಕಂಡುಬರಲಿಲ್ಲ."],
  ko:["이 메시지들에서는 답을 찾지 못했어요.","이 메시지만으로는 답을 확인할 수 없었어요.","확인한 메시지에서는 이 주제에 대한 언급을 찾지 못했어요."],
  la:["In his nuntiis responsum non inveni.","Ex his nuntiis responsum confirmare non potui.","In nuntiis quos perlegi nullam huius rei mentionem inveni."],
  lt:["Šiose žinutėse atsakymo neradau.","Pagal šias žinutes atsakymo patvirtinti nepavyko.","Peržiūrėtose žinutėse neradau užuominų apie šią temą."],
  lv:["Šajos ziņojumos neatradu atbildi.","Pēc šiem ziņojumiem nevarēju apstiprināt atbildi.","Pārskatītajās ziņās neatradu šīs tēmas pieminējumu."],
  mk:["Не најдов одговор во овие пораки.","Не можев да го потврдам одговорот од овие пораки.","Во прегледаните пораки не најдов спомнување на оваа тема."],
  mn:["Эдгээр зурвасаас хариулт олсонгүй.","Эдгээр зурвасаар хариултыг баталгаажуулж чадсангүй.","Шалгасан зурвасуудаас энэ сэдвийн талаар дурдсан зүйл олдсонгүй."],
  my:["ဒီမက်ဆေ့ချ်တွေထဲမှာ အဖြေကို ရှာမတွေ့ပါဘူး။","ဒီမက်ဆေ့ချ်တွေအရ အဖြေကို အတည်မပြုနိုင်ပါဘူး။","စစ်ဆေးခဲ့တဲ့ မက်ဆေ့ချ်တွေထဲမှာ ဒီအကြောင်းကို ပြောထားတာ မတွေ့ပါဘူး။"],
  nl:["Ik heb in deze berichten geen antwoord gevonden.","Ik kon het antwoord op basis van deze berichten niet bevestigen.","In de berichten die ik heb bekeken, kwam ik dit onderwerp niet tegen."],
  no:["Jeg fant ikke noe svar i disse meldingene.","Jeg kunne ikke bekrefte svaret ut fra disse meldingene.","Jeg fant ingen omtale av dette temaet i meldingene jeg gikk gjennom."],
  pl:["W tych wiadomościach nie udało się znaleźć odpowiedzi.","Na podstawie tych wiadomości nie udało się potwierdzić odpowiedzi.","W przejrzanych wiadomościach nie znalazłem wzmianki na ten temat."],
  pt:["Não encontrei uma resposta nestas mensagens.","Não consegui confirmar a resposta com base nestas mensagens.","Não encontrei menção a esse assunto nas mensagens que examinei."],
  ro:["Nu am găsit un răspuns în aceste mesaje.","Nu am putut confirma răspunsul pe baza acestor mesaje.","Nu am găsit nicio mențiune despre acest subiect în mesajele verificate."],
  ru:["В этих сообщениях не нашлось ответа.","По этим сообщениям не удалось подтвердить ответ.","В просмотренных сообщениях я не нашёл упоминаний об этой теме."],
  sk:["V týchto správach sa nepodarilo nájsť odpoveď.","Z týchto správ sa odpoveď nepodarilo overiť.","V skontrolovaných správach som nenašiel zmienku o tejto téme."],
  sr:["У овим порукама нема довољно информација за одговор.","На основу ових порука нисам могао да потврдим одговор.","У прегледаним порукама нисам нашао помен ове теме."],
  ta:["இந்தச் செய்திகளில் பதில் கிடைக்கவில்லை.","இந்தச் செய்திகளிலிருந்து பதிலை உறுதிப்படுத்த முடியவில்லை.","நான் பார்த்த செய்திகளில் இந்தத் தலைப்பைப் பற்றிய குறிப்பு எதுவும் இல்லை."],
  te:["ఈ సందేశాల్లో సమాధానం దొరకలేదు.","ఈ సందేశాల ఆధారంగా సమాధానాన్ని నిర్ధారించలేకపోయాను.","నేను పరిశీలించిన సందేశాల్లో ఈ అంశం గురించి ప్రస్తావన కనిపించలేదు."],
  th:["ไม่พบคำตอบในข้อความเหล่านี้","ยืนยันคำตอบจากข้อความเหล่านี้ไม่ได้","ไม่พบการพูดถึงหัวข้อนี้ในข้อความที่ตรวจดู"],
  tk:["Bu habarlardan jogap tapmadym.","Bu habarlar esasynda jogaby tassyklap bilmedim.","Barlan habarlarymda bu tema barada gürrüň tapmadym."],
  tl:["Wala akong nakitang sagot sa mga mensaheng ito.","Hindi ko makumpirma ang sagot mula sa mga mensaheng ito.","Wala akong nakitang pagbanggit sa paksang ito sa mga mensaheng sinuri ko."],
  tt:["Бу хәбәрләрдә җавап тапмадым.","Бу хәбәрләргә таянып җавапны раслый алмадым.","Карап чыккан хәбәрләрдә бу тема турында сүз тапмадым."],
  uk:["У цих повідомленнях не вдалося знайти відповіді.","За цими повідомленнями не вдалося підтвердити відповідь.","У переглянутих повідомленнях я не знайшов згадок про цю тему."],
  ur:["مجھے ان پیغامات میں جواب نہیں ملا۔","ان پیغامات سے جواب کی تصدیق نہیں ہو سکی۔","میں نے جن پیغامات کا جائزہ لیا، ان میں اس موضوع کا کوئی ذکر نہیں ملا۔"],
  vi:["Mình không tìm thấy câu trả lời trong những tin nhắn này.","Mình không thể xác nhận câu trả lời từ những tin nhắn này.","Mình không thấy chủ đề này được nhắc đến trong những tin nhắn đã xem."],
  yi:["איך האָב נישט געפֿונען קיין ענטפֿער אין די דאָזיקע מעלדונגען.","איך האָב נישט געקענט באַשטעטיקן דעם ענטפֿער לויט די דאָזיקע מעלדונגען.","אין די מעלדונגען וואָס איך האָב דורכגעקוקט האָב איך נישט געפֿונען קיין דערמאָנונג פֿון דער טעמע."],
  zh:["我没有在这些消息中找到答案。","仅凭这些消息，我无法证实答案。","在我查看的消息中，没有看到有人提到这个话题。"]
}

export function groundedNotice(kind: "missing" | "unverified" | "discussionAbsent", question: string, count: number, language: string): string {
  const phrases = Object.hasOwn(outcomes, language) ? outcomes[language] : undefined
  if (kind === "discussionAbsent") {
    switch (language) {
      case "tr": return `İncelediğim ${count} mesajda bu konuyla ilgili bir konuşmaya rastlamadım.`
      case "en": return `I found no discussion of this topic in the ${count} ${count === 1 ? "message" : "messages"} I checked.`
      case "sv": return `Jag gick igenom ${count} ${count === 1 ? "meddelande" : "meddelanden"} och hittade inget om det ämnet.`
      case "es": return `Revisé ${count} ${count === 1 ? "mensaje" : "mensajes"} y no encontré ninguna mención de este tema.`
      default: return `${phrases?.[2] ?? "🔎 → ∅"} · ${count} 💬`
    }
  }
  const missing = kind === "missing", q = subject(question)
  switch (language) {
    case "tr": return missing ? `İncelediğim ${count} mesajda “${q}” sorusunun yanıtını bulamadım.` : `Baktığım ${count} mesajdan “${q}” sorusuna doğrulanabilir bir yanıt çıkaramadım.`
    case "en": { const unit = count === 1 ? "message" : "messages"
      return missing ? `I couldn't find an answer to “${q}” in the ${count} ${unit} I checked.` : `I couldn't verify an answer to “${q}” from the ${count} ${unit} I checked.` }
    case "sv": return missing ? `Jag hittade inget svar på ”${q}” bland de ${count} meddelanden jag gick igenom.` : `Jag kunde inte bekräfta ett svar på ”${q}” utifrån de ${count} meddelanden jag gick igenom.`
    case "es": return missing ? `No encontré respuesta a «${q}» en los mensajes que revisé (${count}).` : `No pude confirmar una respuesta a «${q}» con los mensajes que revisé (${count}).`
    default: return `“${q}”\n${phrases?.[missing ? 0 : 1] ?? (missing ? "🔎 → ∅" : "⚠ 🔎")} · ${count} 💬`
  }
}
