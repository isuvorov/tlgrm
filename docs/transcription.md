# Transcription: voice, video notes, audio and video → text

Companion to the [README](../README.md#as-an-mcp-server). This page covers how
`telegram-transcribe-media` works, what the host needs, where the speech model
comes from and how to manage it, and how to check it end to end.

---

## 1. What it is

One MCP tool, `telegram-transcribe-media`. An agent on any machine gets the text
of a Telegram voice message, video note, audio or video in a single call. The
media file never leaves the `tlgrm` host and never reaches the agent or its
context.

```jsonc
{ "name": "telegram-transcribe-media",
  "arguments": {
    "account": "work",              // optional while there is only one account
    "chatId": "-1001170916967",     // chat ID or @username
    "messageId": 223508,            // the message holding the media
    "srt": false                    // optional: true → SRT subtitles with timestamps
  } }
```

It returns plain text. If no speech is recognized, it returns
`(no speech recognized)`. A failure comes back as a single `Error: …` line (see
[§6](#6-errors)).

It does **not** replace these two tools:

| Tool | Why it is not enough |
|---|---|
| `telegram-download-media` | Gives the file, not the text: over HTTP a [one-time link](files.md), over stdio a path. |
| `telegram-transcribe-audio` | Telegram's own transcription. Needs Premium: `403: PREMIUM_ACCOUNT_REQUIRED`. |

---

## 2. How a call runs

```
agent (any machine)
  → MCP over HTTP → tlgrm server process
      1. cache hit?  ~/.local/share/tlgrm/transcripts/<account>/<chat>/<id>.txt → return it
      2. telegram-download-media over IPC → the owner writes the file to a fresh temp dir
      3. brfly (library, in this process): ffmpeg decodes → Silero VAD splits phrases
         → GigaAM v4 recognizes them → joined into paragraphs, or SRT blocks
      4. write the cache file (write + rename, never half-written)
      5. delete the temp dir, also on failure
  ← text only
```

Code: `src/api/transcribe-media.ts` holds the logic. `src/telegram-tools.ts`
registers the tool.

- **brfly is a library dependency** of `tlgrm`, listed in `package.json`.
  Nothing is installed globally and no CLI is spawned. The tool imports
  `ensureGigaamModels` / `transcribeWithGigaam` from `brfly`, and
  `formatSrtBlock` / `phraseSeparator` from `brfly/commands/quickText`. The
  output is therefore identical to `brfly t`. The import is lazy: starting the
  server or any CLI command does not load brfly or its native module.
- **One transcription at a time.** Calls are queued: each run holds about 0.5 GB
  and every CPU thread, so a second run in parallel would only slow both down.
  Two identical calls in flight share a single run.
- **The owner only downloads.** Recognition happens in the server process on the
  same host. The owner's IPC socket is local, so the two always share a
  machine.

---

## 3. What the host needs

| | Requirement | Notes |
|---|---|---|
| ffmpeg | `brew install ffmpeg` | brfly runs `ffmpeg` by name to decode any format: `.ogg` voice, `.mp4` video note and video, `.m4a`, … The launchd daemon's `PATH` includes `/opt/homebrew/bin` and `/usr/local/bin`. |
| Speech model | GigaAM v4 + Silero VAD, ~250 MB on disk | Downloaded on the first call, or pulled ahead of time (§4). |
| RAM | ~0.5 GB during a run | CPU only, no GPU. |
| CPU | `min(8, cores)` threads | A 13 s voice takes ~7 s on mercury and ~1 s on an M1. |
| `curl`, `tar` | from macOS, `/usr/bin` | Used by brfly to download and unpack the model. |
| Network | only for the first download | From `github.com/k2-fsa/sherpa-onnx/releases`. Recognition itself is offline. |

There is nothing else to install. `pnpm install` / `npm i -g tlgrm` brings brfly
and its native runtime `sherpa-onnx-node` (the prebuilt `sherpa-onnx-darwin-arm64`
binary, no compilation).

If the host is short of disk or RAM, the first call fails with brfly's error
(§6). Check with `df -h ~` and `vm_stat` before blaming the code.

---

## 4. The model: where it lives and how to load it

### Where

Models are stored in brfly's models directory. `tlgrm` reuses it, so any
`brfly` on the machine shares the same files:

```
$BRFLY_MODELS_DIR                     if set
$XDG_DATA_HOME/brfly/models           else, if XDG_DATA_HOME is set
~/.local/share/brfly/models           default
```

Contents after loading:

```
~/.local/share/brfly/models/
├── silero_vad.onnx                                              644 KB, phrase splitting
└── sherpa-onnx-nemo-transducer-punct-giga-am-v4-ru-en-…/        ~250 MB, GigaAM v4 (ru + en, punctuation)
    ├── encoder.int8.onnx  decoder.onnx  joiner.onnx  tokens.txt
    └── test_wavs/example.wav                                     a Russian sample, handy for a check
```

> **Under the launchd daemon** (`tlgrm daemon start`), the server's environment
> is only what the plist sets: `PATH`, `HOME` and `FORCE_COLOR`. So the daemon
> always uses `~/.local/share/brfly/models`. `BRFLY_MODELS_DIR` and
> `XDG_DATA_HOME` from your shell do not reach it, and neither does the project
> `.env`: `.env` goes to the owners, not to the server. If you pull with a
> custom `BRFLY_MODELS_DIR`, the daemon will not see that model and will
> download its own copy.

### Loading: automatically on the first call

If the model is missing, the first `telegram-transcribe-media` call downloads
it (~167 MB archive) and unpacks it, then transcribes. Progress lines go to the
server's stderr: the `tlgrm serve` terminal, or `daemon.log` for the daemon.
That first call takes as long as the download, typically 10–60 s. An MCP client
with a short timeout may give up meanwhile. The download still finishes, and the
next call works.

### Loading: ahead of time (recommended)

Pull once on the `tlgrm` host. `npx` runs brfly from npm's cache and installs
nothing globally:

```bash
npx brfly pull gigaam      # gigaam = gigaam:v4, plus silero-vad; "up to date" if already there
npx brfly list             # installed models and sizes
```

Run it as the same user the daemon runs as, without a custom
`BRFLY_MODELS_DIR`, so the files land where the server looks.

### Checking that the model works

```bash
cd ~/.local/share/brfly/models/sherpa-onnx-nemo-transducer-punct-giga-am-v4-ru-en-*/
npx brfly t test_wavs/example.wav                # prints the Russian text
npx brfly t /path/to/any/voice.ogg --srt         # any Telegram voice, as SRT
```

If this prints text, the tool will too.

### Updating and removing

```bash
npx brfly pull gigaam      # re-pull / upgrade to the current gigaam:v4
npx brfly rm gigaam:v4     # remove; the next call downloads it again
```

Only `gigaam` (v4) is used. The tool does not take a model argument, and Whisper
is not wired in.

---

## 5. Cache

```
~/.local/share/tlgrm/transcripts/<account>/<chatId>/<messageId>.txt
~/.local/share/tlgrm/transcripts/<account>/<chatId>/<messageId>.srt
```

- The location is `$TLGRM_TRANSCRIPTS_DIR`, else `$XDG_DATA_HOME/tlgrm/transcripts`,
  else `~/.local/share/tlgrm/transcripts`. Under the daemon it is always the
  last one, for the same reason as the models dir.
- Plain text and SRT are cached separately. The first SRT request for a message
  is a run of its own.
- The key is `chatId` **as given**: `@username` and the numeric ID of the same
  chat are two different entries.
- There is no expiry. A message's transcript does not change. To force a
  re-transcription, delete its file. To clear everything, delete the directory.
- Failures are never cached.

---

## 6. Errors

Every failure is a single line, with no stack trace:

| `Error: …` | Meaning |
|---|---|
| `message N has no media to transcribe` | Text-only message |
| `message N not found in this chat` | Wrong `messageId` or `chatId`, or the message was deleted |
| `message N has no audio track to transcribe` | Photo, GIF, silent video: ffmpeg found no audio stream |
| `ffmpeg is not installed on the tlgrm host — brew install ffmpeg` | ffmpeg is not on the server's `PATH` |
| `could not download the media of message N: …` | The owner's download failed. |
| `transcription of message N failed: …` | Anything else from brfly: model download, disk full, corrupted model |
| `unknown account "x" — available: …` | Wrong `account` |
| `cannot reach the owner of "x" … start it with tlgrm serve` | The account's owner is not running |

---

## 7. Video notes: the `[video_note]` tag

`telegram-read-messages`, the search tools and every other message listing label
a round video message `[video_note]` instead of `[video]`. Voices remain
`[audio]`, ordinary videos remain `[video]` or `[video: name.mp4]`.

The supervised package decides these labels in the owner process
(`TelegramService.extractMediaInfo`) and ignores Telegram's `roundMessage`
flag. `tlgrm` starts every owner with a preload:

```
node --import <tlgrm>/src/owner-preload.ts <package>/dist/cli.js serve      (TLGRM_OWNER_PRELOAD=1)
```

The preload wraps the method: a `video` whose `DocumentAttributeVideo`
has `roundMessage: true` becomes `video_note`. The package itself is not
modified, so this works from a checkout and from an npm install alike.

- An owner started **before** updating `tlgrm` still uses the old labels. Run
  `tlgrm daemon up`, or restart `tlgrm serve`.
- An owner started any other way, for example by the package itself, does not
  get the preload and keeps `[video]`.
- If a future package version renames the method, the preload logs
  `extractMediaInfo not found` once and does nothing. The owner keeps working.

---

## 8. Limits

- **Download time.** A large video downloads as a job, see
  [files.md §7](files.md#7-long-transfers). The call waits for it.
- **Recognition blocks the server between phrases.** brfly decodes each phrase
  (≤ 20 s of speech) synchronously in the server's event loop. While a long
  file is being transcribed, other MCP and HTTP requests can wait ~1–2 s per
  phrase. For voices and video notes this is not noticeable.
- **Languages.** GigaAM v4 covers Russian and English, with punctuation.
- **One run at a time**, as described in §2. A queue of long videos delays the
  calls behind it.

---

## 9. Checking it end to end

The HTTP endpoint is stateless, so a single `curl` per call is enough: no
`initialize`, no session. `$TOKEN` is the token `tlgrm` prints at start, or
`token` in `~/.config/tlgrm/config.json`.

```bash
mcp() {
  curl -s http://127.0.0.1:7717/mcp \
    -H "Authorization: Bearer $TOKEN" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":$1}"
}

# 1. find the message: a voice shows as [audio], a video note as [video_note], the ID as [#12345]
mcp '{"name":"telegram-read-messages","arguments":{"account":"work","chatId":"@someone","limit":10}}'

# 2. transcribe it — first call runs brfly
mcp '{"name":"telegram-transcribe-media","arguments":{"account":"work","chatId":"@someone","messageId":12345}}'

# 3. the same call again — instant, from the cache
mcp '{"name":"telegram-transcribe-media","arguments":{"account":"work","chatId":"@someone","messageId":12345}}'

# with timestamps
mcp '{"name":"telegram-transcribe-media","arguments":{"account":"work","chatId":"@someone","messageId":12345,"srt":true}}'
```

From another machine, use the server's address instead of `127.0.0.1`. The
server binds to loopback unless configured otherwise.

After step 2, the transcript is at
`~/.local/share/tlgrm/transcripts/work/@someone/12345.txt` on the `tlgrm` host,
and no media file remains in the temp directory.

---

## 10. Hear and see: `telegram-understand-media`

One call, one download, both halves of a message:

```jsonc
{ "name": "telegram-understand-media",
  "arguments": { "account": "work", "chatId": "@someone", "messageId": 12345 } }
```

The answer is text (length, speech as SRT, the second of every frame) and one
JPEG: up to 12 frames in rows of 3. Audio has no picture, a photo comes back as
is, a silent video has no speech. If one half fails, the other still arrives,
with the reason next to it.

- **`at: [12.5, 17]`** returns only full-size frames (up to 1280 px) at these
  seconds, 6 at most. They are not cached: the media is downloaded again.
- **Cache.** `<id>.srt`, `<id>.jpg` and `<id>.json` next to the transcripts (§5).
  The `.srt` is shared with `telegram-transcribe-media`. A failed half is not
  cached.
- **Needs** `ffmpeg` and `ffprobe`; they come in the same package.

### Ahead of the question: `TLGRM_WARM_CHATS`

```bash
TLGRM_WARM_CHATS="work:123456789,work:@someone" tlgrm serve
```

`tlgrm serve` looks at the last 10 messages of each listed chat every 20 seconds
and digests new voices, video notes and videos up to 10 minutes long. Reading
does not mark the chat as read. A message that fails twice is left alone until
the restart. Use the same form of `chatId` as your agent does, see §5.

`telegram-read-messages` prints the speech it finds in the cache under the
message, whether it came from here or from an earlier call:

```
[#12345] [2026-01-01T10:00:00.000Z] Someone:  [video_note: video.mp4]
[speech] Hi, look at this button…
```

Code: `src/api/understand-media.ts`, `src/media-frames.ts`,
`src/understand-tool.ts`, `src/media-warmer.ts`.
