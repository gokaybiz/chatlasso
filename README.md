# Chat Summarizer

Mention the bot in a group and send `/summarize 50`. It replies to that message with JSON describing who said what, what happened, and where people agreed or disagreed. In a direct chat, no mention is needed.

The bot has two independent interfaces: a **chat driver** supplies messages and delivers replies; a **summary provider** turns a transcript into a summary. [Baileys](https://github.com/WhiskeySockets/Baileys) is the default driver. Codex CLI with `gpt-6-luna` and medium reasoning is the default provider. Neither is required by the [Effect core](src/core.ts).

## Try it without an account

From a fresh Git clone, use Node.js 24+ and npm:

```sh
npm ci            # installs the locked versions and compiles dist/
npm run demo      # synthetic feed, no WhatsApp or model account
```

Install development dependencies when building from source (the compiler is a dev dependency). For a production checkout, you can run `npm prune --omit=dev --ignore-scripts` after the build.

The demo runs a finite chat feed with two speakers and a fixture summary. It doesn't connect to WhatsApp or a model. After logging in to Codex, `npm run demo -- --codex` sends that **synthetic** transcript to the real model.

## Link WhatsApp and test one group

1. Install [Codex CLI](https://developers.openai.com/codex/cli/) on the machine that runs the bot. Run `codex login` as the same OS user. The adapter was checked with `codex-cli 0.169.0`; it requires noninteractive `exec`, schema output and the isolation flags used in [src/codex.ts](src/codex.ts). Your account needs access to the configured model.
2. In a **private terminal**, run `npm start -- --setup`. On the phone, open **Linked devices → Link a device** and scan the QR. For phone-code linking instead, set `WHATSAPP_PAIRING_PHONE` to the international number (digits only) for this setup run. Setup exits after the linked session opens. Do not share a QR, pairing code, credentials file or Codex token.
3. Run `npm start -- --list-chats` in the same private terminal. Copy the **ID of the intended group only**. This command lists joined groups without building a history database, calling Codex or sending a message.
4. Start listening with that ID:

   ```sh
   WHATSAPP_ALLOWED_CHATS='YOUR_TEST_GROUP_ID@g.us' npm start
   ```

   On a fresh checkout, copy `.env.example` to `.env` and set `WHATSAPP_ALLOWED_CHATS` there to keep the settings between runs. Don't overwrite an existing `.env`. Both `npm start` and `npm run dev` load `.env`; an existing shell variable takes precedence. Keep `CHAT_LISTEN_ONLY=1` for an initial connection to a real group. In this mode WhatsApp authenticates and stays connected, but the bot does not archive chat text, fetch history, call Codex, or post replies. Normal linked-device protocol traffic still occurs. Set `CHAT_LISTEN_ONLY=0` and restart **only when ready to collect messages and answer mentions**. Use `npm start -- --setup` for one-time linking, not the development watcher.

   The variable takes comma-separated, exact chat IDs. Listening is off until you set it or deliberately set `WHATSAPP_ALLOW_ALL=1`. Use the allowlist for a test: it controls which conversations are archived as well as which may request summaries. Anyone in an enabled group can invoke the bot.
   For a live sending test, stop any other listener using this profile first. Start the bot for **only a test group with synthetic messages**, without changing `.env`:

   ```sh
   WHATSAPP_ALLOW_ALL=0 WHATSAPP_ALLOWED_CHATS='YOUR_TEST_GROUP_ID@g.us' CHAT_LISTEN_ONLY=0 npm start
   ```

5. Have **another participant** post a few sample messages, select the linked account from WhatsApp's **@ mention picker**, then send `@bot /help` to see chat-command examples or `@bot /summarize 3` for a summary. Expect one quoted reply in that group. A bare group command, a typed lookalike mention, a history replay or a message sent by the linked account itself does not trigger a response. In a direct message, send `/help` or `/summarize 3` without a mention. Stop with Ctrl+C; the link survives restarts.

Baileys is an unofficial WhatsApp Web client. Use an account and conversations you have permission to link, store and send to a model. Prefer a test-only group with synthetic messages.

## What the commands select

| Command | What it does |
| --- | --- |
| `/help` | Replies with examples. It doesn't request chat history or call the model. |
| `/summarize 50` | Up to the last 50 eligible messages before the command, in the same conversation and thread. Accepts counts from 1 to 500 by default. |
| `/summarize 1month` | From one calendar month before the command's UTC time to the command. March 31 at noon starts February 28 (29 in a leap year) at noon. |

Messages go to the provider in chronological order. The command itself and bot echoes are excluded. When several WhatsApp messages share a timestamp, already-observed messages are ordered by their local arrival sequence. The WhatsApp adapter handles text and media captions, not the contents of attachments. It excludes broadcast/status/newsletter traffic, view-once content and messages marked as disappearing.

WhatsApp cannot guarantee a complete export. The driver combines synced and observed messages with older-history requests to the linked phone. It requests up to 128 messages per page, stopping at the count or date boundary, lack of progress, a 25-second retrieval budget, or the page limit (five for counts; 40 for a month). Each page gets at most five seconds. The phone may return nothing. The reply reports how much was included and marks WhatsApp coverage as partial, even if the request returned 50 rows. If no eligible text is available, `summary` is `null` and the model is not called. Month queries accept up to 5,000 available messages by default. Large transcripts are split at message boundaries into chronological batches of at most 60,000 characters; Codex combines their structured summaries into **one** reply. A request can use at most 16 model calls including merges. If the date window, one record, or the merge exceeds those limits, the bot asks for a smaller count instead of silently omitting messages. Requests run one at a time; when the 32-command queue fills, additional commands are dropped.

Example reply (abbreviated conversation):

```json
{
  "window": { "requested": "last 50 eligible messages before 2025-03-31T12:00:00.000Z", "included": 2 },
  "coverage": { "complete": false, "note": "Available WhatsApp text only; linked-device history can have gaps." },
  "summary": {
    "participants": [{ "speaker": "Lea [1a2b3c4d]", "contributions": ["Proposed shipping Friday."] }],
    "events": [],
    "discussions": [{ "topic": "Release date", "points": ["Friday depends on tests passing."], "agreement": "Conditional agreement on Friday.", "disagreementOrUncertainty": "The test results are unknown." }]
  }
}
```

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
| `run(emit)` | Connect or resume; map incoming SDK events into `ChatMessage`. Set `fromSelf`, `historical`, `isDirect`, and `mentionsSelf` using SDK metadata. Set `commandText` with only the verified self marker removed. Keep the Effect alive while listening and close subscriptions on interruption. |
| `history(request, { limit, since? })` | Read **the requesting account, chat and thread only**. Return the newest eligible rows before the command, respecting an inclusive `since` in UTC epoch milliseconds. Implement pagination or local storage in the driver. Set `complete: false` when you cannot establish coverage. |
| `reply(request, text)` | Deliver the text to that command in that conversation. Keep native quote/reply handles inside the driver. |

For [Teleproto](https://github.com/sanyok12345/teleproto), setup can collect an OTP and optional 2FA, save a session, and then listen for new messages; a history method can use Telegram's history API. For [Eris](https://github.com/abalabahaha/eris), use a Discord bot token with the required intents and channel permissions, consume `messageCreate`, and resolve self mentions against the bot's user ID. Keep Discord thread IDs in the request and disable outbound mentions when sending generated text. A Signal adapter with no remote history API can query messages it has already observed and return partial coverage. These are extension paths, not shipped drivers.

## Change the model or provider

The default provider serializes the selected records (timestamps, speaker labels, text) and sends them to `codex exec` **over stdin**, not as shell arguments. It requests JSON Schema output, validates the final message with Effect Schema, and ignores CLI chatter. Each call uses a private temporary directory, read-only sandbox and a two-minute timeout. Shell, search and integration tools are disabled for the summary request. Treat generated summaries as model interpretations, not a verbatim record.

Set `CODEX_BIN` or `CODEX_MODEL` to change the executable or model; there is no fallback to another model. For a dedicated login, set the same `CODEX_HOME` for `codex login` and the bot.

To replace Codex without editing the CLI, default-export a `SummaryProvider` from a local module and set `CHAT_PROVIDER_MODULE` to its path. Implement `summarize(transcript)` for a single JSON transcript and `merge(summaries)` to support requests spanning multiple batches. This is separate from `CHAT_DRIVER_MODULE`: use either, both, or neither. Setup, chat discovery and listen-only mode do not load the provider. The following runs through the actual CLI with two example plugins and no accounts; its only reply goes to stdout:

```sh
CHAT_DRIVER_MODULE=./examples/feed.ts CHAT_PROVIDER_MODULE=./examples/fixture-provider.ts \\
  CHAT_LISTEN_ONLY=0 node --import tsx src/index.ts
```

For an external TypeScript driver or provider, install this package from its Git URL and import the contracts from `chat-summarizer/core`. The built-in adapters are exported as `chat-summarizer/whatsapp` and `chat-summarizer/codex`. In an embedded app, call `runBot(driver, provider)` directly.

## Local data and recovery

**Where is my Baileys session?** From the same checkout and OS user that ran setup, run `npm start -- --session-info`. It prints the absolute auth directory and whether `creds.json` exists. It doesn't connect, interrupt an existing listener, create files, list chats, or read credential contents. Presence alone does not prove a session is still valid.

The default is `~/.chat-summarizer/account-default/auth/`; Baileys needs **the entire directory**, not just `creds.json`. The parent also holds a SQLite history file per linked identity when active collection is enabled. Set `CHAT_SUMMARIZER_STATE_DIR` to choose another private parent directory. Use an absolute path for services and mount the same private directory across container restarts. Different users, homes, containers, or relative working directories can see different sessions even with the same code. Never paste or commit session files. Run **one process per profile**; this single-operator adapter is not a shared credential store. Normal shutdown closes the socket without logging out. Transient errors reconnect with backoff; revoked, invalid or replaced sessions stop rather than repeatedly prompting for a QR.

For a revoked or broken link, stop the bot, remove the old linked device on the phone if present, move the local profile's `auth/` aside, then run setup again. If a second process replaced this one, stop the competing instance first. The archive is local plaintext, not end-to-end encrypted storage. It persists across restarts and does not mirror later message edits or deletions. To erase it, stop the process and remove that account's `history-*.sqlite` file and any matching `-wal` / `-shm` files. Protect backups and keep state outside Git. Operator-selected messages and speaker labels leave the machine when sent to Codex, even though chat routing IDs aren't part of the transcript.

## Checks

```sh
npm run check              # type-checks source, tests and examples; runs tests; builds
node dist/index.js --help
node dist/index.js --session-info
npm run demo
```

Tests run offline with temporary profiles, fake sockets and a fixture Codex executable. They exercise native mention routing, real Baileys quoted-message encoding, history pagination and isolation, first linking, reconnects, and shutdown. An actual account is still needed to verify what history WhatsApp will supply for a particular group.
