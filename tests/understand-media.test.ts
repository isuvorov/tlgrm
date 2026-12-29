import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { type CallTool, cachePath } from "../src/api/transcribe-media.ts";
import {
  framesAt,
  mediaIds,
  understandMedia,
  withKnownSpeech,
} from "../src/api/understand-media.ts";
import { type FrameTools, ffmpegFrames, sheetTimes } from "../src/media-frames.ts";
import { parseWarmChats, warmChat } from "../src/media-warmer.ts";
import { describeDigest } from "../src/understand-tool.ts";

const root = mkdtempSync(join(tmpdir(), "tlgrm-understand-"));
after(() => rmSync(root, { recursive: true, force: true }));

const SRT =
  "1\n00:00:00,000 --> 00:00:01,000\nпривет\n\n2\n00:00:02,000 --> 00:00:03,000\nкнопка";

function owner() {
  const downloads: string[] = [];
  const call: CallTool = async (_tool, args) => {
    downloads.push(String(args.downloadPath));
    writeFileSync(String(args.downloadPath), "media");
    return "ok";
  };
  return { call, downloads };
}

function fakeFrames(info = { duration: 9, hasAudio: true, hasVideo: true }): FrameTools {
  return {
    probe: async () => info,
    sheet: async (_file, _info, dir) => {
      writeFileSync(join(dir, "s.jpg"), "jpeg");
      return { path: join(dir, "s.jpg"), times: [1.5, 4.5, 7.5] };
    },
    frame: async (_file, at, output) => writeFileSync(output, `frame ${at}`),
  };
}

const message = { account: "work", chatId: "42", messageId: 7 };

describe("understandMedia", () => {
  test("hears and sees from one download, then answers from the cache", async () => {
    const { call, downloads } = owner();
    const options = {
      ...message,
      call,
      cacheDir: join(root, "a"),
      transcribe: async () => SRT,
      frames: fakeFrames(),
    };
    const [first, twin] = await Promise.all([
      understandMedia(options),
      understandMedia(options),
    ]);
    assert.equal(first.speech, SRT);
    assert.equal(twin.speech, SRT);
    assert.equal(readFileSync(String(first.sheet), "utf8"), "jpeg");
    const second = await understandMedia(options);
    assert.equal(second.cached, true);
    assert.deepEqual(second.times, [1.5, 4.5, 7.5]);
    assert.equal(downloads.length, 1);
    assert.equal(existsSync(String(downloads[0])), false, "the media is deleted");
  });

  test("a broken picture keeps the text and is tried again", async () => {
    const { call, downloads } = owner();
    const options = {
      ...message,
      call,
      cacheDir: join(root, "b"),
      transcribe: async () => SRT,
      frames: {
        ...fakeFrames(),
        sheet: async () => {
          throw new Error("bad frame");
        },
      },
    };
    const digest = await understandMedia(options);
    assert.equal(digest.speech, SRT);
    assert.equal(digest.framesError, "bad frame");
    assert.match(describeDigest(digest), /привет[\s\S]*Frames failed: bad frame/);
    const again = await understandMedia({ ...options, frames: fakeFrames() });
    assert.ok(again.sheet);
    assert.equal(downloads.length, 2);
  });

  test("broken speech keeps the picture", async () => {
    const digest = await understandMedia({
      ...message,
      call: owner().call,
      cacheDir: join(root, "c"),
      transcribe: async () => {
        throw new Error("no model");
      },
      frames: fakeFrames(),
    });
    assert.ok(digest.sheet);
    assert.match(String(digest.speechError), /no model/);
  });

  test("a silent video is never transcribed, and a long one is refused on demand", async () => {
    const options = {
      ...message,
      call: owner().call,
      transcribe: async () => assert.fail("nothing to hear"),
      frames: fakeFrames({ duration: 900, hasAudio: false, hasVideo: true }),
    };
    const cacheDir = join(root, "d");
    await assert.rejects(understandMedia({ ...options, cacheDir, maxSeconds: 600 }), {
      message: "message 7 is longer than 600 s: left for a direct call",
    });
    const digest = await understandMedia({ ...options, cacheDir });
    assert.match(describeDigest(digest), /No audio track/);
  });

  test("a message without media fails with a sentence", async () => {
    await assert.rejects(
      understandMedia({
        ...message,
        call: async () => "Error: Message 7 has no media",
        cacheDir: join(root, "e"),
      }),
      { message: "message 7 has no media to transcribe" },
    );
  });

  test("single frames come back in the asked order", async () => {
    const frames = await framesAt({
      ...message,
      call: owner().call,
      frames: fakeFrames(),
      at: [5, 2],
    });
    assert.deepEqual(
      frames.map(({ jpeg }) => jpeg.toString()),
      ["frame 5", "frame 2"],
    );
  });
});

describe("chat listing", () => {
  const listing = [
    "[#7] [2026-01-01T10:00:00.000Z] A:  [video message: video.mp4] [👍×1]",
    "[#6] [2026-01-01T09:00:00.000Z] A: first\n\nsecond paragraph",
    "[#5] [2026-01-01T08:00:00.000Z] A:  [photo]",
    "[#4] [2026-01-01T07:00:00.000Z] A:  [voice]",
  ].join("\n\n");

  test("finds voices and videos only", () => {
    assert.deepEqual(mediaIds(listing), [7, 4]);
  });

  test("prints known speech under its message and changes nothing else", async () => {
    const cacheDir = join(root, "list");
    const chat = { account: "work", chatId: "42", cacheDir };
    assert.equal(await withKnownSpeech(listing, chat), listing);
    await understandMedia({
      ...message,
      call: owner().call,
      cacheDir,
      transcribe: async () => SRT,
      frames: fakeFrames(),
    });
    writeFileSync(cachePath({ ...chat, messageId: 4 }), "голос");
    const lines = (await withKnownSpeech(listing, chat)).split("\n");
    assert.equal(lines[1], "[speech] привет кнопка");
    assert.equal(lines.at(-1), "[speech] голос");
    assert.equal(lines.length, listing.split("\n").length + 2);
  });
});

describe("warming", () => {
  test("reads account:chat pairs and refuses anything else", () => {
    assert.deepEqual(parseWarmChats(undefined), []);
    assert.deepEqual(parseWarmChats("a:1, b:@x"), [
      { account: "a", chatId: "1" },
      { account: "b", chatId: "@x" },
    ]);
    assert.throws(() => parseWarmChats("123"), /account:chatId/);
  });

  test("digests each message once and gives up on a failing one", async () => {
    const seen: number[] = [];
    const params = {
      chat: { account: "work", chatId: "42" },
      attempts: new Map<string, number>(),
      callOwner: async () => ({
        content: [
          { type: "text", text: "[#2] [d] A:  [audio]\n\n[#1] [d] A:  [video: a.mp4]" },
        ],
      }),
      digest: (async ({ messageId }: { messageId: number }) => {
        seen.push(messageId);
        if (messageId === 1) throw new Error("broken");
        return {};
      }) as unknown as typeof understandMedia,
    };
    for (let i = 0; i < 4; i += 1) await warmChat(params);
    assert.deepEqual(seen, [2, 1, 1]);
  });
});

test("frames are spread over the whole recording, 12 at most", () => {
  assert.deepEqual(sheetTimes(0), [0]);
  assert.deepEqual(sheetTimes(3), [0.5, 1.5, 2.5]);
  assert.equal(sheetTimes(29).length, 12);
  assert.equal(sheetTimes(3600).length, 12);
  assert.ok(Number(sheetTimes(3600).at(-1)) < 3600);
});

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
test("ffmpeg cuts a real video", { skip: !ffmpeg }, async () => {
  const file = join(root, "real.media");
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "testsrc=s=320x240:d=4:r=10"],
    ...["-f", "lavfi", "-i", "sine=d=4", "-c:v", "mpeg4", "-f", "mp4", file],
  ]);
  const info = await ffmpegFrames.probe(file);
  assert.deepEqual([info.hasAudio, info.hasVideo], [true, true]);
  assert.ok(Math.abs(info.duration - 4) < 0.2);
  const sheet = await ffmpegFrames.sheet(file, info, root);
  assert.equal(sheet.times.length, 3);
  const still = await ffmpegFrames.probe(sheet.path);
  assert.deepEqual(still, { duration: 0, hasAudio: false, hasVideo: true });
  await assert.rejects(ffmpegFrames.frame(file, 99, join(root, "none.jpg")), {
    message: "no frame at 99 s",
  });
});
