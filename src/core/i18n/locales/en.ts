import { choices, sameNames } from "../format.js"
import type { LocaleCopy } from "./types.js"

export const en = {
  memoryProvenance: { savedBy: name => `(saved by ${name})`, source: name => `; source: ${name}`, unknown: "(provenance unknown)" },
  comparisonHeading: (compared, reference) => `${compared} compared with ${reference}`,
  weatherFooter: { valid: "Forecast valid", retrieved: "retrieved", source: "Source", place: "Place" },
  interaction: {
    project: "I’m built with ChatLasso, a TypeScript chat assistant that runs on Node.js and uses Effect. Source code:",
    help: name => `Address @${name} in this group. Try “@${name} catch me up on the last week” or ask what the group decided. You can chat without reading history, or ask me to remember, recall or forget a short note. Saved notes are shared in this conversation; to remove your note, repeat its exact text.`,
    clarify:"What would you like me to do?",
    weatherUnavailable:"Weather service or weather planning is unavailable.", weatherFailed:"The weather answer is temporarily unavailable; please try again later.", weatherClarify:"Which city or weather forecast do you mean?", weatherCity:"Which city should I check?", weatherCityCountry: country => `Which city in ${country}?`, weatherChoices: places => `Which place? Reply with a number:\n${places.map((p,i) => `${i+1}. ${p}`).join("\n")}`, weatherLimit:"I can't provide that weather period or set of measurements.",
    summaryScope: (slot, name, replyIdsGuaranteed) => (slot.missing === "end" ? `Starting on ${slot.start}, through which UTC date (YYYY-MM-DD)?` :
      slot.missing === "start" ? `Ending on ${slot.end}, what is the first UTC date (YYYY-MM-DD)?` :
      "How many recent messages should I summarize, or which UTC days? A duration like “1 week” also works.") +
      (replyIdsGuaranteed ? "" : ` Use Reply if supported, or send @${name} a new summary request with the full scope.`),
    failed:"I couldn't complete that request.", unavailable:"Saved notes are not available for this request.", quotedUnavailable:"I can't verify the archived original now, so I won't use its text.", quotedLinkUnavailable:"I can't access the post's content from the link. Please paste its text or describe the image.", quotedTooLarge:"That archived message is too large to safely use as context.", editedNote:"Edits do not change saved notes; send a new message.",
    added:"Saved to this conversation’s notes.", duplicate:"You already saved that note here.", full:"This conversation’s notes are full. You can forget one of your notes first.",
    forgetHint: text => `Nothing was deleted. Did you mean “${text}”? Repeat the deletion request with that exact text.`,
    removed:"Removed the exact note.", notOwned:"I couldn't find that exact note among your notes. In a group, I can also remove an unlabeled note or a named note only after confirming its saver is no longer a member. For a direct message, only the saver can delete it.", noNotes:"I found no matching saved notes here."
  },
  reply: {
    summaryTooLarge: "That window is too large to summarize safely. Try a smaller message count or time range.",
    summaryFailed: "I couldn't retrieve or summarize these messages. Check the service configuration and try again.",
    summaryNoContent: "I read the messages, but couldn't write a summary this time.",
    askTooLarge: "That question window is too large to check safely. Try a smaller count or shorter time range.",
    evidenceTooLarge: "Too many relevant passages to compare in one answer. Ask about a more specific person, event or date.",
    unconfirmed: "I couldn't verify an answer from the available context.",
    whichRemarks: "I couldn’t tell which remarks you mean. Could you quote the message?",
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
  grounded: {
    discussionAbsent: count => `I found no discussion of this topic in the ${count} ${count === 1 ? "message" : "messages"} I checked.`,
    missing: (q, count) => `I couldn't find an answer to “${q}” in the ${count} ${count === 1 ? "message" : "messages"} I checked.`,
    unverified: (q, count) => `I couldn't verify an answer to “${q}” from the ${count} ${count === 1 ? "message" : "messages"} I checked.`
  },
  summary: { title: "Chat summary", included: "Messages included", events: "Events", people: "Participants", topics: "Discussions", agreement: "Agreement", open: "Unresolved", empty: "No messages were available in this window." },
  activity: { title: "Participation", messages: "messages", topics: "Topic examples from sampled messages, not personal interests", other: "Others", unknown: "Unattributed", sparse: "no recurring phrase", example: "e.g.", unknownName: "Unnamed participant" },
  quota: { notice: (seconds: number) => `You've reached your message limit. Try again in ${seconds} s.` }
} satisfies LocaleCopy
