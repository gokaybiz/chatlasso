# Chat Summarizer

In an allowed group, try **`@Gokai catch me up on the last week`**. With `AI_BOT_NAME=Gokai` and the bundled provider, the bot treats the public mention as a request. It can summarize, answer from earlier messages, chat without reading history, or manage a note you explicitly ask it to save. On WhatsApp it quotes the request. Direct messages and groups outside the allowlist are ignored.

The bot has independent interfaces: a **chat driver** supplies messages and delivers replies; a **summary provider** turns a transcript into a summary and can answer questions. [Baileys](https://github.com/WhiskeySockets/Baileys) and Codex CLI (`gpt-6-luna`, medium reasoning) are the defaults. Neither is required by the [Effect core](src/core/bot.ts). The only shipped model implementation is Codex CLI; the public `chat-summarizer/model` hook lets local model plugins supply text generation independently of any chat driver. The bundled adapter uses a version-checked reply-only profile; the model is not given the bot’s history, file, shell or delivery functions as tools.

## Try it without an account

From a fresh Git clone, use Node.js 24+ and npm:

```sh
npm ci            # installs the locked versions and compiles dist/
npm run demo          # legacy commands on a synthetic feed
npm run demo:mentions # @Gokai summary, remember and recall on a simulated IRC channel
```

Install development dependencies when building from source (the compiler is a dev dependency). For a production checkout, you can run `npm prune --omit=dev --ignore-scripts` after the build.

Both demos run to completion without a socket, credentials or model service. The IRC demo deletes its temporary notes database afterward.

## Link WhatsApp and test one group

1. Install the supported [Codex CLI](https://developers.openai.com/codex/cli/) release (`codex --version`: `codex-cli 0.169.0`) on the machine that runs the bot and authenticate it as the same OS user. The adapter uses noninteractive `exec`, schema output and isolation flags in the [Codex adapter](src/adapters/llms/codex.ts); your account needs access to the configured model.
2. In a **private terminal**, run `npm start -- --setup`. On the phone, open **Linked devices → Link a device** and scan the QR. For phone-code linking instead, set `WHATSAPP_PAIRING_PHONE` to the international number (digits only) for this setup run. Setup exits after the linked session opens. Do not share a QR, pairing code, credentials file or Codex token.
3. Run `npm start -- --list-chats` in the same private terminal. Copy the **ID of the intended group only**. This command lists joined groups without building a history database, calling Codex or sending a message.
4. Set `WHATSAPP_ALLOWED_CHATS` to the exact group ID, or a comma-separated list of group IDs. On a fresh checkout, copy `.env.example` to `.env` first; don't overwrite an existing file. **Only listed groups can be archived or answered.** Any participant in a listed group can trigger a model call. An empty list, a direct-chat ID in the list, or the old `WHATSAPP_ALLOW_ALL=1` setting prevents the listener from starting.

   To send replies, stop any other listener using this profile, then run:

   ```sh
   WHATSAPP_ALLOWED_CHATS='YOUR_TEST_GROUP_ID@g.us' CHAT_LISTEN_ONLY=0 npm start
   ```

   If the group list is already set in `.env`, use `CHAT_LISTEN_ONLY=0 npm start`. Shell settings override `.env` for this process only. To check a connection without archiving, fetching history, calling a model, or replying, use `CHAT_LISTEN_ONLY=1 npm start` instead.

5. With the name configured below, post sample messages and send `@Gokai /help` or `@Gokai what did we decide in the last three messages?`. With no name configured, use `/help` or `/ask 3 What did we decide?`. A participant or the human using the linked account can ask. A native ping of the linked number alone does not address the public assistant in mention mode. Replayed requests and the bot’s own sends do not start conversations. Stop with Ctrl+C; the link survives restarts.

Baileys is an unofficial WhatsApp Web client. Use an account and conversations you have permission to link, store and send to a model. Prefer a test-only group with synthetic messages.

## Bot name and mood

Both settings are optional. For a bot called Gokai that enjoys a bit of banter, set these in the listener’s `.env`:

```dotenv
AI_BOT_NAME=Gokai
MOOD=playful
```

- **Address the bot:** Type the public handle, including `@`, in a fresh message. `@Gokai` by itself shows help. An incidental name, a quoted example or an email address doesn’t summon it. You can use WhatsApp’s **Reply** on a recent eligible bot answer to continue that branch without another mention. The `🤖 Gokai:` (or unnamed `🤖`) marker is for readers; copying it doesn't establish a reply relationship.
- **Legacy mode:** Set `CHAT_INTERACTION_MODE=legacy` to keep bare commands and vocatives such as `Gokai, tell me a joke`. Legacy is also the default when there’s no public name or no intent planner. Explicit `mention` mode requires a name; if a plugin lacks a needed capability, the bot won’t silently switch to a different operation.
- **Choose a voice:** `diplomatic` is tactful; `friendly` is warm; `playful` joins in the banter; `quirky` uses unexpected comparisons; `cynical` adds dry skepticism without attacking people; `direct` gets straight to the point. These English names set the **tone**, not the reply language, political views, or standard of evidence. Quotes, counts, refusals and verification do not get rewritten for style.
- **Defaults:** Without a name, text addressing is disabled; without a mood, the existing writing style stays in place. The handle is case-insensitive, starts with an ASCII letter, and can contain letters, digits and underscores (up to 32 characters). A leading `@` is optional in the setting. This is a bot call sign, not a change to the linked account’s WhatsApp username. Restart a normal `npm start` listener after changing its settings.

## Asking in ordinary language

| Try this in the group | What the bot can use |
| --- | --- |
| `@Gokai write a haiku about rain` | Just this request. A fresh chat does not read the group archive or saved notes. |
| `@Gokai catch me up on the last week` | Eligible messages in this thread, in the rolling week ending at the request. |
| `@Gokai what did we decide in the last 80 messages?` | Up to 80 earlier originals; answers use the existing evidence checks. Without a stated window the default is 50 or the configured maximum, whichever is smaller. |
| `@Gokai remember that the sample release is Friday` | A short note copied from this message: `the sample release is Friday`. |
| `@Gokai what release day did I ask you to remember?` | Matching saved notes from this conversation, not a search of what people have said. |
| `@Gokai forget “the sample release is Friday”` | Only your exact note here. Another member cannot remove it. |

Notes are shared, not a private notebook: any authenticated member in the same platform/account, group and thread can ask to recall them. There are up to 16 notes per conversation, each at most 240 characters. Saving your note twice does not use another slot; a full store does not evict anyone else's note. Ordinary talk and unaddressed replies never save notes. If a platform changes a sender’s ID without supplying a trusted link to the earlier one, the bot won’t guess ownership from a display name. On recall the model can propose numbered selections, but the reply contains the stored text, not a generated reconstruction.

## What the commands select

In mention mode prefix the command examples below with the public handle, e.g. `@Gokai /summarize 50`. In legacy mode type them as shown.

| Command | What it does |
| --- | --- |
| `/help` | Replies with examples. It doesn't request chat history or call the model. |
| `/ask 50 neden ayse gruptan ayrildi` | Ask a question grounded in the last 50 eligible messages. Counts range from 1 to 20,000 by default. |
| `/ask -1 5*5=?` or `/ask -1 trump nerenin baskani?` | Ask a general question. Only the question goes to the model, not the group’s messages. |
| `/summarize 50` | Up to the last 50 eligible messages before the command, in the same conversation and thread. Counts range from 1 to 20,000 by default. |
| `/summarize 3 months` or `/summarize 3months` | Select a rolling UTC range ending at the command. Units: seconds, minutes, hours (including attached `h`, e.g. `72h`), days, weeks, months, years. Calendar months and years clamp to the last valid day (March 31 at noon minus 1 month is February 28/29 at noon). |
| `/ask 1year Ne oldu?` | Ask about a rolling UTC range; only `Ne oldu?` is sent as the question. |

For example, `/ask 1 week Katılımcıların aktiflik oranları nedir? Hangi konulara katılıyorlar?` ranks senders by their share of the available messages, not time online. Counts and percentages use the whole selected window and never need a model. If you also ask about topics, Codex gets at most one sample: up to six short excerpts per ranked sender, spread across the window, under 12,000 input characters. Each displayed topic must reference at least two messages by that sender. If the provider cannot supply one, the bot shows repeated phrases from the local sample or says there is not enough evidence. In WhatsApp, choose **Reply** on the bot’s answer and type `sadece ilk 3` to narrow the list without retyping the command. The new reply still uses the original week.

Time ranges accept one positive integer and singular/plural unit, compact or separated. Their independent default ceiling is 20,000 eligible messages (and can be lowered with `CHAT_MAX_TIME_MESSAGES`). `/ask 3 months` without a question is invalid; ordinary question words such as `/ask 3 monthly plans?` remain question text.

`/ask -1` uses the language of the question (or `CHAT_DEFAULT_LANGUAGE` if unclear). It doesn't look up live information. For questions such as `/ask -1 isvec'te kim iktidar?`, the model is asked to give a dated answer if it knows one, or say it doesn't know. It isn't asked to run commands or open links. This mode changes what is read for an answer, not the group's archive settings.

For history-based commands the reply language is selected once from eligible original messages before batching: each classifiable message gets one vote, regardless of length or batch. Ties prefer the question or fallback language if tied, then the earliest tied language. With no useful evidence, `/ask` uses the detectable question language; other replies use `CHAT_DEFAULT_LANGUAGE` (English by default). For example, `CHAT_DEFAULT_LANGUAGE=tr` gives Turkish help and empty-window notices without fetching history to translate them. Short or mixed messages can be misclassified; URL-only and command messages do not vote. Language detection runs locally with tinyld; UI status phrases are localized in English, Turkish, Swedish and Spanish. For language tags without translated UI phrases, the report uses a language-neutral layout rather than English headings. Source quotes in Q&A remain verbatim.

**Summaries are for catching up, not replaying the chat.** Codex is asked for 3–5 useful points, roughly 60–120 words total, and less for a quiet conversation. A long window such as `/summarize 600` still reads all eligible messages in scope. When several batches are needed, the merge ranks their main developments and writes one short digest instead of joining their bullet lists. This is a writing target, not a mid-sentence cutoff.

**Questions with a count or time range search original messages, not summaries.** For example, `/ask 800 ayse neden ayrildi` and `/ask 2 days ayse neden ayrildi?` scan chronological batches if the records exceed 60,000 input characters. Each batch looks for evidence, including later accounts by other people. A few uncommon whole words from the question can also bring a relevant message into the answer even if the selector missed it. Neither a name match nor a departure notice establishes a motive. The bot can report a supported trigger **as the speaker's account**, without claiming to know how someone felt.

**A month can be searchable even when its best examples won't all fit in one answer.** For example, `/ask 1 month Grubun en güzel geyik yapanı kim? Örnek verir misin?` asks for a subjective pick and actual banter. After searching the available messages, if too many passages match, the bundled bot can compare a smaller set of original exchanges spread across that window. It labels the answer as examples, names the speakers and quotes their lines. That can show who stood out in those exchanges, not prove who was funniest all month. If you reply to a narrowing question with “örnekler yeter”, the bot keeps the original dates; it doesn't switch to general knowledge.

You can ask about people: `/ask 2 days Deniz itirazlara nasıl yanıt verdi?` asks about conduct in the exchange; `/ask 2 days Deniz kendini siyasi olarak nasıl tanımladı?` asks for the person's own words. Codex is instructed to quote an explicit self-description before attributing a political label. If someone only argued for a policy, it can report that view without guessing whether they lean left or right.

An explicit native reply can connect two originals across interruptions, but only if both are in the selected conversation, thread and window. To continue a history-based `/ask`, use **Reply** on this bot’s answer or its request for clarification in the same thread. Quoting another member, the original command, a help/error notice or a pasted copy doesn't start a continuation. A fresh request can always start with the configured handle; in legacy mode a bare command also works. Any group member can follow up; up to 128 targets are remembered for 30 minutes and forgotten on restart. Unsupported drivers can use a fresh explicit `/ask` instead. The bot doesn't fetch a quoted message from elsewhere or trust its embedded preview. Direct questions asking the bot to identify its model or provider are ignored rather than answered with a generated self-description. Older WhatsApp rows stay unlinked unless a matching redelivery supplies that metadata.

An uncommanded reply to a grounded answer keeps the original window and cutoff. A new explicit `/ask 5 …` can refer to the quoted exchange but authorizes a new five-message search ending at **that command**, not the earlier one. Each quoted answer has its own branch; up to four recent question/reply pairs and displayed report facts are interpreted semantically, without language-specific follow-up phrase rules. They are context, not proof of new historical claims. A context-only reply is independently checked against the displayed facts and conversation; citations are rebound to the original messages, while new factual claims search the anchored window and still need source verification. The bot identifies a replying member by their group-local sender key, not their nickname or the rank they claim. It can acknowledge a correction without treating it as proof. When the bundled model is enabled, it decides whether the existing whole-group leaderboard actually answers the request; an offered leaderboard does not override a free-form question. Providers without the new reasoning hook can still run the standard local report without a model call. Replying to a report can use two short model calls (interpretation and verification) without rereading history.

For standalone chat, `/ask -1 …` or a fresh natural request classified as chat sends only the question to the answering model. With the bundled provider, **Reply** to its delivered standalone answer to revise it. For example, ask for a recipe, reply `/ask -1 make it more festive`, then reply `/ask 5 keep the same portions but make it dairy-free`. The bot can use the earlier drafts on that branch without searching the room for a verbatim recipe. If the task instead asks what members said, an explicit positive count or date is needed and the answer still needs original evidence. A copied signature or quote preview is not a conversation history.

WhatsApp uses the sender’s `pushName`, or the group message’s native `participantUsername` when available. A matching redelivery can fill a missing label. History copies may contain neither. The ranking still counts those originals and labels their row as unnamed. Group-local sender tags stay private from people in the group. In scoped model inputs, established WhatsApp senders may carry an eight-character group-local pseudonym so the model can distinguish people with the same name; native IDs and unlinked sender tags are never exposed as attribution. Other drivers can explicitly supply an eight-hex-digit `senderHash`; the bot never promotes a private `speakerKey` to that field. Outgoing summaries, rankings, citations and clarification choices use human names or public placeholders without invented same-name numbering. Real ranks and counts remain separate even when labels collide. Names are matched within the group (`ayse` can match `Ayşe`), not against an address book. A profile label is not a verified real-world identity. If distinct speakers have the same name, the bot asks for a quoted message or another detail.

**Ask for a result, not just a quote.** For example, `/ask 1 week How regularly did Lale write to the group?` asks about her own dated messages. `/ask 1 week Ecenin sevecegi bir tarif öner` asks the bot to make a new recipe inspired by Ece's words, not to find a recipe she already posted. The bundled chatbot chooses whether it needs specific passages or the whole available window. In the latter case it sees who sent each original and when, the requested UTC bounds and whether the history is complete. If the records don't fit together, it makes and checks notes on every non-overlapping batch before synthesizing and checking its answer. The host doesn't calculate a person's habits or choose a dish. The chatbot should explain the basis for a suggestion without claiming to know a person's favorite. An unverified result isn't sent as an answer.

For passage questions the model cites original excerpts; a separate check reads the whole cited messages. If the proposal overstates them, the bot can try a narrower answer in its own words and check it against the selected originals. It doesn't substitute the selected quotes for that answer. For example, “I plan to visit the library” supports a plan, not a completed visit. Relative questions such as “what did she say today?” are anchored to the command timestamp (UTC unless a time zone is specified); a rolling day is not necessarily a calendar day. If you ask whether a topic came up and the search finds no mention in any of the messages checked, the bot says so directly: “İncelediğim 1476 mesajda bu konuyla ilgili bir konuşmaya rastlamadım.” This says nothing about messages outside that search. If someone mentioned the topic without expressing an opinion, the bot can quote the mention without guessing what members thought. Other unanswered questions still get the usual scoped notice and, where possible, a larger window to try. An unverified claim is withheld; a failed check or unavailable service is not reported as an empty search. Model checks can still make mistakes; read the quotes. If the model flags a request for work outside the chat, the bot sends a fixed refusal. A prompt is not a permission boundary; the bundled CLI profile below separately removes tool access.

Messages go to the provider in chronological order. Bot commands, configured name-addressed requests, recognized quoted follow-ups, account-sent messages, and bot echoes are excluded from the transcript. The adapter reserves each bot reply's ID before sending, so even a reply that begins with a slash command cannot trigger itself on echo or restart. When several WhatsApp messages share a timestamp, already-observed messages are ordered by their local arrival sequence. The WhatsApp adapter handles text and media captions, not the contents of attachments. It excludes broadcast/status/newsletter traffic, view-once content and messages marked as disappearing.

WhatsApp cannot guarantee a complete export. If the cache already contains the requested count, the driver uses those originals. Otherwise, a large count or rolling date search starts at the command and follows the oldest native key on each matching phone page. An image or duplicate can advance that cursor without counting as eligible text; an isolated older cached message does not establish coverage of the intervening dates. Ordinary requests use up to 128 messages per page, a 25-second total retrieval budget and five seconds per page. Large count requests above 512, and rolling time requests of at least a week with a limit above 512, use up to 512 originals per page, a 240-second total budget and 20 seconds per page. Both paths remain bounded to at most 157 pages. Retrieval stops at the requested count or date boundary, lack of correlated-page progress, or its budget; the phone may return nothing. Machine-readable summary reports retain truthful coverage metadata; human replies avoid generic partial-history boilerplate. Explicit rolling-window caps still report when older eligible messages were not searched. For an empty summary window, `summary` is `null` and the model is not called. Time-range queries inspect at most 20,000 eligible messages by default. `CHAT_MAX_TIME_MESSAGES` can lower that limit (1–20,000). If a time-range window exceeds the limit, both commands search the newest eligible rows and explicitly report that older in-range messages were not searched.

Use `/summarize 20000` or `/ask 20000 What did we decide?` for the maximum count. Large windows can take longer and use more model calls. Summary maps and merges share a budget of 16 calls per started 1,000 eligible records (up to 320 at 20,000); all batches must succeed before a reply is posted. Passage questions can use bounded selector calls followed by answering and verification. Whole-window reasoning can require a writing and checking call per batch, then a checked synthesis. The bot doesn't present a batch as the whole window. If a single original is too large to scan, an exhaustive comparison cannot be verified, or the checked notes cannot fit in a final synthesis, the bot tells you rather than treating an incomplete comparison as conclusive. Requests run one at a time; when the 32-command queue fills, additional commands are dropped. After changing code or `.env`, rebuild/restart the running checkout (`npm run build` then restart `npm start`) for new ask selection and row-budget settings to take effect.

Example WhatsApp reply (abbreviated, fictional conversation):

```text
*Chat summary*
_Messages included: 2/50_

*Participants*
*Lea*
• Proposed shipping Friday.

*Discussions*
*Release date*
• Friday depends on tests passing.
Agreement: Conditional agreement on Friday.
Unresolved: The test results are unknown.
```

The report includes the actual number of eligible messages used and indicates partial coverage without repeating driver diagnostics or raw JSON. Empty sections are omitted. WhatsApp sends one reply, with the original command quoted and link previews disabled.

## Write a driver for your client

Use `makeChatDriver` from `chat-summarizer/driver`. Supply an allowlist, a subscription and a pure function that turns each native event into a message. Choose history and delivery independently; there are no per-platform flags.

| Your client has… | Implement… |
| --- | --- |
| A history API or database | `history: { kind: "platform", read }`, scoped to the requesting chat and thread. `read(native, request, query, isNameAddress?)` can exclude named requests before applying its own limit. |
| Only messages observed since startup | `history: { kind: "observed" }`. This bounded RAM cache holds participant text, not bot commands, and always reports partial coverage. Its default fits a full 20,000-message search plus one overflow row. Use `{ kind: "none" }` to keep no history. |
| Native replies | `delivery: { kind: "native", reply }`. The hook receives the original native event, reply text and frozen request. Use the request to route; use the native event to quote. The helper rechecks its identity before dispatch. If your SDK recycles handles during async I/O, capture the immutable reply reference before awaiting. |
| Plain channel text | `delivery: { kind: "text", send }`. With no threads, the destination defaults to the channel. |
| Authenticated account and sender metadata | Optional `memoryIdentity(native, request)` returns `{ namespace, author }` from the receipt, never from chat text, display names or short sender tags. Omit it if you can’t establish a stable identity; other interactions still work. |

The [IRC adapter](src/adapters/msgplatforms/irc.ts) takes a listener, a channel-send function and optional authenticated account metadata. Its pure parser turns an IRC `PRIVMSG` into the same message shape as the [WhatsApp adapter](src/adapters/msgplatforms/whatsapp/). The [offline example](examples/mention-irc.ts) pairs that adapter with a fixture model and a disposable SQLite store. To use your own client, import `makeIrcDriver` from `chat-summarizer/adapters/msgplatforms/irc`; no IRC SDK is bundled.

See the [channel-only example](examples/channel-driver.ts) and the [threaded native-reply example](examples/threaded-driver.ts). Run either with the same offline model, without credentials:

```sh
CHAT_DRIVER_MODULE=./examples/channel-driver.ts CHAT_PROVIDER_MODULE=./examples/fixture-model.ts node --import tsx src/index.ts
```

You can also implement the existing low-level `ChatDriver` directly, as [examples/feed.ts](examples/feed.ts) does. WhatsApp uses that contract directly to manage its durable send receipts and linked-phone history. Neither approach requires a core change. Default-export the driver from a trusted module. For a compiled JavaScript driver:

```sh
CHAT_DRIVER_MODULE=./my-driver.mjs npm start -- --setup  # optional, provided by the driver
CHAT_DRIVER_MODULE=./my-driver.mjs npm start
```

For TypeScript during development, use `CHAT_DRIVER_MODULE=./examples/feed.ts npm run dev` (this selects the default **real** Codex provider). Only load local code you trust: a driver runs with the operator's privileges.

| Method | Driver responsibility |
| --- | --- |
| `setup?` | Optional Effect for interactive account linking, OTP/2FA or refreshing a saved session. Token-based clients can omit it. Never prompt for credentials via the chat feed. |
| `listChats?` | Optional operator-only Effect returning `{ id, name }[]`. |
| `listenOnly?(onConnected)` | Optional passive connection; signal readiness without reading history, archiving or posting. If unsupported, the CLI refuses listen-only startup. |
| `run(emit, isTrackedReply?, isNameAddress?)` | Connect or resume. Use the optional predicates to exclude tracked replies and named requests before limiting history; neither proves authorship. Apply your explicit group allowlist **before** archiving or emitting SDK events as `ChatMessage`. Never emit DMs or unlisted groups. Set `fromSelf`, `historical`, `isDirect`, and `mentionsSelf` using SDK metadata. Set `commandText` with only the verified self marker removed. To support commands typed by the account owner, mark them `fromSelf: true, selfOrigin: "operator"` only after ruling out your own automated sends by their persistent outgoing IDs. Otherwise leave self messages unmarked and they will be ignored. Keep the Effect alive while listening and close subscriptions on interruption. |
| `history(request, { limit, since? })` | Read **the requesting account, chat and thread only**. Return the newest eligible rows before the command, respecting an inclusive `since` in UTC epoch milliseconds. Implement pagination or local storage in the driver. Set `complete: false` when you cannot establish coverage. |
| `reply(request, text, onNativeId?)` | To support quoted follow-ups, report the actual outgoing native ID to the optional callback. A failed send never enables a follow-up. Check the group is still authorized and deliver the text to that command in that conversation. Keep native quote/reply handles inside the driver. |
| `memoryIdentity?(request)` | For a low-level driver, authenticate the exact live request and return its stable platform/account namespace and author, or `undefined`. These keys are for storage only. |
| `formatSummary?(report)` | Optional synchronous renderer for the typed `SummaryReport` (language, numeric scope, included count, coverage and structured summary). Without it, the core sends readable plain text; WhatsApp supplies native single-asterisk styling. Machine drivers can explicitly JSON-encode the report. |

For [Teleproto](https://github.com/sanyok12345/teleproto), setup can collect an OTP and optional 2FA, save a session, and then listen for new messages; a history method can use Telegram's history API. For [Eris](https://github.com/abalabahaha/eris), use a Discord bot token with the required intents and channel permissions, consume `messageCreate`, and resolve self mentions against the bot's user ID. Keep Discord thread IDs in the request and disable outbound mentions when sending generated text. A Signal adapter with no remote history API can query messages it has already observed and return partial coverage. These are extension paths, not shipped drivers.

## Change the model or provider

The only built-in model implementation is Codex CLI. It serializes selected records, sends them over stdin, requests JSON Schema output, validates locally, and uses a private temporary directory and timeout. Before forwarding a prompt it verifies the supported CLI release and exact model in the bundled catalog, and supplies a restricted model profile with no shell, patch, agent or interactive tools. A read-only filesystem alone would not do this. Unknown releases, missing models, or profiles without medium reasoning fail without forwarding the question; there is no unrestricted retry. Keep using the normal CLI login. `CODEX_BIN` and provider plugins are operator-trusted programs, not a way to sandbox arbitrary code. To check a release locally with a synthetic loopback endpoint and empty login, run `CHAT_TEST_CODEX_WIRE=1 node --import tsx --test test/codex-wire.test.ts`; it checks both top-level and in-band tool declarations and rejects unsolicited tool calls. A stale explicit `CHAT_MODEL_TRANSPORT` other than `codex` fails closed; removing it selects the normal Codex default. API keys do not select a backend and this package contains no remote API client.

`CHAT_PROVIDER_MODULE` selects a local trusted default-exported `SummaryProvider` independently from `CHAT_DRIVER_MODULE`. A summary-only provider needs only `summarize(transcript, language?)`; optional `merge`, `selectEvidence`, `answer`, `verifyAnswer`, `reviewAnswer`, `answerGeneral(question, language?)`, `planFollowUp`, `verifyFollowUp`, and the optional `windowReasoner` (plan, write and check) are described by the [provider contract](src/core/bot.ts). Without the optional continuation planner, native follow-ups use the safe scoped grounded-answer path, never phrase-matched shortcuts. Providers without `answerGeneral` return a fixed unsupported notice for `/ask -1`; this mode never falls back to history. Setup, discovery, CLI help and listen-only modes do not load a provider. The in-chat `/help` alias does not call it. Only load trusted local modules: plugins execute with the operator's privileges.

For mention routing, a provider can supply `planIntent(utterance, language?)`. With the neutral factory, opt in via `generateIntentText` for `planIntent` and `pickMemories`; the original `generateText` hook keeps its five operations. The planner sees `{ utterance }`, not notes or a transcript. It proposes a strict `{ kind, window, text }` record (unused fields are `null`). The host validates the window or verbatim note and calls its own functions. The optional selector gets `{ utterance, notes }` and proposes `{ slots: [1, …] }`; duplicate or out-of-range slots are rejected. There is no model-callable history, database, shell or delivery function. See the [intent contract](src/core/intent.ts).

For a model plugin, import `makeModelProvider` from `chat-summarizer/model` and supply one `generateText(request)` function returning an Effect of raw final JSON text. A request has an operation name, trusted `instructions`, separate serialized untrusted `input`, and JSON `schema`. Existing hooks still receive the same exhaustive five operations. The bundled Codex provider sets `reportDiscussionAbsence: true` so regular `selectEvidence` and `answer` calls return one additional required boolean, `discussionAbsent`. On a clean miss this distinguishes “the topic didn’t come up in these records” from “these records don’t answer the question.” Plugins can opt in without another call; the default wire formats and the illustrative sample format are unchanged. A provider can read optional `botName` and `mood` alongside the language when it writes a reply; `makeModelProvider` puts these in the writing instructions, not the transcript. Support checks may use the public name to interpret “you”, but do not get a mood. To support `/ask -1` with the same transport, use `makeModelProvider(generateText, { generateGeneralText: generateText })` and accept the additional `answerGeneral` request. The `answerGeneral` input contains only `question`. Return `{ status: "answered", answer: "…" }`, or use `"unknown"` or `"refused"` with an empty answer. Separately, the bundled Codex provider opts into `generateFollowUpText` for `planFollowUp` and `verifyFollowUp`; the latter checks the proposed reply and row focus against the addressed branch, not the transcript. The bundled provider also opts into `generateAnswerReviewText`: `reviewAnswer` replaces (does not add to) the ordinary `verifyAnswer` call. It may approve the original answer, select specific short cited originals for a narrower prose repair, or withhold the answer. The optional `generateWindowText` hook serves `planWindow`, `writeWindow` and `checkWindow`; the bundled provider enables it. Without a checked repair the bot withholds the answer instead of automatically echoing an original. The same byte limits and strict decoding apply. For sampled participant topics, the optional `generateTopicText` hook supplies `describeTopics`; adapters without it still get local rankings and recurring phrases. A provider with `generateAnswerReviewText` can also handle candidate overflow: `answerExamples` reuses the existing `answer` operation, and its review receives the same `exampleScope` (originals scanned and candidates selected). Custom providers without both `answerExamples` and `reviewAnswer` keep the previous narrowing behavior. A minimal offline implementation is:

```ts
import { Effect } from "effect"
import { makeModelProvider } from "chat-summarizer/model"
const provider = makeModelProvider(request => Effect.succeed(JSON.stringify(
  request.operation === "verifyAnswer" ? { supported: false }
    : request.operation === "selectEvidence" ? { refused: false, messages: [] }
      : request.operation === "answer" ? { refused: false, found: false, language: "en", answer: "", evidence: [] }
        : { participants: [], events: [], discussions: [] }
)))
```

Production plugins should adapt their own text-generation library and return its final JSON text unchanged. Promise-based libraries can be adapted with `Effect.tryPromise({ try: signal => sdkCall({ instructions: request.instructions, input: request.input, signal }), catch: error => new Error(String(error)) })`; keep any SDK and credentials in your own trusted plugin. There is no bundled network backend.

Offline synthetic driver and model hook example (no Codex, WhatsApp, network or credentials):

```sh
CHAT_DRIVER_MODULE=./examples/feed.ts CHAT_PROVIDER_MODULE=./examples/fixture-model.ts \
  CODEX_BIN=not-used node --import tsx src/index.ts
```

For external plugins, import chat contracts from `chat-summarizer/core`, the neutral hook from `chat-summarizer/model`, or call `runBot(driver, provider)` directly.

## Local data and recovery

**Where is my Baileys session?** From the same checkout and OS user that ran setup, run `npm start -- --session-info`. It prints the absolute auth directory and whether `creds.json` exists. It doesn't connect, interrupt an existing listener, create files, list chats, or read credential contents. Presence alone does not prove a session is still valid.

The default is `~/.chat-summarizer/account-default/auth/`; Baileys needs **the entire directory**, not just `creds.json`. The parent also holds a SQLite history file per linked identity when active collection is enabled. Set `CHAT_SUMMARIZER_STATE_DIR` to choose another private parent directory. Use an absolute path for services and mount the same private directory across container restarts. Different users, homes, containers, or relative working directories can see different sessions even with the same code. Never paste or commit session files. Run **one bot per linked account** and persist the whole state directory. The account database holds the IDs that distinguish this bot’s replies from commands you type on your phone. A different bot with an independent database cannot recognize those IDs. Normal shutdown closes the socket without logging out. Transient errors reconnect with backoff; revoked, invalid or replaced sessions stop rather than repeatedly prompting for a QR.

For a revoked or broken link, stop the bot, remove the old linked device on the phone if present, move the local profile's `auth/` aside, then run setup again. If a second process replaced this one, stop the competing instance first. The archive is local plaintext, not end-to-end encrypted storage. It persists across restarts and does not mirror later message edits or deletions. To erase it, stop the process and remove that account's `history-*.sqlite` file and any matching `-wal` / `-shm` files. This also clears its saved replay receipts. Protect backups and keep state outside Git. Questions, selected messages and speaker labels leave the machine when sent to Codex, even though chat routing IDs aren't part of the transcript.

Explicit notes are separate from WhatsApp history. The CLI uses `CHAT_SUMMARIZER_STATE_DIR/memory/memory.sqlite` (by default `~/.chat-summarizer/memory/memory.sqlite`), created on first use with private directory and file permissions. It persists across restarts but is not encrypted. On recall the note selector receives the current scope’s note texts, so don't save secrets. To erase **all accounts’ notes**, stop the bot and remove the dedicated `memory/` directory, including SQLite sidecar files. Library users can instead pass their own `MemoryStore` or import `makeSqliteMemory` from `chat-summarizer/adapters/storage/sqlite-memory`.

## Checks

```sh
npm run check              # type-checks source, tests and examples; runs tests; builds
node dist/index.js --help
npm run demo
npm run demo:mentions
```

Tests run offline with temporary profiles, fake sockets and a fixture Codex executable. They exercise native mention routing, real Baileys quoted-message encoding, history pagination and isolation, first linking, reconnects, and shutdown. An actual account is still needed to verify what history WhatsApp will supply for a particular group. If you already have permission to use a saved single-group native NDJSON capture, `npm run --silent replay:capture -- /private/path/messages.ndjson` decodes it locally. It discards account-sent and unreadable envelopes, masks bodies, identities and timestamps, then exercises the history path with a fresh synthetic mention. It prints counts only and does not check semantic answer quality or fetch missing history.
