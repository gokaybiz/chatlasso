import { choices, sameNames } from "../format.js"
import type { LocaleCopy } from "./types.js"

export const tr = {
  weatherPlaceForms: (place: string) => {
    const possibleStem = place.replace(/['’]?[dt][ae]n?$/iu, "")
    const phonology = possibleStem.normalize("NFKC").toLocaleLowerCase("tr")
    const vowel = phonology.match(/[aeıioöuü]/gu)?.at(-1)
    if (!vowel) return []
    const suffix = (/[çfhkpsşt]$/u.test(phonology) ? "t" : "d") + (/[eiöü]/u.test(vowel) ? "e" : "a")
    const suppliedEnding = place.slice(possibleStem.length).replace(/^['’]/u, "").toLocaleLowerCase("tr")
    const alreadyInflected = suppliedEnding === suffix || suppliedEnding === `${suffix}n`
    return [{ stem: alreadyInflected ? possibleStem : place, suffix }]
  },
  weatherFooter: { valid: "Tahmin geçerliliği", retrieved: "alınma", source: "Kaynak", place: "Yer" },
  memoryProvenance: { savedBy: name => `(kaydeden ${name})`, source: name => `; kaynak: ${name}`, unknown: "(kaynağı bilinmiyor)" },
  comparisonHeading: (compared, reference) => `${compared}, ${reference} ile karşılaştırıldığında`,
  interaction: {
    project: "ChatLasso ile geliştirildim. ChatLasso, TypeScript ile yazılmış, Node.js üzerinde çalışan ve Effect kullanan bir sohbet asistanı. Kaynak kodu:",
    help: name => `Bu grupta @${name} diye seslen. Örneğin: “@${name} son haftayı özetler misin?” veya “Hangi tarihte anlaştık?” Geçmişi okumadan sohbet edebilir ya da kısa bir notu kaydetmemi, hatırlatmamı veya unutmamı isteyebilirsin. Notlar bu konuşmada paylaşılır; kendi notunu silmek için tam metnini yaz.`,
    clarify:"Biraz açar mısın?",
    weatherUnavailable:"Hava durumu hizmeti veya planlayıcısı kullanılamıyor.", weatherFailed:"Hava durumu isteğini şu anda güvenilir biçimde yanıtlayamıyorum; daha sonra tekrar dene.", weatherClarify:"Hangi şehir ya da hava tahminini kastediyorsun?", weatherCity:"Hangi şehre bakayım?", weatherCityCountry: country => `${country} içinde hangi şehir?`, weatherChoices: places => `Hangi yer? Bir numarayla yanıtla:\n${places.map((p,i) => `${i+1}. ${p}`).join("\n")}`, weatherLimit:"Bu hava durumu dönemi veya ölçümleri desteklenmiyor.",
    summaryScope: (slot, name, replyIdsGuaranteed) => (slot.missing === "end" ? `${slot.start} tarihinden hangi güne kadar özetleyeyim (UTC, YYYY-MM-DD)?` :
      slot.missing === "start" ? `Bitiş tarihi ${slot.end}. Hangi günden başlayayım (UTC, YYYY-MM-DD)?` :
      "Tabii. Ne kadar geriye gideyim? Mesela “son iki gün” ya da “son 50 mesaj” diyebilirsin.") +
      (replyIdsGuaranteed ? "" : ` Yanıtla özelliğini kullanabilir veya aralığın tamamını belirterek @${name} diye yeniden isteyebilirsin.`),
    failed:"Bu isteği tamamlayamadım.", unavailable:"Bu istek için kayıtlı notlara erişilemiyor.", quotedUnavailable:"Arşivlenmiş özgün mesajı şu anda doğrulayamıyorum; bu yüzden metnini kullanmayacağım.", quotedLinkUnavailable:"Bağlantıdaki gönderinin içeriğine erişemiyorum. Lütfen metni yapıştırın veya görseli açıklayın.", quotedTooLarge:"Arşivlenmiş mesaj güvenli bağlam kullanımı için çok büyük.", editedNote:"Düzenlemeler kayıtlı notları değiştirmez; yeni bir mesaj gönderin.",
    added:"Bu konuşmanın notlarına kaydettim.", duplicate:"Bu notu zaten kaydetmişsin.", full:"Bu konuşmanın notları dolu. Önce kendi notlarından birini silebilirsin.",
    forgetHint: text => `Hiçbir notu silmedim. “${text}” notunu mu kastettin? Silmek için notun metnini aynen yazıp tekrar iste.`,
    removed:"Tam eşleşen notu sildim.", notOwned:"Kaydettiğin notlar arasında bu metni aynen bulamadım. Grupta etiketsiz bir notu veya yalnızca kaydeden kişinin artık üye olmadığını doğruladıktan sonra isimli bir notu da silebilirim. Özel mesajda yalnızca kaydeden kişi silebilir.", noNotes:"Burada eşleşen bir not bulamadım."
  },
  reply: {
    summaryTooLarge: "Bu aralık özetlenemeyecek kadar büyük. Daha az mesaj veya daha kısa bir süre deneyin.",
    summaryFailed: "Mesajları alamadım veya özetleyemedim. Ayarları kontrol edip tekrar deneyin.",
    summaryNoContent: "Mesajları okudum, ama bu sefer bir özet yazamadım.",
    askTooLarge: "Bu aralık tek seferde incelenemeyecek kadar büyük. Daha az mesaj veya daha kısa bir süre deneyin.",
    evidenceTooLarge: "İlgili mesajlar tek bir yanıtta karşılaştırılamayacak kadar uzun. Soruda kişiyi, olayı veya tarihi biraz daha belirtir misiniz?",
    unconfirmed: "Eldeki bilgilerle bu sorunun yanıtını doğrulayamadım.",
    whichRemarks: "Hangi sözlerini kastettiğini anlayamadım. İlgili mesajı alıntılayabilir misin?",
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
  grounded: {
    discussionAbsent: count => `İncelediğim ${count} mesajda bu konuyla ilgili bir konuşmaya rastlamadım.`,
    missing: (q, count) => `İncelediğim ${count} mesajda “${q}” sorusunun yanıtını bulamadım.`,
    unverified: (q, count) => `Baktığım ${count} mesajdan “${q}” sorusuna doğrulanabilir bir yanıt çıkaramadım.`
  },
  summary: { title: "Sohbet özeti", included: "İncelenen mesaj", events: "Olaylar", people: "Katılımcılar", topics: "Konular", agreement: "Uzlaşı", open: "Açık kalanlar", empty: "Bu aralıkta incelenecek mesaj yok." },
  activity: { title: "Katılım", messages: "mesaj", topics: "Konu örnekleri (mesajlardan; kişisel ilgi alanı çıkarımı değil)", other: "Diğer", unknown: "Göndereni belli olmayan", sparse: "tekrarlanan ifade yok", example: "ör.", unknownName: "Adı görünmeyen katılımcı" },
  quota: { notice: (seconds: number) => `Biraz hızlı gittik. ${seconds} saniye sonra yeniden deneyebilirsin.` }
} satisfies LocaleCopy
