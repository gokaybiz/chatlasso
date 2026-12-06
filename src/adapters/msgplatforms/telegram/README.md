# Telegram driver

ChatLasso uses **one Telegram user account** through [Teleproto](https://github.com/sanyok12345/teleproto) 1.236.0. Dialog discovery, listening and sending use the same saved login. A reply is sent from that account and starts with `🤖 `. The public handle in `AI_BOT_NAME` selects which messages address the assistant; it is not a login name.

## Setup and conversation selection

1. A root `npm ci` normally installs the optional Teleproto dependency. Set your own [application ID and hash](https://core.telegram.org/api/obtaining_api_id) as private `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` settings.
2. Run `npm start -- --setup telegram` in a private terminal. Enter your phone number, login code and, if requested, 2FA or email verification. Never put those answers or a session string in chat, the repository or a command line. The verified human session is stored in `telegram-account-default/session.json` beneath `CHAT_SUMMARIZER_STATE_DIR` (default `~/.chat-summarizer`), separate from WhatsApp. It is an account credential, **not** a read-only key.
3. In `npm start -- --list-chats`, check Telegram and any other drivers you want to run. The same account enumerates dialogs, including inactive ones. Select eligible groups and specific human DMs separately. Broadcast channels, bots, Saved Messages and unavailable peers are not offered. No last-message preview is displayed, archived or sent to a model during discovery.
4. For each selected group, enter the exact consenting senders' numeric user IDs, obtained through a trusted channel. Selecting a group does not authorize an individual DM. A selected DM authorizes only the verified peer. Enter on the final screen saves the selected grants privately. To revoke access, stop the listener, uncheck the conversation or edit its sender grants and save again.
5. Set `AI_BOT_NAME` and run `npm start`. Listening cannot prompt for credentials. Use `CHAT_LISTEN_ONLY=1` for a passive connection with no message subscription, archive, model calls or posts.

Without a saved selection the legacy opt-in path still works: select `./dist/adapters/msgplatforms/telegram/index.js` with `CHAT_DRIVER_MODULE` and set `TELEGRAM_ALLOWED_GROUPS` to an exact group-to-senders mapping. DMs are off in that mode. Neither an old allowlist nor a replacement account can widen saved grants.

## What enters the assistant

Only live, readable, directly authored text and captions from a selected human DM or an authorized group **and** sender enter the listener. It ignores unselected DMs, outgoing messages (including its own replies), forwards, protected/expiring messages and old or edited updates. Even in a selected DM, only the visible public handle or a valid native continuation starts a request. A public display name is not an authenticated identity.

History is limited to eligible messages observed in RAM during this run. The adapter does not download older group messages when listing dialogs or treat a count as proof of complete history. Group and forum topics stay separate. Restart clears observed history and native reply branches; explicit host notes are stored separately.

Replies target the original message in the same room and topic. Telegram receives an exact excerpt of the original in its native quote field; if no bounded excerpt can preserve the original formatting, the reply still points to the original message. Long replies are split into marked messages of at most 4,096 UTF-16 units. Only the last confirmed part opens a continuation after the entire reply succeeds. Failed sends are not blindly retried.

## Before live use

A user login and an allowlist are **not** permission to send group content to a model. Review the [Telegram API terms §1.5](https://core.telegram.org/api/terms) and [content licensing and AI terms](https://telegram.org/tos/content-licensing). Do not process real Telegram content with a model unless permitted by the applicable terms, including any required exception and individual, explicit, informed, ongoing consent limited to this use. Tell participants where their messages go, how history and notes work and how to revoke permission. Stop the listener and remove a grant upon revocation; manage saved notes separately on protected storage.
