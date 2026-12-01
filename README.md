# Chat Summarizer

A small Effect-based, driver-agnostic chat summarizer. The shipped adapter is WhatsApp Web via Baileys; the model boundary is a noninteractive Codex CLI subprocess. This project has not been live-linked or verified against a real account.

## Setup and run

Requirements: Node.js 24+, npm, Codex CLI installed and authenticated with `codex login`. Install/build with `npm install && npm run build`. Configure chat authorization before start: either set `WHATSAPP_ALLOWED_CHATS` to exact comma-separated WhatsApp chat JIDs (recommended), or explicitly opt in to all chats using `WHATSAPP_ALLOW_ALL=1`. Restrict access to a private terminal for first setup: `npm start -- --setup`; scan the printed QR with WhatsApp Linked Devices. Auth is reused after restart. Transient disconnects reconnect with bounded exponential backoff; revoked authorization stops with a safe error. SIGINT/SIGTERM closes the socket and local database. Normal unattended run: `npm start`. `npm start -- --help` is offline and does not open a session.

Private local state is `~/.chat-summarizer/account-default/` (auth plus SQLite history). Protect and back up accordingly. To revoke/remove local authorization, stop the process and remove only that account's `auth` directory; removing `history.sqlite*` also deletes stored history. No message bodies, QR, identifiers or credentials are logged by the application. Codex receives only the selected chat transcript, over stdin, and uses the CLI's existing login. Never expose the setup QR. Consider consent and local law before enabling chat storage/summarization.

Baileys history sync and live upserts are stored only for configured chats. When local records are fewer than requested, the driver makes one bounded older-history request, waits up to five seconds for the matching chat batch, and stops on no progress; server coverage remains unprovable and partial month coverage is reported inside the structured reply. Replies are sent in the triggering chat quoting the command. Group commands require platform native self-mention metadata; DMs accept bare `/summarize`. Commands: `/summarize 50` (last 1–500 stored eligible messages before the command) or `/summarize 1month` (previous UTC calendar month, preserving request time and clamping month-end). A response is JSON containing the requested window/included count, coverage completeness/note, and typed `summary` with participant contributions, events, and discussions, for example `{"window":{"requested":"last 2 eligible messages before ...","included":2},"coverage":{"complete":false,"note":"..."},"summary":{"participants":[{"speaker":"A","contributions":["proposed X"]}],"events":["deadline agreed"],"discussions":[{"topic":"release","points":["X"],"agreement":"A and B agree","disagreementOrUncertainty":"none"}]}}`. Inaccessible/partial history is reported; messages are never silently truncated to fit model limits. Transcript and output limits are bounded. The local `useMultiFileAuthState` approach is convenient for a single operator, not production multi-process storage.

## Extension contracts

`ChatDriver` and `SummaryProvider` are exported from `src/core.ts` (and package entry source). All methods return typed `Effect`s; `runBot(driver, provider)` owns shared routing, date/count selection, ordering, de-duplication, attribution, and quoted typed replies. A custom driver owns authentication, native self-mention verification, thread IDs, history completeness, and platform-specific reply addressing. Keep provider implementations independent of SDK types.

A minimal custom provider is:

```ts
import { Effect } from "effect"
import type { SummaryProvider } from "./src/core.js"
export const provider: SummaryProvider = {
  summarize: (_transcript) => Effect.succeed({ participants: [], events: [], discussions: [] })
}
```

A custom driver implements `run(onMessage)`, `history(chatId, threadId, before, limit)`, and `reply(chatId, quotedMessageId, text)` as Effects, then compose and launch with `Effect.runPromise(runBot(driver, provider))`. In `run`, invoke `onMessage` only for new actionable live messages; mark sync/import messages historical and native-mention routing must use the platform's explicit metadata rather than text matching. Verify every history and reply operation is authorized against the same chat. Telegram (e.g. Teleproto), Discord (e.g. Eris), and Signal adapters are possible extensions but are not shipped; each platform differs in mention metadata, direct-message semantics, history access, authentication lifecycle, and quote/reply APIs.

The Codex provider invokes `codex exec` without a shell in a private temporary directory, read-only sandbox and schema-constrained output; it preserves the operator's Codex login directory while ignoring user config/rules and disabling tools. `CODEX_BIN` changes executable and the provider option can change model. Default model is `gpt-6-luna` with medium reasoning. Codex CLI installation, model entitlement and login are operator responsibilities. Offline tests use fake drivers and fake child executables; they do not call a model or WhatsApp.
