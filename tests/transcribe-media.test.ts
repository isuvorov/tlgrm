import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  type CallTool,
  cachePath,
  type Transcriber,
  transcribeMedia,
  transcriptsDir,
} from "../src/api/transcribe-media.ts";

const root = mkdtempSync(join(tmpdir(), "tlgrm-transcribe-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** Stands in for brfly: returns the media file's content, counts its runs. */
function fakeTranscriber(fn?: (content: string, srt: boolean) => string) {
  const runs: { file: string; srt: boolean }[] = [];
  const transcribe: Transcriber = async (file, srt) => {
    runs.push({ file, srt });
    const content = readFileSync(file, "utf8");
    return fn ? fn(content, srt) : content;
  };
  return { transcribe, runs };
}

/** An owner that "downloads" by writing the given content, recording calls. */
function fakeOwner(content: string | undefined, reply?: string) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const call: CallTool = async (tool, args) => {
    calls.push({ tool, args });
    if (content === undefined) return reply ?? "Error: Message 7 has no media";
    writeFileSync(String(args.downloadPath), content);
    return `Media downloaded to ${args.downloadPath}`;
  };
  return { call, calls };
}

describe("transcribeMedia", () => {
  test("transcribes, deletes the media, and serves the second call from cache", async () => {
    const stt = fakeTranscriber();
    const owner = fakeOwner("привет, это голосовое");
    const base = {
      account: "work",
      chatId: "-1001170916967",
      messageId: 42,
      call: owner.call,
      cacheDir: join(root, "cache1"),
      transcribe: stt.transcribe,
    };

    const first = await transcribeMedia(base);
    assert.equal(first.text, "привет, это голосовое");
    assert.equal(first.cached, false);
    assert.equal(owner.calls[0]?.tool, "telegram-download-media");
    assert.equal(existsSync(String(owner.calls[0]?.args.downloadPath)), false);

    const second = await transcribeMedia(base);
    assert.equal(second.text, first.text);
    assert.equal(second.cached, true);
    assert.equal(owner.calls.length, 1, "the cache hit must not download again");
    assert.equal(stt.runs.length, 1);
  });

  test("the same message requested twice at once is transcribed once", async () => {
    const stt = fakeTranscriber();
    const base = {
      account: "a",
      chatId: "c",
      messageId: 5,
      call: fakeOwner("x").call,
      cacheDir: join(root, "cache-dup"),
      transcribe: stt.transcribe,
    };
    const [a, b] = await Promise.all([transcribeMedia(base), transcribeMedia(base)]);
    assert.equal(a.text, b.text);
    assert.equal(stt.runs.length, 1);
  });

  test("SRT is a separate run and a separate cache entry", async () => {
    const stt = fakeTranscriber((_, srt) => (srt ? "srt" : "text"));
    const base = {
      account: "a",
      chatId: "@chat",
      messageId: 1,
      cacheDir: join(root, "cache2"),
    };
    const opts = { ...base, call: fakeOwner("x").call, transcribe: stt.transcribe };
    assert.equal((await transcribeMedia({ ...opts, srt: true })).text, "srt");
    assert.equal((await transcribeMedia(opts)).text, "text");
    assert.ok(existsSync(cachePath({ ...base, srt: true })));
    assert.ok(existsSync(cachePath(base)));
  });

  test("a message without media fails with a sentence, before any transcription", async () => {
    const stt = fakeTranscriber();
    await assert.rejects(
      transcribeMedia({
        account: "a",
        chatId: "c",
        messageId: 7,
        call: fakeOwner(undefined).call,
        cacheDir: join(root, "cache3"),
        transcribe: stt.transcribe,
      }),
      { message: "message 7 has no media to transcribe" },
    );
    assert.equal(stt.runs.length, 0);
  });

  test("media with no audio stream reads as such, and nothing is cached", async () => {
    const cacheDir = join(root, "cache4");
    await assert.rejects(
      transcribeMedia({
        account: "a",
        chatId: "c",
        messageId: 8,
        call: fakeOwner("gif").call,
        cacheDir,
        transcribe: async () => {
          throw new Error(
            "ffmpeg failed to decode x: Output file does not contain any stream\nError opening output files",
          );
        },
      }),
      { message: "message 8 has no audio track to transcribe" },
    );
    assert.equal(
      existsSync(cachePath({ cacheDir, account: "a", chatId: "c", messageId: 8 })),
      false,
    );
  });

  test("transcripts live under XDG_DATA_HOME unless overridden", () => {
    assert.equal(transcriptsDir({ HOME: "/h" }), "/h/.local/share/tlgrm/transcripts");
    assert.equal(transcriptsDir({ XDG_DATA_HOME: "/d" }), "/d/tlgrm/transcripts");
    assert.equal(transcriptsDir({ TLGRM_TRANSCRIPTS_DIR: "/t" }), "/t");
  });
});
