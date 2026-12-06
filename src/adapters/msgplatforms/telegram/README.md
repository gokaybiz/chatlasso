# Telegram driver

ChatLasso uses **one Telegram user account** through [Teleproto](https://github.com/sanyok12345/teleproto) 1.236.0. Group discovery, listening and sending use the same saved login. A reply is sent from that account and starts with `🤖 `. The public handle in `AI_BOT_NAME` selects which messages address the assistant; it is not a login name.

## Setup and group selection

A root `npm ci` includes Teleproto by default, and `npm test` exercises the adapter without an account or network. To configure a live account when authorized:

1. Put your own [application ID and hash](https://core.telegram.org/api/obtaining_api_id) in private `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` settings. Select `CHAT_DRIVER_MODULE=./dist/adapters/msgplatforms/telegram/index.js` in a built checkout, or the absolute path to that compiled file in a Git-installed package. A TS entry point using `tsx` can select `./src/adapters/msgplatforms/telegram/index.ts`.
2. Run `npm start -- --setup` in a private interactive terminal. Sign in with your phone number, login code and, if requested, 2FA or email verification. Never put those answers or a session string in chat, the repository or a command line. The session lives under `CHAT_SUMMARIZER_STATE_DIR` (default `~/.chat-summarizer`) separately from WhatsApp. It is an account credential, **not** a read-only key.
3. Run `npm start -- --list-chats` from the same profile. It pages through that account’s dialogs and returns group names and typed IDs, including groups with no recent activity. It excludes private chats and broadcast channels. The SDK may receive a last-message preview with a dialog; ChatLasso does not display, archive or send it to a model.
4. Set `TELEGRAM_ALLOWED_GROUPS` to an explicit group-to-senders mapping. An example with invented IDs is `{"chat:410":["631"],"supergroup:720":["631","842"]}`. Copy the group ID exactly; obtain each permitted sender’s numeric user ID through a trusted channel. No wildcard, username, anonymous sender or automatic permission from discovery.
5. Set `AI_BOT_NAME` and run `npm start`. Listening cannot prompt for credentials. Use `CHAT_LISTEN_ONLY=1` for a passive connection with no message subscription, archive, model calls or posts. Stop the listener before changing accounts or revoking access.

## What enters the assistant

Only live, readable, directly authored text and captions from an authorized group **and** sender enter the listener. It ignores DMs, outgoing messages (including its own replies), forwards, protected/expiring messages and old or edited updates. A public display name is not an authenticated identity.

History is limited to eligible messages observed in RAM during this run. The adapter does not download older group messages when listing dialogs or treat a count as proof of complete history. Group and forum topics stay separate. Restart clears observed history and native reply branches; explicit host notes are stored separately.

Replies target the original message in the same room and topic. Telegram receives an exact excerpt of the original in its native quote field; if no bounded excerpt can preserve the original formatting, the reply still points to the original message. Long replies are split into marked messages of at most 4,096 UTF-16 units. Only the last confirmed part opens a continuation after the entire reply succeeds. Failed sends are not blindly retried.

## Before live use

A user login and an allowlist are **not** permission to send group content to a model. Review the [Telegram API terms §1.5](https://core.telegram.org/api/terms) and [content licensing and AI terms](https://telegram.org/tos/content-licensing). Do not process real Telegram content with a model unless permitted by the applicable terms, including any required exception and individual, explicit, informed, ongoing consent limited to this use. Tell participants where their messages go, how history and notes work and how to revoke permission. Stop the listener and remove a grant upon revocation; manage saved notes separately on protected storage.
