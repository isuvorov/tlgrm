# Chat export

Companion to the [README](../README.md#export-a-chat). The history of a Telegram
chat as files, through three entry points over one implementation:

| Entry point | For | Result |
|---|---|---|
| `tlgrm export <chat>` | people, scripts | `messages.jsonl` and `authors.csv` in a folder |
| `exportChat()` | JS/TS code | the same files |
| `telegram-export-chat` | agents, MCP | a JSONL file behind a one-time link |

It only reads. Nothing is sent, joined or marked as read, no media is downloaded,
and no member lists, phone numbers or bios are exported.

---

## 1. Command

```bash
export TLGRM_MCP_URL=https://tg.example.com/mcp
export TLGRM_MCP_TOKEN=…
tlgrm export <chat> [--account <name>] [--out <dir>] [--json]
```

- `<chat>` — a numeric ID (`-1001234567890`), an `@username` or the exact name of a chat
- `--account` — needed when the server has several accounts
- `--out` — the folder, `./tlgrm-export-<chat>` by default
- `--json` — the result as JSON on stdout; progress goes to stderr

The machine needs no Telegram session: everything comes from the server. Both
variables are read from the environment only, not from `.env` or `config.json`. The
address must be `https://`; plain `http://` works for localhost. The token is never
accepted as a flag and never printed.

## 2. Files

`messages.jsonl` — one JSON object per line, oldest first, UTF-8. Line breaks inside
a text are escaped, so a line is always a whole message.

| Field | Type | Value |
|---|---|---|
| `id` | number | message ID |
| `chatId` | string | chat ID, with the `-100` prefix for channels and supergroups |
| `date` | string | ISO 8601, UTC |
| `senderId` | string or null | user ID, or the ID of a group or channel that wrote as itself |
| `senderName` | string or null | name or title; `Deleted Account` for a deleted user |
| `username` | string or null | without `@` |
| `text` | string | plain text or caption, empty when there is none |
| `replyTo` | number or null | message ID in the same chat |
| `reactions` | array | `{ "emoji": "👍", "count": 3 }`; `custom:<id>` for a custom emoji |
| `media` | string or null | `photo`, `video`, `video_note`, `voice`, `audio`, `animation`, `sticker`, `document`, `poll`, `geo`, `contact`, … |
| `service` | string or null | `chat_add_user`, `pin_message`, … for a service message |

- An anonymous admin and a channel post carry the ID and title of the group or channel
- A link preview is not media
- A message in a forum topic has no `replyTo` unless it answers another message

`authors.csv` — `sender_id,name,username,messages,first_date,last_date`, the most
active first. The name and username are the latest seen. Service messages are not
counted, so a person who only joined is not listed.

## 3. Repeated and interrupted runs

The last ID in `messages.jsonl` is the whole state. The next run with the same
folder asks for messages after it, cuts off a half-written last line and rebuilds
`authors.csv`. Edits, deletions and new reactions on messages already saved are not
picked up: export into a new folder for that.

A folder belongs to one chat and one account. Another chat is refused, and so is a
`messages.jsonl` that this command did not write. A different account is not
detected, and message IDs of direct chats and basic groups differ between accounts.

## 4. MCP tool

```jsonc
{ "name": "telegram-export-chat",
  "arguments": { "account": "work", "chatId": "@example_chat", "afterId": 1200 } }
```

```
3400 messages, ids 1201..4733, one JSON object per line
https://tg.example.com/files/<secret>/example_chat-after-1200.jsonl
One-time link, valid for 3 minutes: curl -fsS -o "example_chat-after-1200.jsonl" "https://…"
More messages may remain: call again with afterId 4733
```

The last line is `The end of the history is reached` when nothing remains. The
same numbers and the link are in `structuredContent`. The link works as described in
[files.md §4](files.md#4-what-protects-a-link). Over stdio the tool takes `savePath`,
an absolute path of a new file, instead of returning a link.

## 5. How it works

```
tlgrm export → HTTPS → server → unix socket → owner → Telegram
             ← one-time link ← part.jsonl ←──┘
```

The owner reads pages of 100 messages, oldest first, with a one-second pause, into
a file on the server disk. It runs as a job ([files.md §7](files.md#7-long-transfers)),
so the 28-second limit does not apply and other tools of the account keep answering.
After about 45 seconds the part ends and the caller asks for the next one, so no
request stays open long enough for a proxy or an MCP client to drop it. 22,000
messages take about five minutes.

`@overpod/mcp-telegram` has a tool of the same name that reads newest first and cannot
continue an earlier export. The preload puts ours in its place in the owner
(`src/owner-preload.ts`, `src/owner-export.ts`). If a package upgrade breaks that,
the owner logs `chat export is unavailable`.

The `text` of a rich message is its content as Markdown, see
[architecture.md §1](architecture.md#1-who-spawns-what).

## 6. Telegram limits

Waits up to 60 seconds are handled inside the owner. A longer one ends the part: the
command waits up to 10 minutes and goes on, and stops when Telegram asks for more
or repeats the limit three times with no progress. The saved messages stay and the
next run continues from them. The MCP tool returns the number of seconds to wait.

## 7. Errors

Every error is one line on stderr with exit code 1.

| Message | What to do |
|---|---|
| `TLGRM_MCP_TOKEN is not set` | set the variable |
| `… rejected the token` | check the token |
| `cannot reach https://…` | check the address, VPN and certificate |
| `… has no telegram-export-chat tool` | update tlgrm on the server |
| `the owner of "…" cannot export chats` | restart the owner after the update |
| `chat "…" not found` | pass a numeric ID or an `@username` |
| `no access to chat "…"` | this account is not a member of the chat |

A supergroup that grew out of a basic group starts at the upgrade. The older part is
a separate chat with its own ID and needs its own folder.

## 8. Check

`tests/export-chat.test.ts` runs the command against a synthetic history,
`tests/export-owner.test.ts` runs the package's real owner. A full-size run with the
real pauses, about six minutes:

```
TLGRM_TEST_EXPORT_MESSAGES=22000 node --import ./tests/preload.ts --test tests/export-owner.test.ts
```
