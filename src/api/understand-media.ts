import { existsSync } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BIN_NAME } from "../constants.ts";
import { type FrameTools, ffmpegFrames, type MediaInfo } from "../media-frames.ts";
import { errorMessage } from "../utils/errors.ts";
import {
  type CallTool,
  cachePath,
  explainDownloadError,
  TranscribeError,
  type Transcriber,
  transcribeMedia,
  transcriptsDir,
} from "./transcribe-media.ts";

/**
 * Everything an agent needs to know about a voice, video note or video, from
 * one download: the speech with timestamps and one picture made of frames.
 *
 * The two halves fail separately: a broken picture never costs the text.
 */
export interface UnderstandMediaOptions {
  account: string;
  chatId: string;
  messageId: number;
  call: CallTool;
  cacheDir?: string;
  transcribe?: Transcriber;
  frames?: FrameTools;
  /** Longer recordings are refused; for work nobody asked for yet. */
  maxSeconds?: number;
}

export interface MediaDigest extends MediaInfo {
  /** SRT; empty when there is no speech. */
  speech: string;
  speechError?: string;
  /** JPEG file with the frames, absent for audio. */
  sheet?: string;
  times: number[];
  framesError?: string;
  cached: boolean;
}

type Stored = MediaInfo & { times: number[] };

interface MessageRef {
  cacheDir: string;
  account: string;
  chatId: string;
  messageId: number;
}

function digestPaths(ref: MessageRef) {
  const base = cachePath(ref).replace(/\.txt$/, "");
  return { meta: `${base}.json`, sheet: `${base}.jpg`, srt: `${base}.srt` };
}

async function readDigest(ref: MessageRef): Promise<MediaDigest | undefined> {
  const paths = digestPaths(ref);
  if (!existsSync(paths.meta)) return undefined;
  const stored = JSON.parse(await readFile(paths.meta, "utf8")) as Stored;
  // Deleting any file of the set is how a message is redone.
  if (stored.hasAudio && !existsSync(paths.srt)) return undefined;
  if (stored.hasVideo && !existsSync(paths.sheet)) return undefined;
  return {
    ...stored,
    speech: stored.hasAudio ? await readFile(paths.srt, "utf8") : "",
    sheet: stored.hasVideo ? paths.sheet : undefined,
    cached: true,
  };
}

async function withMedia<T>(
  params: { messageId: number; chatId: string; call: CallTool },
  use: (file: string, dir: string) => Promise<T>,
): Promise<T> {
  const { chatId, messageId, call } = params;
  const dir = await mkdtemp(join(tmpdir(), `${BIN_NAME}-digest-`));
  try {
    const file = join(dir, `${messageId}.media`);
    const reply = await call("telegram-download-media", {
      chatId,
      messageId,
      downloadPath: file,
    });
    if (/^Error:/.test(reply) || !existsSync(file)) {
      throw new TranscribeError(explainDownloadError(reply, messageId));
    }
    return await use(file, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const inFlight = new Map<string, Promise<MediaDigest>>();

export async function understandMedia(
  options: UnderstandMediaOptions,
): Promise<MediaDigest> {
  const cacheDir = options.cacheDir ?? transcriptsDir();
  const { account, chatId, messageId } = options;
  const ref = { cacheDir, account, chatId, messageId };
  const known = await readDigest(ref);
  if (known) return known;

  const key = digestPaths(ref).meta;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const job = digestFresh(options, ref);
  inFlight.set(key, job);
  try {
    return await job;
  } finally {
    inFlight.delete(key);
  }
}

function digestFresh(
  options: UnderstandMediaOptions,
  ref: MessageRef,
): Promise<MediaDigest> {
  const { messageId, maxSeconds } = options;
  const frames = options.frames ?? ffmpegFrames;
  const paths = digestPaths(ref);

  return withMedia(options, async (file, dir) => {
    let info: MediaInfo;
    try {
      info = await frames.probe(file);
    } catch (error) {
      throw new TranscribeError(
        `message ${messageId} is not audio, video or a picture: ${errorMessage(error)}`,
      );
    }
    if (!info.hasAudio && !info.hasVideo) {
      throw new TranscribeError(`message ${messageId} has nothing to hear or see`);
    }
    if (maxSeconds !== undefined && info.duration > maxSeconds) {
      throw new TranscribeError(
        `message ${messageId} is longer than ${maxSeconds} s: left for a direct call`,
      );
    }

    const digest: MediaDigest = { ...info, speech: "", times: [], cached: false };
    await mkdir(dirname(paths.meta), { recursive: true });

    const hear = async () => {
      if (!info.hasAudio) return;
      const result = await transcribeMedia({
        ...ref,
        srt: true,
        transcribe: options.transcribe,
        // Already on disk: hand it over instead of downloading twice.
        call: async (_tool, args) => {
          const target = String(args.downloadPath);
          await link(file, target).catch(() => copyFile(file, target));
          return "";
        },
      });
      digest.speech = result.text;
    };
    const see = async () => {
      if (!info.hasVideo) return;
      const sheet = await frames.sheet(file, info, dir);
      // The temp dir may be another filesystem, so copy, then rename in place.
      const partial = `${paths.sheet}.${process.pid}.partial`;
      await copyFile(sheet.path, partial);
      await rename(partial, paths.sheet);
      digest.sheet = paths.sheet;
      digest.times = sheet.times;
    };
    const [heard, seen] = await Promise.allSettled([hear(), see()]);
    if (heard.status === "rejected") digest.speechError = errorMessage(heard.reason);
    if (seen.status === "rejected") digest.framesError = errorMessage(seen.reason);

    // A failed half is not remembered, the next call tries it again.
    if (!digest.speechError && !digest.framesError) {
      const stored: Stored = { ...info, times: digest.times };
      const partial = `${paths.meta}.${process.pid}.partial`;
      await writeFile(partial, JSON.stringify(stored));
      await rename(partial, paths.meta);
    }
    return digest;
  });
}

export interface FrameAt {
  at: number;
  jpeg: Buffer;
}

/** Single frames in readable size, for the seconds the caller names. */
export function framesAt(
  options: Pick<UnderstandMediaOptions, "chatId" | "messageId" | "call" | "frames"> & {
    at: number[];
  },
): Promise<FrameAt[]> {
  const frames = options.frames ?? ffmpegFrames;
  return withMedia(options, async (file, dir) => {
    const result: FrameAt[] = [];
    for (const [index, at] of options.at.entries()) {
      const output = join(dir, `at-${index}.jpg`);
      await frames.frame(file, at, output);
      result.push({ at, jpeg: await readFile(output) });
    }
    return result;
  });
}

const MEDIA_LINE = /\[(?:voice|audio|video|video message)(?:: [^\]\n]*)?\]/;
const MESSAGE_START = /^\[#(\d+)\] \[/;
const MAX_INLINE = 1500;

function messagesOf(listing: string): string[] {
  return listing.split(/\n\n(?=\[#\d+\] \[)/);
}

/** IDs of the voices, video notes and videos in a `telegram-read-messages` reply. */
export function mediaIds(listing: string): number[] {
  return messagesOf(listing).flatMap((message) => {
    const id = MESSAGE_START.exec(message)?.[1];
    return id && MEDIA_LINE.test(message) ? [Number(id)] : [];
  });
}

function plainText(srt: string): string {
  return srt
    .split(/\n\s*\n/)
    .map((block) => block.split("\n").slice(2).join(" ").trim())
    .filter(Boolean)
    .join(" ");
}

/** Put the speech we already know under its message in a chat listing. */
export async function withKnownSpeech(
  listing: string,
  chat: { account: string; chatId: string; cacheDir?: string },
): Promise<string> {
  const cacheDir = chat.cacheDir ?? transcriptsDir();
  const lines = messagesOf(listing).map(async (message) => {
    const id = MESSAGE_START.exec(message)?.[1];
    if (!id || !MEDIA_LINE.test(message)) return message;
    const ref = { ...chat, cacheDir, messageId: Number(id) };
    const srt = await readFile(digestPaths(ref).srt, "utf8").catch(() => undefined);
    const text =
      srt === undefined
        ? await readFile(cachePath(ref), "utf8").catch(() => "")
        : plainText(srt);
    if (!text) return message;
    const short = text.length > MAX_INLINE ? `${text.slice(0, MAX_INLINE)}…` : text;
    return `${message}\n[speech] ${short}`;
  });
  return (await Promise.all(lines)).join("\n\n");
}
