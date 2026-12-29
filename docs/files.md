# Files: photos, videos and documents over HTTP

Companion to the [README](../README.md#as-an-mcp-server). This page covers how an
agent on another machine gets a file out of Telegram and sends its own.

---

## 1. Rule

Over HTTP the server and the agent have different disks, so no tool takes or
returns a path. Commands go through MCP, bytes go through one-time links on the
same server. Bytes never enter JSON-RPC or the model context.

Over stdio both sides share a disk: paths work as in the package, except for the
session folder, which every tool refuses.

## 2. Download

```jsonc
{ "name": "telegram-download-media",
  "arguments": { "account": "work", "chatId": "@chat", "messageId": 1671 } }
```

```
1671.jpg · image/jpeg · 183204 bytes
https://tg.example.com/files/<secret>/1671.jpg
One-time link, valid for 3 minutes: curl -fsS -o "1671.jpg" "https://…"
```

`telegram-get-profile-photo` and `telegram-export-chat` ([export.md](export.md))
answer the same way. The extension and type come
from the first bytes of the file; an unrecognized format gets `.bin`.

## 3. Upload

1. `telegram-create-upload-link` with `fileName` returns `upload:<id>` and a link.
2. `curl -fsS -T photo.jpg "<link>"` answers `201`.
3. Pass `upload:<id>` wherever a tool takes a file: `filePath` of
   `telegram-send-file`, `-send-album`, `-send-voice`, `-send-video-note`,
   `-send-story`, `-edit-story`, `-set-profile-photo`, and `photoPath` of
   `telegram-edit-group`.

`upload:<id>` can be sent several times within its hour. Telegram picks photo,
video or document by the extension in `fileName`.

## 4. What protects a link

| Property | Value |
|---|---|
| Secret | 256 random bits in the path; the server keeps only its SHA-256 |
| Term | 3 minutes to start the transfer |
| Uses | one complete transfer; a broken one can be repeated until the term ends |
| Wrong, used or expired link | the same `404` |
| Server copy of a download | deleted after the transfer or at the end of the term |
| Server copy of an upload | deleted an hour after it arrives or was last sent |
| Request log | the secret is masked |
| Size | 2,097,152,000 bytes, the Telegram limit |

A link needs no bearer token: whoever holds it within its term can use it.
Links live in memory, so a restart cancels them.

## 5. What protects the server disk

Over HTTP any argument whose name ends in `path`, at any depth, must be an
`upload:<id>`. Server paths, `file://` and `https://` are refused before the call
reaches the owner, so an argument added by a package upgrade is closed by default.

The package has a limit of its own, over stdio too: it reads files from the home and
temp folders, writes to Downloads, Desktop, Documents and temp folders, and refuses
hidden ones. `MCP_TELEGRAM_FILE_DIRS` replaces both lists. Set it when `TMPDIR` is
inside a hidden folder, or no file can be sent or downloaded.

## 6. Behind a proxy

Links are built from the `Host` and `X-Forwarded-Proto` of the MCP request. If the
proxy does not pass them, set `publicUrl` (`TLGRM_PUBLIC_URL`). The proxy must
route `/files/` to this server and allow bodies and transfer times large enough
for your files.

## 7. Long transfers

`@overpod/mcp-telegram` stops any tool call after 28 seconds and runs calls one at
a time. A call that carries a file therefore runs as a job in the owner: the first
call starts it, short polls collect the result, and other tools answer meanwhile.
The MCP call lasts as long as the transfer, up to an hour.

Downloads are written to disk chunk by chunk, so the size of a file does not
depend on memory.

`check the chat before sending again` means that the owner restarted or the hour
ran out: the file may have been sent. The transfer is never repeated on its own.

The job lives in the preload (`src/owner-preload.ts`, `src/owner-jobs.ts`). If a
package upgrade breaks it, the owner logs `transfers stay limited to 28 seconds`
and keeps working with that limit.

## 8. Check

`tests/file-links.test.ts` runs the links against a fake owner,
`tests/owner-jobs.test.ts` runs a slow transfer against the package's real owner.
A transfer longer than the package limit:

```
TLGRM_TEST_TRANSFER_MS=40000 node --import ./tests/preload.ts --test --test-force-exit tests/owner-jobs.test.ts
```
