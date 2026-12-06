# ChatLasso

ChatLasso answers in the conversations you select: groups, individual direct chats, or both. It can listen on several messaging platforms at once. You choose the bot’s public handle with `AI_BOT_NAME`; the examples below use `Gokai`.

| Message | What the bot uses |
| --- | --- |
| `@Gokai summarize the chat` | No archive read yet. Use Reply on the scope question and say, for example, `80`. |
| `@Gokai catch me up on the last week` | Earlier originals in this group and thread, within a rolling UTC week. |
| `@Gokai what did we decide in the last 80 messages?` | Up to 80 eligible originals. The answer must be supported by them. |
| `@Gokai write a haiku about rain` | The request alone. No archive or notes. |
| `@Gokai remember that the sample release is Friday` | Only a verbatim excerpt of this addressed message. |
| `@Gokai what release day did I ask you to remember?` | Matching saved notes in this conversation. |
| `@Gokai forget “the sample release is Friday”` | Only the sender’s exact note. |
| `@Gokai` | Local help. No model or history call. |

There is one routing policy. New requests require a visible, whole `@handle` in the original message. An incidental name, a native ping of the shared account’s number, a quoted example or a slash command does not start a request. Unselected conversations, replayed events and bot echoes are ignored. A selected DM uses the same addressing rules as a group; an ordinary private message is not a request. A participant can use the platform’s **Reply** on a recent eligible answer or summary scope question without another ping. A pasted answer or copied signature doesn’t create a branch. Changing a note always needs an independent mention.

## Try it offline

Use Node.js 24+ and install from a Git checkout:

```sh
npm ci
npm run demo   # finite feed → fixture provider → reply to the request
npm run check  # typecheck, tests and build
```

The demo uses an in-memory feed and a deterministic model fixture. It needs no account or network connection.

To use the library in another ESM project, run `npm install <git-url>#<commit>` with the URL of your checkout and a pinned revision. npm’s `prepare` script builds the entry points and TypeScript declarations. A source build needs development dependencies; you can prune them afterward.

The npm package is now `chat-lasso`. When upgrading from `chat-summarizer`, change the package name in your dependency and imports; the subpaths are unchanged. Existing WhatsApp sessions and notes stay in their original state directory.

## Choose accounts and conversations

1. Link each account you want to use, **one at a time in a private terminal**:
   ```sh
   npm start -- --setup whatsapp
   npm start -- --setup telegram
   ```
   On WhatsApp, choose **Linked devices → Link a device**; for a pairing code instead of a QR, set `WHATSAPP_PAIRING_PHONE` for setup only. For Telegram, first set your application's `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`. Enter the phone number, login code and any requested 2FA or email verification privately. The **same Telegram user session** discovers dialogs, listens and replies. No bot token or second account.
2. Run **`npm start -- --list-chats`** with the listener stopped. Use **↑/↓**, **Space** to check/uncheck and **Enter** to continue. First select any number of drivers; then check the groups and DMs for **each**. Names are labels: check the adjacent native ID, especially when two chats have the same title. A group never grants its members' DMs. Telegram groups also require the exact permitted senders' numeric IDs. Baileys does not provide a complete DM directory: if a conversation isn't offered, use **Add an exact direct conversation** with its individual WhatsApp JID. Don't substitute a group, contact label or wildcard.
3. At the final screen press Enter to save; Esc or Ctrl+C before confirmation leaves the previous selections unchanged. To disable everything, clear the selections and type `NONE` when asked. No copying chat IDs to an allowlist file is needed. The private file `operator/listeners.json` under `CHAT_SUMMARIZER_STATE_DIR` (default `~/.chat-summarizer`) stores only driver/account bindings, exact chat grants and any sender restrictions, not titles or chat text. Keep this directory outside Git.
4. Set `AI_BOT_NAME` and configure the provider. The bundled Codex CLI requires `codex-cli 0.169.0` and defaults to `gpt-6-luna` with medium reasoning. Alternatively use `CHAT_PROVIDER_MODULE`. **`npm start` starts all selected, nonempty listeners together**. Each has its own reply receipts, queue and rate counter. A fatal driver error stops its siblings; Ctrl+C shuts them down together. For a connection without archiving, model calls or posts, use `CHAT_LISTEN_ONLY=1 npm start`. Setup, selection and passive mode need no model or bot name.

Only select chats whose participants consent to this use, including any external model processing. Stop the process before editing grants or changing accounts; restart to apply the new selection. Removing a grant stops future listening but does not erase existing history or notes. Both stock platforms mark native replies with `🤖 `; the marker itself never authenticates a reply. See the [Telegram setup and privacy notes](src/adapters/msgplatforms/telegram/README.md).

**Configuration precedence.** With no saved selection, `CHAT_DRIVER_MODULE` keeps its previous single-driver meaning (default: WhatsApp), and the native group allowlists `WHATSAPP_ALLOWED_CHATS` / `TELEGRAM_ALLOWED_GROUPS` still work. DMs are off in that mode. Once saved, the selections **replace**, rather than extend, both defaults and allowlists. No driver starts for a saved empty selection, even if an old environment grant is present. Invalid settings or an account mismatch do not fall back to broader access. `--setup` alone still selects the legacy/default driver; give a key to set up a particular account.

Register extra trusted local drivers by alias in the private environment, for example `CHAT_DRIVER_PLUGINS='{"office":"./office-driver.mjs"}'`. Registration makes a driver available to the checklist; it doesn't enable it. To participate, a plugin must implement `withSelection(selection)` and either `discoverChats` (typed groups and DMs) or `listChats` (groups only). Apply grants **before** storing, emitting, reading or replying; verify any account binding at connection time. Changing the registered module path requires reselecting it. Plugins without selection support can still run through the original single-driver interface when there are no saved choices.

A public handle and a provider with `planIntent` are required for an active listener. The handle is case-insensitive, starts with an ASCII letter, and may contain letters, digits and underscores (up to 32 characters). `MOOD` is optional: `diplomatic`, `friendly`, `playful`, `quirky`, `cynical` or `direct`. It changes prose, not evidence requirements.

## Usage limits

Each sender can start **20 bot requests per rolling five minutes**. The first excess request gets a local wait notice if it is still relevant; excess requests never reach the model. Repeated attempts stay silent, even when individual slots reopen. A new burst can trigger another notice only after five minutes without an over-limit attempt. This does not delay recovery: each accepted message frees one slot five minutes later. Bare-handle help is free. An accepted summary or answer can finish all its normal steps: there is no shared usage quota, mid-job cutoff or permanent ban.

Set `CHAT_RATE_USER_REQUESTS` to a positive integer (up to 10000), or pass `rateLimit: { userRequests }` to `runBot`. A verified sender has the same allowance across rooms and threads; drivers without authenticated identities use one separate anonymous allowance. This limits messages, not exact billed tokens. Each listener keeps its own counters in memory; restarting it resets the cooldowns.

## How routing works

```text
raw event → platform parser → UnifiedData → routeMessage → validated intent → selected operation
```

- [Message contract](src/core/message.ts): a `PlatformParser<RawResponse>` is a pure function yielding `UnifiedData | undefined`. Pass the original body in `text`. An adapter may also supply `textWithoutSelfMention` after authenticating a native mention; it cannot use that field to invent a public address. Native SDK objects, credentials and quote receipts stay in the adapter. A channel with no threads uses its channel ID as its thread.
- [Router](src/core/routing.ts): `routeMessage(message, publicName, target?)` decides help, independently addressed request, confirmed-branch candidate or silence. It doesn’t import a driver, SDK, database, model or environment configuration. [runBot](src/core/bot.ts) binds any candidate to the actual room/thread/native reply and rechecks delivery before doing work.
- Core internals are grouped by responsibility: `ports/` defines driver/provider capabilities, `runtime/` runs admitted jobs and manages queues and rate limits, `conversation/` handles history and dialogue, and `evidence/` / `summary/` own their domain operations. [`i18n/locales/`](src/core/i18n/locales/) keeps the full UI copy together for each of English, Turkish, Swedish and Spanish. The catalog also preserves shorter grounded-answer translations and neutral fallbacks.
- [Intent contract](src/core/interaction/intent.ts): for a fresh request the model sees only `{ utterance }` and proposes an intent. The core validates the arguments and selects a defined operation or a clarification. While a summary is waiting for its scope, a literal count, duration or ISO date needs no model call. For other phrasing the interpreter also receives the name of the missing argument, not the transcript. Its reply can only fill that argument; it cannot switch operations. Unknown operations, malformed windows and out-of-range note slots do not grant any other operation.
- [Composition](src/index.ts): messaging and model providers are selected independently. [WhatsApp](src/adapters/msgplatforms/whatsapp/) is the default driver; [Telegram](src/adapters/msgplatforms/telegram/README.md) is opt-in. Both use the same root dependency installation and test suite. A new platform supplies its own parser and I/O functions, not its own routing policy.

### Write a platform or model plugin

Use `makeChatDriver` from `chat-lasso/core/driver`. Give it an explicit allowlist, `subscribe`, a pure `normalize(raw)` projection and a pair of history/delivery functions. The helper supplies channel defaults, validates events and binds effectful operations to the admitted native request. Choose `history: {kind:"platform", read}` for a scoped history API, `{kind:"observed"}` for bounded in-memory history or `{kind:"none"}`. Choose native reply or text delivery independently. A native delivery may declare `providesReplyIds: true` only when it reliably reports outgoing IDs; this changes clarification wording only and never authenticates an incoming reply. Report the actual outgoing native ID to support continuations. A platform history reader must apply the original request cutoff, inclusive `query.since` and exclusive `query.until` (when present) **before** limiting eligible rows; the core cannot recover older rows that a plugin skipped. For notes, project an authenticated platform/account namespace and author; omit the capability if your client cannot establish that identity. Never use a nickname.

[examples/feed.ts](examples/feed.ts) shows the whole contract on three synthetic events: parse, read observed history and reply to the original event. A custom low-level `ChatDriver` can be passed directly to `runBot(driver, provider, {botName})`. It is responsible for filtering unlisted groups and DMs **before** storing or emitting them.

For a model plugin, import `makeModelProvider` from `chat-lasso/core/model`. Its `generateText` function handles structured summary, merge, selection, answer and verification requests. Use `generateIntentText` to implement `planIntent` and `pickMemories`; the latter returns 1-based slots, not generated note text. Additional model hooks cover standalone chat, checked follow-ups, synthesis of large windows and topic descriptions. Only functions invoked by the host perform effects; generated text is never executed. The [Codex adapter](src/adapters/llms/codex.ts) validates the CLI release, bundled model and tool-free profile before forwarding input and has no unrestricted retry. Plugins run with the operator’s privileges: only load code you trust.

From the checkout, try independent plugins with no accounts:

```sh
AI_BOT_NAME=Gokai CHAT_DRIVER_MODULE=./examples/feed.ts \
  CHAT_PROVIDER_MODULE=./examples/fixture-model.ts node --import tsx src/index.ts
```

## History, notes and privacy

A conversation summary needs a count, a rolling duration or a UTC date range. An unscoped summary asks how far back before reading history; unused text from the planner cannot provide that scope. On WhatsApp, which reserves outgoing reply IDs, the Turkish whole-scope prompt is `Tabii. Ne kadar geriye gideyim? Mesela “son iki gün” ya da “son 50 mesaj” diyebilirsin.` If you ask `@Gokai summarize from 2025-03-01`, the bot asks for the last date. Use **Reply** on that question and answer `2025-03-03` to include March 1, 2 and 3. A complete yearless date pair such as `1 dec to 3 dec` is resolved in the original request’s UTC year; future, reversed and invalid dates are rejected rather than moved to another year. Messages after the original request are never added while you clarify. An ordinary message in the group does not answer the prompt. If the platform cannot report a native reply ID, send a new request with the whole scope, such as `@Gokai summarize the last 80 messages`.

Counts apply to earlier eligible originals in the same selected conversation and thread. Calendar ranges start at midnight UTC and stop before midnight after the last day, or at the original request if it comes first. Rolling months and years use UTC calendar arithmetic. Grounded questions without a window still default to 50 (or the configured ceiling if smaller); a native follow-up may inherit its earlier scope. Counts and time windows support up to 20,000 eligible messages; `CHAT_MAX_TIME_MESSAGES` can lower the time-window ceiling. The WhatsApp adapter follows correlated native history pages; duplicates or nontext messages may advance the cursor without becoming evidence. A linked device cannot guarantee a complete export. Unavailable history is not proof something didn’t happen.

Gokai asks the writer to tell someone who missed the chat what people discussed and how it developed, in one short paragraph. The paragraph comes first; the message count, time range when relevant, and any truncation notice follow. The stock writer puts the paragraph in the single `events` entry and leaves `participants` and `discussions` empty. Plugins can still return the broader structured `Summary`. If a draft has no usable content, Gokai asks for one correction using the same input, budget permitting. If the writer still cannot supply a summary, Gokai says so rather than posting quotations in its place.

A fresh chat does not read the archive. A history question searches originals; a long window may need disjoint, checked batches. Asking for a recipe or a draft can produce something new, but claims about a member must have a basis in the selected messages. Checks and citations can still be wrong. Actual native replies (up to 128 targets, 30 minutes, forgotten at restart) can refer to an earlier draft or search. An unscoped continuation retains the original cutoff; a newly requested search window ends at the new request. For a fresh chat, send a new mention without quoting a prior answer. Chat-grounded replies use the majority language of eligible originals; standalone answers use the question’s language, with `CHAT_DEFAULT_LANGUAGE` as fallback. Direct inquiries about the bot’s model or provider are ignored.

Notes are **shared in one account, conversation and thread**, not personal storage. Up to 16 notes of 1–240 characters fit per scope. Duplicate adds by the same author are idempotent; full stores don’t evict older notes. Only the authenticated author can remove an exact match. If two native identities can’t be linked by trusted platform metadata, the bot won’t guess. On recall, that scope’s note texts go to the selector and only validated stored text is shown.

`npm start -- --session-info` checks the local WhatsApp auth path and credential-file presence without connecting. The default profile is `~/.chat-summarizer/account-default/`; set `CHAT_SUMMARIZER_STATE_DIR` to change the parent. Persist the entire auth directory. Active collection stores a SQLite history database per linked identity, including outgoing receipts. Stock-account notes are separate, in `memory/memory.sqlite` under the state parent, created on first use. Registered plugins with saved selections have their own stores under `memory/plugins/`. Both stores are private local files, **not encrypted at rest**. A real model receives the material needed for its operation, so do not save secrets. Keep state and backups out of Git.

To erase history, stop the bot and remove the relevant `history-*.sqlite` and its sidecars (this also erases replay receipts). Removing the dedicated `memory/` directory clears all accounts’ notes. For a revoked link, move the old auth directory aside and set up again. Do not start a second listener on the same account.

For an authorized, already-saved single-group NDJSON capture, `npm run --silent replay:capture -- /private/path/messages.ndjson` decodes it locally. It masks text, names, IDs and timestamps before the in-process fixture sees them. Archived requests are never dispatched as live. The command prints counts only; it does not fetch missing history or verify a hosted model’s answer quality.
