import { choices, sameNames } from "../format.js"
import type { LocaleCopy } from "./types.js"

export const sv = {
  weatherFooter: { valid: "Prognos giltig", retrieved: "hämtad", source: "Källa", place: "Plats" },
  memoryProvenance: { savedBy: name => `(sparad av ${name})`, source: name => `; källa: ${name}`, unknown: "(okänt ursprung)" },
  comparisonHeading: (compared, reference) => `${compared} jämfört med ${reference}`,
  interaction: {
    project: "Jag är byggd med ChatLasso, en chattassistent skriven i TypeScript som körs på Node.js och använder Effect. Källkod:",
    help: name => `Skriv @${name} i gruppen. Prova ”@${name} sammanfatta senaste veckan”. Du kan också fråga om samtalet, chatta utan historik eller be mig spara, hitta eller glömma en kort anteckning. Anteckningarna delas här. Upprepa den exakta texten för att ta bort din anteckning.`,
    clarify:"Kan du förtydliga vad du menar?",
    weatherUnavailable:"Vädertjänsten eller väderplaneraren är inte tillgänglig.", weatherFailed:"Vädersvaret är tillfälligt otillgängligt; försök igen senare.", weatherClarify:"Vilken stad eller prognos menar du?", weatherCity:"Vilken stad ska jag söka efter?", weatherCityCountry: country => `Vilken stad i ${country}?`, weatherChoices: places => `Vilken plats? Svara med en siffra:\n${places.map((p,i) => `${i+1}. ${p}`).join("\n")}`, weatherLimit:"Den väderperioden eller mätningen stöds inte.",
    summaryScope: (slot, name, replyIdsGuaranteed) => (slot.missing === "end" ? `Från ${slot.start} till och med vilket datum (UTC, YYYY-MM-DD)?` :
      slot.missing === "start" ? `Slutdatum är ${slot.end}. Vilket är startdatumet (UTC, YYYY-MM-DD)?` :
      "Hur många av de senaste meddelandena ska jag sammanfatta, eller vilka datum i UTC? Det går också bra att ange till exempel ”senaste veckan”.") +
      (replyIdsGuaranteed ? "" : ` Använd Svara om det går, eller be @${name} om en ny sammanfattning och ange hela intervallet.`),
    failed:"Jag kunde inte slutföra förfrågan.", unavailable:"Anteckningar är inte tillgängliga för den här förfrågan.", quotedUnavailable:"Jag kan inte verifiera det arkiverade originalet just nu och använder därför inte texten.", quotedLinkUnavailable:"Jag kan inte komma åt inläggets innehåll via länken. Klistra in texten eller beskriv bilden.", quotedTooLarge:"Det arkiverade meddelandet är för stort för att användas säkert som sammanhang.", editedNote:"Redigeringar ändrar inte sparade anteckningar; skicka ett nytt meddelande.",
    added:"Sparat i samtalets anteckningar.", duplicate:"Du har redan sparat den anteckningen här.", full:"Samtalets anteckningar är fulla. Ta först bort en av dina egna.",
    forgetHint: text => `Inget raderades. Menade du ”${text}”? Be mig ta bort anteckningen igen med exakt den texten.`,
    removed:"Den exakta anteckningen är borttagen.", notOwned:"Jag hittade ingen anteckning med exakt den texten bland dina. I en grupp kan jag också ta bort en omärkt anteckning, eller en namngiven anteckning först efter att ha bekräftat att den som sparade den inte längre är medlem. I ett direktmeddelande kan bara spararen ta bort den.", noNotes:"Jag hittade inga matchande anteckningar här."
  },
  reply: {
    summaryTooLarge: "Intervallet är för stort för att sammanfatta. Försök med färre meddelanden eller kortare tid.",
    summaryFailed: "Meddelandena kunde inte hämtas eller sammanfattas. Kontrollera inställningarna och försök igen.",
    summaryNoContent: "Jag läste meddelandena, men kunde inte skriva en sammanfattning den här gången.",
    askTooLarge: "Intervallet är för stort att granska. Försök med färre meddelanden eller en kortare tidsperiod.",
    evidenceTooLarge: "För många relevanta avsnitt för ett enda svar. Precisera personen, händelsen eller datumet.", unconfirmed: "Jag kunde inte bekräfta ett svar utifrån den tillgängliga informationen.",
    whichRemarks: "Jag kunde inte avgöra vilket uttalande du menar. Kan du citera meddelandet?",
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
  grounded: {
    discussionAbsent: count => `Jag gick igenom ${count} ${count === 1 ? "meddelande" : "meddelanden"} och hittade inget om det ämnet.`,
    missing: (q, count) => `Jag hittade inget svar på ”${q}” bland de ${count} meddelanden jag gick igenom.`,
    unverified: (q, count) => `Jag kunde inte bekräfta ett svar på ”${q}” utifrån de ${count} meddelanden jag gick igenom.`
  },
  summary: { title: "Chattsammanfattning", included: "Antal meddelanden", events: "Händelser", people: "Deltagare", topics: "Diskussioner", agreement: "Enighet", open: "Olösta frågor", empty: "Inga meddelanden fanns i intervallet." },
  activity: { title: "Deltagande", messages: "meddelanden", topics: "Ämnesexempel från ett urval av meddelanden", other: "Övriga", unknown: "Okänd avsändare", sparse: "inget återkommande uttryck", example: "t.ex.", unknownName: "Namnlös deltagare" },
  quota: { notice: (seconds: number) => `Du har nått din tillfälliga gräns. Försök igen om ${seconds} s.` }
} satisfies LocaleCopy
