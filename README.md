# Chat Summarizer

In an allowed group, send `/summarize 50` for a readable summary, or `/ask 50 neden ayse gruptan ayrildi` to ask why Ayşe left. The bot quotes your command when it replies. No mention is needed. It ignores direct messages and groups outside the allowlist.

The bot has two independent interfaces: a **chat driver** supplies messages and delivers replies; a **summary provider** turns a transcript into a summary and can also answer questions about it. [Baileys](https://github.com/WhiskeySockets/Baileys) is the default driver. Codex CLI with `gpt-6-luna` and medium reasoning is the default provider. Neither is required by the [Effect core](src/core.ts). Replies are human-readable by default; the driver can format structured summary reports for its platform.

**If group messages must never reach an agent with tools, select [the Responses API transport](#change-the-model-or-provider) explicitly.** The default Codex CLI path uses your existing login, but its read-only sandbox is not a no-tools guarantee.

## Try it without an account

From a fresh Git clone, use Node.js 24+ and npm:

```sh
npm ci            # installs the locked versions and compiles dist/
npm run demo      # synthetic feed, no WhatsApp or model account
```

Install development dependencies when building from source (the compiler is a dev dependency). For a production checkout, you can run `npm prune --omit=dev --ignore-scripts` after the build.

The demo runs a finite chat feed with two speakers and a fixture summary. It doesn't connect to WhatsApp or a model. After logging in to Codex, `npm run demo -- --codex` sends that **synthetic** transcript to the real model.

## Link WhatsApp and test one group

1. Choose a provider. For the tool-free Responses API, use the [configuration below](#change-the-model-or-provider); no Codex CLI login is required. For the default subscription-backed transport, install [Codex CLI](https://developers.openai.com/codex/cli/) on the machine that runs the bot. Run `codex login` as the same OS user. The adapter was checked with `codex-cli 0.169.0`; it requires noninteractive `exec`, schema output and the isolation flags used in [src/codex.ts](src/codex.ts). Your account needs access to the configured model.
2. In a **private terminal**, run `npm start -- --setup`. On the phone, open **Linked devices → Link a device** and scan the QR. For phone-code linking instead, set `WHATSAPP_PAIRING_PHONE` to the international number (digits only) for this setup run. Setup exits after the linked session opens. Do not share a QR, pairing code, credentials file or Codex token.
3. Run `npm start -- --list-chats` in the same private terminal. Copy the **ID of the intended group only**. This command lists joined groups without building a history database, calling Codex or sending a message.
4. Set `WHATSAPP_ALLOWED_CHATS` to the exact group ID, or a comma-separated list of group IDs. On a fresh checkout, copy `.env.example` to `.env` first; don't overwrite an existing file. **Only listed groups can be archived or answered.** Any participant in a listed group can trigger a model call. An empty list, a direct-chat ID in the list, or the old `WHATSAPP_ALLOW_ALL=1` setting prevents the listener from starting.

   To send replies, stop any other listener using this profile, then run:

   ```sh
   WHATSAPP_ALLOWED_CHATS='YOUR_TEST_GROUP_ID@g.us' CHAT_LISTEN_ONLY=0 npm start
   ```

   If the group list is already set in `.env`, use `CHAT_LISTEN_ONLY=0 npm start`. Shell settings override `.env` for this process only. To check a connection without archiving, fetching history, calling a model, or replying, use `CHAT_LISTEN_ONLY=1 npm start` instead.

5. Post sample messages and send `/help`, `/summarize 3`, or `/ask 3 What did we decide?` in that group. You can type commands from the **linked account itself** or from another participant's account. Each command gets one quoted reply; a native mention such as `@bot /help` also works. Replayed commands and the bot's own replies do not trigger commands. Stop with Ctrl+C; the link survives restarts.

Baileys is an unofficial WhatsApp Web client. Use an account and conversations you have permission to link, store and send to a model. Prefer a test-only group with synthetic messages.

## What the commands select

| Command | What it does |
| --- | --- |
| `/help` | Replies with examples. It doesn't request chat history or call the model. |
| `/ask 50 neden ayse gruptan ayrildi` | Ask a question about the last 50 eligible messages. Counts range from 1 to 900 by default. |
| `/summarize 50` | Up to the last 50 eligible messages before the command, in the same conversation and thread. Counts range from 1 to 900 by default. |
| `/summarize 3 months` or `/summarize 3months` | Select a rolling UTC range ending at the command. Units: seconds, minutes, hours, days, weeks, months, years. Calendar months and years clamp to the last valid day (March 31 at noon minus 1 month is February 28/29 at noon). |
| `/ask 1year Ne oldu?` | Ask about a rolling UTC range; only `Ne oldu?` is sent as the question. |

Time ranges accept one positive integer and singular/plural unit, compact or separated. Their independent default ceiling is 5,000 messages. `/ask 3 months` without a question is invalid; ordinary question words such as `/ask 3 monthly plans?` remain question text.

The reply language is selected once from eligible original messages before batching: each classifiable message gets one vote, regardless of length or batch. Ties prefer the question or fallback language if tied, then the earliest tied language. With no useful evidence, `/ask` uses the detectable question language; other replies use `CHAT_DEFAULT_LANGUAGE` (English by default). For example, `CHAT_DEFAULT_LANGUAGE=tr` gives Turkish help and empty-window notices without fetching history to translate them. Short or mixed messages can be misclassified; URL-only and command messages do not vote. Language detection runs locally with tinyld; UI status phrases are localized in English, Turkish, Swedish and Spanish. For language tags without translated UI phrases, the report uses a language-neutral layout rather than English headings. Source quotes in Q&A remain verbatim.

`/ask` quotes evidence from the selected original messages. For example, `/ask 800 ayse neden ayrildi` or `/ask 2 days ayse neden ayrildi?` scans chronological bounded batches when the complete history is over 60,000 input characters, then answers and verifies against selected original records. 60,000 is a per-model-call input limit, not a total-window limit; large asks require extra selector calls, and Responses transport calls may incur additional billing. Codex reads original messages, not summaries. Participant name matching is conservative and group-scoped: unaccented spellings such as `ayse` may match `Ayşe`, but the bot uses original speaker labels, never your address book. If two people match, it asks you to specify the full displayed name. If no name was observed for a speaker, it cannot identify that person from an opaque tag alone. “Ayşe left” does not establish *why* she left. If the messages don't answer the question, the bot says so and suggests a larger count or (when the time-range row limit wasn't reached) a doubled time range when representable. At the configured count maximum, it tells you the count limit instead. A second call verifies proposed claims and citations; errors, refusals, ambiguous identities, or unsupported motives never produce a confident partial answer. If the model classifies a question as requesting work outside the chat, the bot discards its free-form text and sends a fixed localized refusal without a retry hint; asking what participants said about commands or files remains answerable from evidence. This prompt policy is not a security boundary and does not change the existing Codex transport into an API-only service. Read the quotes as well as the answer: model checks can still make mistakes.

Messages go to the provider in chronological order. The triggering command, account-sent messages, and bot echoes are excluded from the transcript. The adapter reserves each bot reply's ID before sending, so even a reply that begins with a slash command cannot trigger itself on echo or restart. When several WhatsApp messages share a timestamp, already-observed messages are ordered by their local arrival sequence. The WhatsApp adapter handles text and media captions, not the contents of attachments. It excludes broadcast/status/newsletter traffic, view-once content and messages marked as disappearing.

WhatsApp cannot guarantee a complete export. The driver combines synced and observed messages with older-history requests to the linked phone. It requests up to 128 messages per page, stopping at the count or date boundary, lack of progress, a 25-second retrieval budget, or the page limit (up to eight for counts; 40 for time ranges). Each page gets at most five seconds. The phone may return nothing. A summary reply reports how much was included and marks WhatsApp coverage as partial, even if the request returned 50 rows. For an empty summary window, `summary` is `null` and the model is not called. Time-range queries retain up to 5,000 available messages by default. `CHAT_MAX_TIME_MESSAGES` can raise the retained-row budget, but cannot exceed history the driver actually fetched. If a time-range window exceeds the retained budget, `/ask` searches the newest retained rows and explicitly reports that older in-range messages were not searched; increasing the time span cannot recover rows already truncated by that cap. Only `/summarize` retains its existing reject-on-over-budget behavior. Large transcripts are split at message boundaries into chronological batches of at most 60,000 characters; Codex combines their structured summaries into **one** reply. Summary requests can use at most 16 model calls including merges. `/ask` uses bounded selector calls plus one answer and one verification call, and only posts after complete successful checks. If one message is too long to scan or the relevant passages won't fit together for a verified answer, the bot says so instead of silently dropping evidence. Requests run one at a time; when the 32-command queue fills, additional commands are dropped. After changing code or `.env`, rebuild/restart the running checkout (`npm run build` then restart `npm start`) for new ask selection and row-budget settings to take effect.

Example WhatsApp reply (abbreviated, fictional conversation):

```text
*Chat summary*
_Messages included: 2/50_
_History may be incomplete_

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

Copy [examples/feed.ts](examples/feed.ts) and replace its in-memory feed with your SDK. The file is a working driver, including a history query and a reply that identifies the thread and original message. **No Baileys imports or core edits are needed.** Default-export the driver from a trusted local module. For a compiled JavaScript driver:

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
| `run(emit)` | Connect or resume. Apply your explicit group allowlist **before** archiving or emitting SDK events as `ChatMessage`. Never emit DMs or unlisted groups. Set `fromSelf`, `historical`, `isDirect`, and `mentionsSelf` using SDK metadata. Set `commandText` with only the verified self marker removed. To support commands typed by the account owner, mark them `fromSelf: true, selfOrigin: "operator"` only after ruling out your own automated sends by their persistent outgoing IDs. Otherwise leave self messages unmarked and they will be ignored. Keep the Effect alive while listening and close subscriptions on interruption. |
| `history(request, { limit, since? })` | Read **the requesting account, chat and thread only**. Return the newest eligible rows before the command, respecting an inclusive `since` in UTC epoch milliseconds. Implement pagination or local storage in the driver. Set `complete: false` when you cannot establish coverage. |
| `reply(request, text)` | Check the group is still authorized and deliver the text to that command in that conversation. Keep native quote/reply handles inside the driver. |
| `formatSummary?(report)` | Optional synchronous renderer for the typed `SummaryReport` (language, numeric scope, included count, coverage and structured summary). Without it, the core sends readable plain text; WhatsApp supplies native single-asterisk styling. Machine drivers can explicitly JSON-encode the report. |

For [Teleproto](https://github.com/sanyok12345/teleproto), setup can collect an OTP and optional 2FA, save a session, and then listen for new messages; a history method can use Telegram's history API. For [Eris](https://github.com/abalabahaha/eris), use a Discord bot token with the required intents and channel permissions, consume `messageCreate`, and resolve self mentions against the bot's user ID. Keep Discord thread IDs in the request and disable outbound mentions when sending generated text. A Signal adapter with no remote history API can query messages it has already observed and return partial coverage. These are extension paths, not shipped drivers.

## Change the model or provider

The default `codex` transport serializes selected records and sends them to `codex exec` over stdin. It requests JSON Schema output, validates with Effect Schema, and uses a private temporary directory, read-only sandbox and timeout. Some additional tool namespaces may still be advertised by the CLI; this path is **not guaranteed tool-free**. Treat generated summaries as model interpretations, not a verbatim record.

For **response-only** group chats, set `CHAT_MODEL_TRANSPORT=responses` and provide `OPENAI_API_KEY` through a private environment or secret manager. API calls are billed separately from a Codex subscription. A key alone does not select this mode. Stop the old listener before starting the new one; keep your existing group allowlist.

Each model operation makes one stateless request to OpenAI’s fixed HTTPS Responses endpoint: a single untrusted text input, separate trusted instructions, `tools: []`, `tool_choice: "none"`, and an 8,192-token output cap. There is no tool executor, file input, or fallback to Codex. The bot accepts exactly one completed, schema-validated assistant text result; it rejects commentary and tool/action outputs. This protects the host from model actions; it does **not** make generated content infallible. Setup, discovery, help and listen-only mode do not require a key.

`CODEX_MODEL` selects the model for either built-in transport. `CODEX_BIN` and `CODEX_HOME` apply only to the CLI; for a dedicated Codex login, set the same `CODEX_HOME` for `codex login` and the bot.

To replace Codex without editing the CLI, default-export a `SummaryProvider` from a local module and set `CHAT_PROVIDER_MODULE` to its path. Implement `summarize(transcript, language?)` for a single JSON transcript and `merge(summaries, language?)` to support multi-batch summaries; the same selected language is passed to every batch and merge. For large `/ask` windows, optionally implement `selectEvidence({ question, messages, participantHints? }, language?)` and return `{ refused, messages }`, where `messages` is a deduplicated list of one-based original indices to retain. The built-in transports use the same selection schema; only the Responses transport guarantees no tools. Legacy answer providers without a selector use validated batch citations. For `/ask`, implement `answer({ question, messages, participantHints? }, language?)`. Return `{ found, language, answer, evidence }`; each evidence item has a one-based `message` index **in the supplied array** and a short verbatim `quote` from that record. For selected passages, optional `sourcePosition` records the position in the original window; use it to spot gaps, not as the citation index. Providers may also return `refused: true` to classify an explicit request for out-of-chat action; the application ignores free-form refusal text and sends its own localized response. Older providers may omit `refused`. To send paraphrases or translations, implement `verifyAnswer({ question, answer, evidence })` and return true only when the cited source messages support the answer. Without a verifier, the bot can quote a whole source message but won't post free-form claims. Summary-only providers still work; they report that `/ask` is unavailable. This is separate from `CHAT_DRIVER_MODULE`: use either, both, or neither. Setup, chat discovery and listen-only mode do not load the provider. The following runs through the actual CLI with two example plugins and no accounts; its only reply goes to stdout:

```sh
CHAT_DRIVER_MODULE=./examples/feed.ts CHAT_PROVIDER_MODULE=./examples/fixture-provider.ts \\
  CHAT_LISTEN_ONLY=0 node --import tsx src/index.ts
```

For an external TypeScript driver or provider, install this package from its Git URL and import the contracts from `chat-summarizer/core`. The built-in adapters are exported as `chat-summarizer/whatsapp`, `chat-summarizer/codex` and `chat-summarizer/responses`. In an embedded app, call `runBot(driver, provider)` directly.

## Local data and recovery

**Where is my Baileys session?** From the same checkout and OS user that ran setup, run `npm start -- --session-info`. It prints the absolute auth directory and whether `creds.json` exists. It doesn't connect, interrupt an existing listener, create files, list chats, or read credential contents. Presence alone does not prove a session is still valid.

The default is `~/.chat-summarizer/account-default/auth/`; Baileys needs **the entire directory**, not just `creds.json`. The parent also holds a SQLite history file per linked identity when active collection is enabled. Set `CHAT_SUMMARIZER_STATE_DIR` to choose another private parent directory. Use an absolute path for services and mount the same private directory across container restarts. Different users, homes, containers, or relative working directories can see different sessions even with the same code. Never paste or commit session files. Run **one bot per linked account** and persist the whole state directory. The account database holds the IDs that distinguish this bot’s replies from commands you type on your phone. A different bot with an independent database cannot recognize those IDs. Normal shutdown closes the socket without logging out. Transient errors reconnect with backoff; revoked, invalid or replaced sessions stop rather than repeatedly prompting for a QR.

For a revoked or broken link, stop the bot, remove the old linked device on the phone if present, move the local profile's `auth/` aside, then run setup again. If a second process replaced this one, stop the competing instance first. The archive is local plaintext, not end-to-end encrypted storage. It persists across restarts and does not mirror later message edits or deletions. To erase it, stop the process and remove that account's `history-*.sqlite` file and any matching `-wal` / `-shm` files. This also clears its saved replay receipts. Protect backups and keep state outside Git. Questions, selected messages and speaker labels leave the machine when sent to Codex, even though chat routing IDs aren't part of the transcript.

## Checks

```sh
npm run check              # type-checks source, tests and examples; runs tests; builds
node dist/index.js --help
node dist/index.js --session-info
npm run demo
```

Tests run offline with temporary profiles, fake sockets and a fixture Codex executable. They exercise native mention routing, real Baileys quoted-message encoding, history pagination and isolation, first linking, reconnects, and shutdown. An actual account is still needed to verify what history WhatsApp will supply for a particular group.
