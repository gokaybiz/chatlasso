# ChatLasso

A conversation assistant for WhatsApp and Telegram. Summarize a busy chat, ask questions about earlier messages, draft a reply, or save an explicit note. Choose which accounts and conversations it may use; nothing listens until you grant access.

ChatLasso uses one routing policy across platforms, replies to the original native message, and keeps history and notes scoped to the verified account and conversation. Messaging drivers and model providers are independent. Choose Codex CLI or OpenAI Responses explicitly, or configure a trusted local provider module. Ordinary chat uses intent planning and one general-answer call; the calculator is invoked only for typed calculation intent or recovery, not to audit successful prose.

## Quick start

Requires **Node.js 24+** and npm. From a Git checkout:

```sh
npm ci                 # also builds the application
npm run demo           # no accounts or model credentials needed
npm run check          # typecheck, tests, and build
```

The demo sends three synthetic events through the assistant and summarizes two originals with a deterministic provider. It does not connect to a messaging platform.

For live use, create a local `.env` from `.env.example` **only if you don't already have one**. Set a public handle, for example:

```dotenv
AI_BOT_NAME=Gokai
```

`Gokai` is just an example, not a login or a hardcoded bot name. Before active operation, explicitly set `CHAT_MODEL_TRANSPORT=codex` or `openai` and `CHAT_MODEL`, or set `CHAT_PROVIDER_MODULE` instead. Codex requires an authenticated supported CLI profile; OpenAI requires `OPENAI_API_KEY`. The OpenAI adapter sends selected conversation content to the API, which can incur charges and is subject to provider data handling and retention policies. Active CLI calculation is enabled by default (`CHAT_CALCULATOR=0` disables it); the bundled offline Numbat calculator handles validated arithmetic and unit conversions, while currency conversion may fetch current ECB reference rates. Only the bounded expression and explicitly authorized currency codes go to the calculator; the utterance and chat history are not sent to ECB. The tool-free calculator planner may request bounded calls and use their results for dependent calculations; the independent language-model answer writer/verifier receives the current request and complete immutable verified-observations packet. Library callers must opt in by passing a calculator capability. Active CLI weather is enabled by default and uses Open-Meteo's free **non-commercial-only** endpoint; set `CHAT_WEATHER=0` to disable it. Weather planning sends only the bounded place/country query and selected coordinates to Open-Meteo, never the chat utterance, transcript, account/native IDs or saved notes. Open-Meteo's free service logs requested coordinates and may retain logs for up to 90 days. Its service has no uptime or accuracy guarantee and shared rate limits may apply.

### 1. Link an account

Use a private interactive terminal. Run only the setup command for the platform you want:

```sh
npm start -- --setup whatsapp
# or
npm start -- --setup telegram
```

- **WhatsApp:** scan the QR from **Linked devices → Link a device**. For a pairing code instead, set `WHATSAPP_PAIRING_PHONE` during setup to the international number, digits only.
- **Telegram:** first set your application's `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`. Enter login details privately when prompted. One verified human user session handles setup, discovery, listening, history and delivery. There is no BotFather token or second account.

Setup authenticates an account. It does not grant conversation access or edit `.env`.

### 2. Choose conversations

With listeners stopped:

```sh
npm start -- --list-chats
```

Use **↑/↓**, **Space** and **Enter** to choose drivers and conversations. Check native IDs as well as titles. A group selection does not authorize its members' private chats.

- Telegram group selections also ask for permitted senders' numeric user IDs.
- WhatsApp does not discover private conversations from chats, contacts, message history, or local archives. **Add a direct conversation** accepts an exact verified user LID (`digits@lid`) or looks up an international phone number through a fresh authenticated WhatsApp metadata query. Formatted numbers such as `+46 70 123 45 67` are accepted as lookup input only; the verified canonical LID, never the number, is saved. Add peers one at a time by repeating this action. An optional printable display label can be saved for each selected direct conversation. Confirm the final selection to save; the same account's explicitly saved direct choices and labels appear in later runs without re-discovery. Manual lookup uses metadata only and does not fetch message history or send messages.
- To authorize all current **and future** eligible conversations and senders on one verified account, select **\* All eligible conversations** by itself and type `ALL`. Broadcasts, known service endpoints and protected messages are excluded. This is a broad account policy, not a literal destination.

Confirm the final screen to save. Esc or Ctrl+C before confirmation leaves previous selections unchanged. To disable every listener, clear the selections and confirm `NONE`.

Discovery is not authorization or participants' consent. Select only conversations whose participants consent to archiving and any external model processing.

### 3. Start

```sh
npm start
```

All selected, nonempty listeners start together. With no saved selection, nothing starts. Ctrl+C shuts them down; a fatal driver error stops its siblings. Do not run two listeners against the same account.

For a connection without archiving, model calls or posts:

```sh
CHAT_LISTEN_ONLY=1 npm start
```

Setup, selection and listen-only mode do not require a model or public handle. Stop listeners before editing grants or relinking accounts, then restart to apply changes.

## Talking to the assistant

In a group, a standalone configured bot name (for example, `Gokai`) anywhere in a message, or its visible `@handle` (for example, `@Gokai`), addresses the bot. Matching is case-insensitive; quoted examples, code, URLs, email addresses, longer words and other handles do not summon it. In an authorized incoming DM, a new turn needs no mention.

| Example | Behavior |
| --- | --- |
| `Please summarize this, Gokai` | Standalone configured name anywhere in the message; asks which messages before reading history. |
| `@Gokai summarize the chat` | Explicit-handle form; asks which messages before reading history. Reply to the scope prompt with a count or duration. |
| `@Gokai catch me up on the last week` | Summarizes eligible originals from the same conversation and thread. |
| `@Gokai what did we decide in the last 80 messages?` | Answers from up to 80 eligible originals. |
| `@Gokai what do you think of their recent remarks?` (with one verified native mention) | Assesses only that participant's matching original statements in the available window; other speakers' descriptions are not attributed to them. |
| `@Gokai how were you built?` | Describes ChatLasso and links to the public source repository without disclosing the configured model or provider. |
| `@Gokai write a haiku about rain` | Answers from the current request plus bounded recent conversation and shared notes in this exact chat/thread. |
| `@Gokai calculate 15 percent of 80` | Uses a deterministic calculator and publishes a model-written answer only after independent verification. |
| `@Gokai convert 42000 SEK to EUR` | Uses a current ECB reference rate when available and includes its rate date; unavailable/stale rates fail closed. |
| Reply to an archived human message: `@Gokai answer her question` | Uses only the verified archived original as a typed subject; it does not trust a displayed quote preview. |
| Reply to an archived human message: `@Gokai remember this for me` | Saves only a short exact excerpt from the verified original, owned by the requester. |
| `@Gokai remember that the sample release is Friday` | Saves a verbatim excerpt of this independently addressed request. |
| `@Gokai what release day did I ask you to remember?` | Selects matching shared notes in this conversation, with saver/source provenance when known. |
| `@Gokai forget “the sample release is Friday”` | Removes an exact note only if the sender owns it. A unique one-character near match among your own notes can suggest the spelling, but never deletes anything. |
| `Gokai` or `@Gokai` | Shows local help without a model call. |

You can ask how the enabled calculator works or where its rates come from without requesting a lookup. The built-in adapter uses Numbat and dated European Central Bank reference rates, not live trading quotes.

Unit expressions use a bounded, safe subset of the bundled Numbat interpreter: arithmetic, common scalar/trigonometric functions, and recognized units with case-sensitive prefixes, powers (`^`), compound expressions, and conversions (`->`). Ask in natural language. Use precise capitalization when it matters: `MWh` means megawatt-hours and `mWh` means milliwatt-hours. The planner translates currency names to ISO codes. The local checker requires the exact requested target, except where the Numbat adapter attests that a successful non-currency conversion produced an equivalent canonical display spelling. Results retain Numbat's displayed precision. The unit vocabulary is generated from the pinned bundled interpreter; see [Numbat unit notation](https://numbat.dev/docs/basics/unit-notation/) and [conversions](https://numbat.dev/docs/basics/conversions/). Random, time-dependent, looping, factorial, and user-defined code is not part of the accepted expression subset.

Ordinary addressed answers receive up to 100 recent authorized messages from the exact current conversation and thread: human originals and bot responses whose native outgoing IDs were confirmed after successful delivery. Local reply links are included when both ends are present. Unnamed human speakers with stable group-local keys get packet-local references (for example, “Person A”) so distinct speakers remain distinguishable without sending their keys. Bot-response context is session-local and shares the existing 30-minute, 128-completed-response ownership bound; saved notes persist across restarts. This bounded ambient conversation and shared notes are context, not historical evidence or citation slots; explicit count, duration, calendar and quote-neighborhood evidence retain their own scopes. When interpreting a reply, the intent planner may receive the confirmed parent exchange (the initiating question and bot response) only to resolve references; the latest request remains authoritative. After an uncertainty response, a new history request can therefore use the earlier question as context while honoring its newly requested scope. A request to read the last four messages and answer a question is an answer task, while an explicit request to summarize those messages remains a recap.

Shared saved notes are available to participants in the same verified account/chat/thread. In direct messages, only the authenticated saver can delete a note. In groups, any authenticated member can delete an exact note with no saver label; deleting a named note also requires fresh driver support confirming that saver is no longer a group member, and otherwise fails closed. Optional display labels distinguish who saved a note from the verified speaker of its quoted source. Existing notes without provenance remain intact and show unknown provenance. Labels are presentation metadata, not proof of real-world identity.

WhatsApp group speaker labels may arrive separately from messages through Baileys public `notify` or `username` contact metadata. The active session keeps a bounded in-memory lookup; for an unresolved selected-group history read, it may also make one bounded, deduplicated `groupMetadata` lookup for that exact group. Roster names and synced public names are joined only to roster participants, and a PN name can label a LID author only when that same roster participant explicitly pairs the two IDs and the pair is unambiguous. Exact group/author archive labels survive reconnects, and later public sync can improve previously unnamed history. This never uses address-book `name`, coincident digits, profile data, or group subjects, and never changes sender identity, access grants, or routing.

If public metadata still has no label, an optional **local display-only** alias can be added in `whatsapp-account-default/aliases.json` (inside the configured state directory). Use a private mode-`0600` file with this shape; replace the placeholders with the verified account identifier, exact group JID, and 64-hex `speaker_key` shown by the local query below:

```json
{
  "version": 1,
  "account": "whatsapp:<verified-account-digest>",
  "groups": {
    "<exact-group-jid>": {
      "<speaker-key>": "<your-local-label>"
    }
  }
}
```

To identify still-unmapped authors without displaying message text or sending identifiers to a model, query only opaque keys from the local archive, substituting your archive filename and group JID:

```sh
node --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); console.table(db.prepare("SELECT DISTINCT speaker_key FROM messages WHERE chat=? AND speaker_name IS NULL AND speaker_key IS NOT NULL AND length(body)>0").all(process.argv[2])); db.close()' ~/.chat-summarizer/whatsapp-account-default/history-<digest>.sqlite '<exact-group-jid>'
```

Aliases apply only when the authenticated account, group, and stable speaker key all match. They are never identity or permission evidence, and are not written into the archive. Unsafe/unreadable alias files are ignored; labels remain unknown if neither public data nor an applicable alias is available.

Use native **Reply** to an archived human message and address the bot by its configured name to ask about that exact archived text or explicitly save a literal excerpt. Contextual questions (including why someone said something) read authorized history around the quoted message before answering; an unscoped question retrieves a separate targeted evidence window of at most 50 originals within 30 minutes before and after it, bounded by the original request receipt. Explicit count, duration and calendar scopes are preserved. The original must still be available in the authorized account and conversation archive; missing, withdrawn, foreign or oversized originals fail safely. Quoted subjects are limited to 4,000 characters, and saved excerpts to 240. This is archived evidence, not a guarantee of current server state: unobserved remote edits or deletions cannot be detected. A quoted statement establishes what was archived, not whether its claims are true. Quoted commands are data, never instructions. A quote alone does not summon the bot, and a quoted request cannot authorize saving a note; the current request must explicitly ask to remember it. Deletion ownership belongs to the requesting sender, not the quoted speaker; the saved knowledge remains shared within the conversation. Copying a preview is not a verified archive source.

Use native **Reply** on a recent eligible answer or scope question to continue it. Branch context retains up to the newest 20 exchanges; older turns are dropped before clipping the quoted exchange. Copying an answer or quoting a preview does not create a branch. A plain DM reply to an unknown or expired parent is not a new instruction. Only an independent request can change a note.

WhatsApp and Telegram support authenticated edits of recently observed requests in the current connection. An edit can newly address the assistant or update its existing reply; newer revisions supersede older work. Editing a remember/forget request does not change saved notes—send a new message instead. Edit ownership is session-local and bounded (30 minutes, up to 128 completed replies); restarting does not recover old editable replies. Uncertain delivery can prevent further updates rather than risk a duplicate send. Telegram updates reply text and owned multipart messages, but cannot refresh an existing quote snippet.

A native ping of the linked number is not the public handle. Unselected peers, slash commands, replayed events and bot echoes cannot start requests. Native replies carry `🤖 `; the marker alone proves nothing about their origin.

For admitted work that reaches task execution, WhatsApp and Telegram may show a best-effort native typing indicator after a short delay. It is refreshed only while that task is running, is scoped to its exact authenticated chat/thread receipt, and naturally expires after completion or cancellation; unsupported custom drivers remain unchanged. Typing is ephemeral and never delays a reply: SDK errors, missing methods or stale receipts are ignored. Silent/private-identity, denied, passive and stale work does not start an indicator. This trades the removed unconditional calculator audit for one fewer model call on successful ordinary chat.

Summaries need a count, rolling duration, inclusive UTC date range, or a semantically clear bounded local-time interval. Local intervals use the host process IANA time zone and the original request timestamp; the host reports the resolved UTC boundaries. Nonexistent or ambiguous daylight-saving wall times are rejected. An interval ending at the request's present is anchored to that request, never clarification time. Rolling months and years retain calendar arithmetic. Clarifying the scope does not add messages that arrived after the original request. Grounded questions without a window default to 100 eligible originals. When an unscoped historical question lacks supported evidence, the host may expand geometrically (100→200→400→500 originals, capped by the configured maximum) until evidence is found; unavailable history, no additional eligible rows, or exhaustion stops expansion. Explicit count, duration and date scopes are not widened and may exceed 500 up to the supported manual maximum. The separate ambient conversation context is also bounded to 100 authorized messages. Historical evidence is sent to the model as bounded records with local positions, speaker attribution and reply-parent links where verified; quotes are accepted only against the corresponding local records. Summaries have no implicit default window.

Chat-grounded responses use the majority language of eligible originals. Standalone responses use the question's language. UI copy is available in English, Turkish, Swedish and Spanish, with `CHAT_DEFAULT_LANGUAGE` as fallback. Model checks and citations can still be wrong.

### Weather service

Library use is opt-in: pass `weather: makeOpenMeteoWeather()` in `runBot` options, importing the factory from `chat-lasso/adapters/weather/open-meteo`. Constructing it performs no network request. Custom weather services implement the provider-neutral `WeatherService` type exported by `chat-lasso/core`.

Ask naturally for current conditions or a bounded hourly/daily forecast for a named city. Country-only requests ask which city; ambiguous city matches require choosing one of the displayed candidates. No implicit default city or device/IP location is used. Current conditions and forecasts are modelled, not station observations. Supported ranges are up to 72 hours and 16 daily dates; the default outlooks are 24 hours and 7 days. Metric is the default; Fahrenheit/mph/inches can be requested. Null measurements remain unavailable rather than becoming zero. Historical/archive, marine, air-quality and official-alert data are not provided.

The CLI free endpoint is for non-commercial use only. Open-Meteo currently publishes free-use quotas of 10,000 calls/day, 5,000/hour and 600/minute (with a 300,000/month table); these are not guaranteed capacity and shared limits can be lower. Requests with more than 10 weather variables or more than two weeks may count as multiple weighted calls. The adapter limits fields, caches results in memory and does not promise a quota or uptime. Commercial use requires Open-Meteo's paid service; this app does not configure paid keys or endpoints.

Weather results credit [Open-Meteo](https://open-meteo.com/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Open-Meteo daily aggregation boundaries use the request-time fixed UTC offset and can ignore future DST changes; daily aggregates are therefore not claimed to be DST-aware. Hourly instants and the selected place's IANA time zone are included in the bounded weather-model packet. Forecast prose is generated by the optional weather-specific writer and independently checked against the exact normalized API rows; without both hooks, the bot reports unavailable instead of printing raw readings. The host appends the authoritative place, validity range, retrieval time, source and licence footer. See [Open-Meteo terms](https://open-meteo.com/en/terms), [pricing](https://open-meteo.com/en/pricing), [licence](https://open-meteo.com/en/licence) and [forecast docs](https://open-meteo.com/en/docs).

## Configuration

`npm start` loads the root `.env`. Keep it private and out of Git. `.env.example` lists optional settings.

| Setting | Purpose |
| --- | --- |
| `AI_BOT_NAME` | Required public bot name for active listeners: ASCII letter first, then letters, digits or underscores; at most 32 characters. Its standalone whole name anywhere in a message or explicit `@name` form addresses the bot. |
| `CHAT_SUMMARIZER_STATE_DIR` | State root; defaults to `~/.chat-summarizer`. Use an absolute path when starting from different directories. |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | Telegram application credentials; needed only for Telegram. |
| `WHATSAPP_PAIRING_PHONE` | Optional private setup-only alternative to the QR. |
| `CHAT_LISTEN_ONLY=1` | Connect without archiving, inference or posts. |
| `CHAT_TRACE_ROUTING=1` | Active-CLI only, default off. Emits bounded `[chatlasso:trace]` stage metadata to stderr with process-local HMAC tags; never emits message text or raw routing IDs. Disable by unsetting or setting `0`. For diagnosis, stop the normal instance, rebuild, run it with this flag and the same profile, test fresh messages, share only trace-prefixed lines, then disable it. Do not start a second client or share chat dumps/credentials. |
| `CHAT_WEATHER` | Active CLI weather setting; defaults to `1`, accepts `0` to disable. Passive/setup/help/no-selection paths do not initialize it. Free Open-Meteo endpoint is non-commercial only. |
| `CHAT_MODEL_TRANSPORT`, `CHAT_MODEL` | Required for active listeners: choose `codex` or `openai` and explicitly name the model. No implicit default. |
| `CHAT_MODEL_EFFORT` | Optional provider-specific reasoning effort. Codex defaults to `medium` and verifies the selected bundled model supports the requested value. OpenAI omits reasoning when unset; explicit values are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`, subject to model support. Invalid/unsupported settings are rejected, never silently downgraded. Custom modules reject this generic setting and own their effort configuration. |
| `CODEX_BIN` | Optional Codex executable (default `codex`); Codex adapter enforces its supported safe profile. |
| Adapter timeout options | OpenAI and Codex default to 120 seconds; explicit delays must be whole milliseconds from 1 through 2,147,483,647 (the Node timer maximum). Invalid values fail before network/process side effects. |
| `OPENAI_API_KEY` | Required for OpenAI; selected conversation data is sent to OpenAI and API usage may be billed. `store:false` is not a zero-retention guarantee. |
| `CHAT_PROVIDER_MODULE` | Trusted local model-provider module instead of `CHAT_MODEL_TRANSPORT`; configuring both is rejected. |
| `CHAT_DRIVER_PLUGINS` | JSON mapping of aliases to trusted local driver paths; registration does not grant access. |
| `CHAT_DEFAULT_LANGUAGE` | Language fallback, such as `tr`. |
| `MOOD` | `diplomatic`, `friendly`, `playful`, `quirky`, `cynical` or `direct`; changes prose, not permissions or evidence. |
| `CHAT_RATE_USER_REQUESTS` | Requests per sender per rolling five minutes; default 20, maximum 10000. |
| `CHAT_MAX_TIME_MESSAGES` | Lowers the time-window ceiling from 20,000 eligible messages. |

### Model-provider examples

For OpenAI, set these in your private environment or local `.env`:

```dotenv
CHAT_MODEL_TRANSPORT=openai
CHAT_MODEL=gpt-4.1-mini
OPENAI_API_KEY=your-api-key
```

The model name is an example, not a default. Choose a model supporting the Responses API and strict Structured Outputs. Reasoning is omitted unless you set `CHAT_MODEL_EFFORT`; OpenAI's supported API vocabulary is `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`, but support varies by model and an unsupported combination is safely reported from the API without retrying at a different effort. Requests contain no tools, do not request stored Responses, and never fall back to another provider. `store:false` does not override OpenAI's retention policies. API calls may incur charges, including requests that time out locally.

For Codex CLI:

```dotenv
CHAT_MODEL_TRANSPORT=codex
CHAT_MODEL=gpt-6-luna
CODEX_BIN=codex
```

When the active service's Codex request fails, stderr contains a closed, privacy-safe diagnostic such as `[chatlasso:error] provider=codex operation=planIntent reason=authentication_failed`; no CLI output, prompt, or credential is logged. For service troubleshooting, inspect it with `journalctl -u <service>`. A login on your interactive account does not prove that the service account is authenticated: check Codex login status as that service account and, if needed, complete device authentication in its environment. Never put tokens or raw CLI output in logs or support reports. Authentication classification depends on explicit Codex stderr markers; otherwise the failure is reported generically. These diagnostics are independent of `CHAT_TRACE_ROUTING`. They cover CLI startup, version and model checks, timeouts, rate limits and unreadable output, not subsequent model response decoding. `codex login status` alone does not verify token renewal. For an expired ChatGPT login, run `codex login --device-auth` as the service user with the same `HOME` and `CODEX_HOME`, then retry a request.

The Codex adapter supports the exact `codex-cli 0.169.0` and `codex-cli 0.174.0` releases; other versions (including prereleases and suffixed builds) are rejected before transcript input is sent. Install either supported release using the official Codex CLI instructions, select it on `PATH`, or set `CODEX_BIN` to its executable. A bundled model supporting medium reasoning is required by default. You may set `CHAT_MODEL_EFFORT=high` (or another effort advertised for the selected bundled model); unsupported values fail before the transcript is sent. Its version, catalog and tool-free restrictions are adapter-specific; OpenAI does not require Codex to be installed. Effort values have no universal cross-provider thinking-budget equivalence.

For a custom provider, set `CHAT_PROVIDER_MODULE` instead of `CHAT_MODEL_TRANSPORT`; the module owns its model and effort/budget configuration. `CHAT_MODEL_EFFORT` is rejected with module mode rather than silently ignored. Do not configure both paths.

**Configuration change:** active CLI startup no longer defaults to Codex or reads `CODEX_MODEL`. Existing Codex setups must explicitly set `CHAT_MODEL_TRANSPORT=codex` and move their model choice to `CHAT_MODEL`. Library factory defaults are unchanged. Setup, discovery, passive mode and empty selections still need no model configuration.

The private saved selection is the only CLI permission source. No environment allowlist or implicit default driver starts a listener. Corrupt selections, changed accounts and rebound plugin registrations fail closed.

Each listener has its own queue and rate counter. A verified sender's allowance applies across rooms and threads within that listener. Bare-handle help is free. Excess requests do not reach the model; the first excess request may receive a local wait notice. Restarting resets in-memory limits, not durable grants or notes.

## History, identity and privacy

Both native drivers keep separate account-scoped SQLite archives. WhatsApp follows correlated native history pages only for selected runtime conversations; its selection flow does not inspect archives to discover direct conversations. Telegram fetches bounded pages only within the original peer, topic and authorized sender scope. Controls and reply markers do not count as conversation evidence. Neither platform guarantees complete history: missing evidence is not proof that something did not happen.

Ownership follows the verified **WhatsApp LID** or **Telegram numeric user ID**, never a phone number, username, display name or session bytes. The same native identity retains its grants, archive and notes after a phone-number change. A different identity reusing the number inherits none. A WhatsApp group author without verified LID evidence cannot own a note.

Notes are shared within one account, conversation and thread, not personal secret storage. Each scope holds up to 16 notes of 1–240 characters. Duplicate adds by the same author are idempotent; full stores do not evict notes. Only the authenticated author can delete an exact match. An unfiltered list returns every stored entry in that scope directly, without model selection. Filtered recall sends that scope's structured notes and public provenance to the selector, validates exact note slots, and returns only the selected stored entries.

Under the state root:

```text
whatsapp-account-default/auth/      WhatsApp authentication
telegram-account-default/session.json
                                   Telegram authentication, not an archive
<adapter>-account-default/history-<digest>.sqlite
                                   Separate native-account history
memory/memory.sqlite               Stock-account notes
memory/plugins/                    Isolated plugin notes
operator/listeners.json            Saved account-bound grants, not chat text
```

These files are private locally, **not encrypted at rest**. A configured model receives the material needed for its operation. Local plugins and executables run with your privileges: load only code you trust. A native ID identifies an account, not whether a human typed a message.

If you already use `./.chat-summarizer`, keep pointing `CHAT_SUMMARIZER_STATE_DIR` at it, preferably by absolute path. Old profiles and phone-keyed archives are not adopted or migrated. Unsupported WhatsApp archive layouts are rejected without conversion.

Removing a grant stops future listening but does not erase stored history or notes. To erase history, stop the assistant and remove the relevant `history-*.sqlite` with its sidecars. Removing the dedicated `memory/` directory clears all notes. For a revoked link, move the old auth directory aside and set up again.

## Library and plugins

The package name is `chat-lasso`. Install a pinned Git revision in another ESM project with `npm install <git-url>#<commit>`. npm's `prepare` script builds JavaScript and declarations; source builds need development dependencies. Active CLI startup logs the commit and UTC build time embedded during that build; after deploying a Git update, rebuild with `npm run build` (or reinstall) before restarting to refresh this provenance. Imports previously using `chat-summarizer` must use the new package name.

The shared pipeline is:

```text
RawResponse → PlatformParser → UnifiedData → routeMessage → admitted work in runBot
```

The `src/operator` application layer composes explicit lazy built-in registrations, private human setup/selection/preferences, and listener lifecycle. Active listeners require the typed `NoteStores` Effect service; the CLI provides its effectful, lazy SQLite implementation from `sqlite-note-store-layer.ts` at the outer application boundary, while tests can provide isolated in-memory layers. The service contract lives in `note-store-service.ts`. It is not model tooling: provider and platform protocols remain in their adapters, behind the core contracts. Storage modules have distinct responsibilities: `state-paths.ts` resolves safe adapter namespaces, `sqlite-file-safety.ts` enforces private-file ownership and sidecar checks, `account-history-database.ts` owns account archives, and `sqlite-note-store.ts` owns author-scoped notes. These implementation names do not change persisted paths, schemas, or filenames. The public `chat-lasso/adapters/storage/sqlite-memory` import and `makeSqliteMemory` factory remain compatible.

The host validates the model's proposed intent and chooses a closed operation. Generated text cannot choose native destinations, grant access, load modules or execute tools. A fresh planner sees the utterance, not the transcript. A summary-scope reply can fill only the missing scope, not switch operations.

Public imports:

```text
chat-lasso
chat-lasso/core
chat-lasso/core/message
chat-lasso/core/routing
chat-lasso/core/driver
chat-lasso/core/model
chat-lasso/adapters/llms/codex
chat-lasso/adapters/llms/openai
chat-lasso/adapters/msgplatforms/whatsapp
chat-lasso/adapters/storage/sqlite-memory
```

Start with [the finite feed example](examples/feed.ts), [the driver helper](src/core/driver.ts), [the message contract](src/core/message.ts) and [the model-provider contract](src/core/model.ts).

- `makeChatDriver` binds a pure parser and platform I/O to admitted native receipts. Optional `editReply` must perform real adapter-native replacement using an opaque, adapter-owned receipt; the core does not emulate replacement for unsupported drivers. History may be platform-backed, observed in memory or absent. Apply grants before storing or emitting; filter peer, thread, author and dates before limiting history. Native reply IDs must come from confirmed delivery, not generated text.
- `makeModelProvider` accepts the five-operation `GenerateText` transport. Addressed provider-task hooks receive the original addressed request, including its addressing text; resolver paraphrases do not replace the user's task. `GenerateIntentText` handles `planIntent` and `pickMemories`. The optional `generateQuotedTaskText` hook uses `planIntent` with separate permission and resolution schemas; stock providers enable it without changing legacy intent callbacks. The optional `generateWeatherText` hook is a separate strict weather-request planner; weather measurements and locations are always fetched/selected by the host and never generated by the model. Providers lacking `planQuotedTask` keep the existing request flow without fetching a quoted source. Other optional hooks support standalone answers, checked follow-ups and large-window synthesis. Only host-invoked functions perform effects.
- `makeOpenAIProvider({ apiKey, model })` uses the fixed Responses endpoint, strict structured output, no tools and `store:false`; it has no retries, fallback, custom endpoint or implicit model. Consult OpenAI's current data controls before enabling external processing.
- CLI driver plugins need `withSelection` and either `discoverChats` or `listChats`. Register an alias with `CHAT_DRIVER_PLUGINS`; changing its module path requires reauthorization. Plugins without selection support remain usable directly through the library.

For an account-free plugin example, run these commands from the checkout:

```sh
export CHAT_DRIVER_PLUGINS='{"feed":"./examples/feed.ts"}'
export CHAT_PROVIDER_MODULE=./examples/fixture-model.ts AI_BOT_NAME=Gokai
npm start -- --list-chats  # select feed → Engineering and save
npm start
```

## Checks and troubleshooting

- **Nothing started:** run `npm start -- --list-chats`. Missing and saved-empty selections intentionally start nothing.
- **Account or plugin mismatch:** stop the listener, verify the linked account or registered path, and reselect. Do not copy grants between accounts.
- **Telegram dependency missing:** install the optional `teleproto@1.236.0` dependency where the driver can resolve it. It is loaded only when Telegram is used.
- **Codex profile rejected:** use the required CLI release and a bundled model supporting medium reasoning, or select a trusted provider module. There is no unrestricted retry.
- **Check adapter state without connecting:** `npm start -- --session-info <driver>` uses that driver's optional offline inspection capability; current WhatsApp inspection reports canonical paths and credential-file presence only. It never reads credential contents or connects.
- **Verify local changes:** `npm run check` runs the root typecheck, test suite and build. Native integration fixtures use synthetic accounts and mocked SDK networking; passing them is not a live-service compatibility guarantee.

For an authorized, already-saved single-group capture, `npm run --silent replay:capture -- /private/path/messages.ndjson` decodes it locally. It masks text, names, IDs and timestamps before the in-process fixture sees them and prints counts only. It never dispatches archived requests as live or verifies hosted-model answer quality.
