# Telegram driver (optional)

This driver uses [Teleproto](https://github.com/sanyok12345/teleproto) **1.236.0** with a **bot account**, not a phone-number/user session or the HTTP Bot API. Nothing connects on import. The existing `CHAT_DRIVER_MODULE` loader selects the driver by file path; model selection and `AI_BOT_NAME` are independent. There is no package export alias or change to the default WhatsApp driver.

## Install and test without connecting

From the repository root:

```sh
npm ci
npm test
```

A standard install includes Teleproto as an optional dependency. The Telegram tests in `test/` run with the rest of the suite, using real SDK update dispatch, synthetic messages and stubbed network calls. No Telegram credentials are needed.

## Select the driver

- **Checkout / TS:** use `CHAT_DRIVER_MODULE=./src/adapters/msgplatforms/telegram/index.ts` with the host's `tsx`-based entry point.
- **Built or Git-installed host:** set `CHAT_DRIVER_MODULE` to the absolute path of `dist/adapters/msgplatforms/telegram/index.js` inside the host installation. If you omitted optional dependencies, include them before using Telegram.

Supply the following privately; never put the actual values in Git or a chat:

| Setting | Meaning |
| --- | --- |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | Your own Telegram application credentials. |
| `TELEGRAM_BOT_TOKEN` | BotFather token. Login must return a bot with the same account ID. The MTProto session is in memory. |
| `TELEGRAM_ALLOWED_GROUPS` | JSON mapping exact, typed group IDs to the exact **user IDs** authorized in each group. Example with invented IDs: `{"chat:410":["631"],"supergroup:720":["631","842"]}`. Use the positive raw MTProto IDs, not usernames or Bot API negative/`-100…` strings. No wildcard, anonymous author, DM or broadcast channel. |
| `AI_BOT_NAME` | Handle that **you** choose for addressing in an active listener. Not the bot token, Teleproto account ID, brand name or hardcoded username. Only an original visible whole `@handle` or an eligible native Reply can start work. |

Use `CHAT_LISTEN_ONLY=1` for an explicitly authorized passive connection (no message subscription, archive, model or sends). The driver does not implement WhatsApp-style linking, `--session-info` or group discovery. Provision the group/user IDs through a trusted channel, not by dumping updates or printing credentials.

## What the bot can see

Only live, readable, directly authored text/captions from an authorized pair enter the listener. It ignores forwarded/inline/protected/expiring messages, service/edit/missed updates and outgoing messages. For a `PeerChannel` the attached native entity must prove it is a matching megagroup, not a broadcast channel; unknown channel metadata is skipped. A public display name is optional, never the identity used for notes or quotas.

The bot keeps **bounded observed history in RAM** during its active run; it never scrapes a channel or calls [`messages.getHistory`](https://core.telegram.org/method/messages.getHistory), which is user-only. Rooms and forum topics are separate. Reads apply the original receipt cutoff and date bounds; even a full count is reported as `complete: false`. Restart/revocation clears this history and native reply branches. Explicit host notes are separate and may persist. [Telegram privacy mode](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get) and bot permissions determine which updates Telegram actually delivers. An arbitrary textual alias cannot override those restrictions.

Replies go to the actual peer/message and, where applicable, the forum topic. No Markdown parsing or link previews. Oversize replies are sent in parts of at most 4,096 UTF-16 units; only the last confirmed part opens a continuation after the whole send succeeds. A failure is not blindly retried and an already delivered part cannot be recalled by this adapter.

## Before any live use

An allowlist is **not consent or a Telegram exemption**. Read the [API terms §1.5](https://core.telegram.org/api/terms), [content/AI terms](https://telegram.org/tos/content-licensing), and [bot-developer terms §4.3](https://telegram.org/tos/bot-developers). Do not use real Telegram content with a model unless permitted by the applicable terms, including any required exception and individual explicit, informed, ongoing consent limited to this content and chat. Explain the model destination, history and notes to affected users. Populate the allowlist only for approved private contexts and consenting authors; don't use it for public-channel collection. Stop the listener on revocation, remove the grant before restarting, and manage any saved notes separately on protected storage. The adapter does not obtain consent, provision encrypted storage or grant those permissions.
