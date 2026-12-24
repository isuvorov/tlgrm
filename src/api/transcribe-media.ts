import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SpeechSegment } from "brfly";
import { BIN_NAME, ENV_PREFIX } from "../constants.ts";

/**
 * Telegram voice, video note, audio or video → text, on the host that owns the
 * connection.
 *
 * The file is downloaded next to the owner, transcribed in this process with
 * the `brfly` library (GigaAM v4 through sherpa-onnx) and deleted; only the
 * text leaves. `telegram-download-media` alone cannot do this for an agent on
 * another machine — the path it reports exists only here — and
 * `telegram-transcribe-audio` needs Telegram Premium.
 */

/** Calls a proxied Telegram tool on an account's owner and returns its text. */
export type CallTool = (tool: string, args: Record<string, unknown>) => Promise<string>;

/** Media file → transcript, plain text or SRT. */
export type Transcriber = (file: string, srt: boolean) => Promise<string>;

export interface TranscribeMediaOptions {
  account: string;
  chatId: string;
  messageId: number;
  /** SRT with timestamps instead of plain text. */
  srt?: boolean;
  call: CallTool;
  /** Where transcripts are kept; see `transcriptsDir()`. */
  cacheDir?: string;
  /** Speech-to-text; `brflyTranscribe` unless a test swaps it. */
  transcribe?: Transcriber;
}

export interface TranscribeMediaResult {
  text: string;
  cached: boolean;
  /** Cache file holding the text. */
  path: string;
  /** Wall time of download + transcription; 0 for a cache hit. */
  ms: number;
}

/** A failure worth showing as is: no stack, no "Error: Error:". */
export class TranscribeError extends Error {}

/** `$TLGRM_TRANSCRIPTS_DIR`, else `$XDG_DATA_HOME/tlgrm/transcripts`. */
export function transcriptsDir(env: NodeJS.ProcessEnv = process.env): string {
  const own = env[`${ENV_PREFIX}_TRANSCRIPTS_DIR`];
  if (own) return own;
  const data = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
  return join(data, BIN_NAME, "transcripts");
}

/** Cache file for one message: `<dir>/<account>/<chat>/<messageId>.txt|.srt`. */
export function cachePath(params: {
  cacheDir: string;
  account: string;
  chatId: string;
  messageId: number;
  srt?: boolean;
}): string {
  const safe = (s: string) => s.replace(/[^\w.@-]/g, "_");
  return join(
    params.cacheDir,
    safe(params.account),
    safe(params.chatId),
    `${params.messageId}.${params.srt ? "srt" : "txt"}`,
  );
}

/**
 * `brfly t`, as a library call: GigaAM v4 (pulled into brfly's models dir on
 * first use), phrases joined into paragraphs or written as SRT blocks exactly
 * the way its CLI prints them. ffmpeg is spawned by brfly to decode the media.
 *
 * Imported on first use, so starting the server or any CLI command does not
 * load it.
 */
export const brflyTranscribe: Transcriber = async (file, srt) => {
  const [{ ensureGigaamModels, transcribeWithGigaam }, quickText, { SPEECH_MODELS_DIR }] =
    await Promise.all([
      import("brfly"),
      import("brfly/commands/quickText"),
      import("brfly/config"),
    ]);
  const { formatSrtBlock, phraseSeparator } = quickText;
  const paths = await ensureGigaamModels(SPEECH_MODELS_DIR);
  const threads = Math.min(8, availableParallelism());
  let out = "";
  let index = 0;
  let prev: SpeechSegment | undefined;
  for await (const segment of transcribeWithGigaam(file, paths, threads)) {
    index += 1;
    out += srt
      ? formatSrtBlock(index, segment)
      : phraseSeparator(prev, segment) + segment.text;
    prev = segment;
  }
  return out.trim();
};

/** The package says "Error: …" in its text; turn the known cases into plain words. */
export function explainDownloadError(text: string, messageId: number): string {
  const message = text.replace(/^Error:\s*/, "");
  if (/has no media/.test(message))
    return `message ${messageId} has no media to transcribe`;
  if (/not found/.test(message)) return `message ${messageId} not found in this chat`;
  return `could not download the media of message ${messageId}: ${message}`;
}

/** brfly's failures, in words an agent can act on. */
function explainTranscribeError(error: unknown, messageId: number): string {
  const message = error instanceof Error ? error.message : String(error);
  if ((error as NodeJS.ErrnoException).code === "ENOENT" && /ffmpeg/.test(message)) {
    return `ffmpeg is not installed on the ${BIN_NAME} host — brew install ffmpeg`;
  }
  // ffmpeg with `-vn` on a file that has no audio stream: a photo, a GIF, a
  // silent video.
  if (/does not contain any stream|matches no streams/.test(message)) {
    return `message ${messageId} has no audio track to transcribe`;
  }
  const reason = message.split("\n").at(-1)?.trim() || message;
  return `transcription of message ${messageId} failed: ${reason}`;
}

// One run at a time: each holds ~0.5 GB and all CPU threads, and a second in
// parallel only makes both slower. Same message twice in flight shares one run.
let queue: Promise<unknown> = Promise.resolve();
const inFlight = new Map<string, Promise<TranscribeMediaResult>>();

function serialized<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job, job);
  queue = next.catch(() => undefined);
  return next;
}

export async function transcribeMedia(
  options: TranscribeMediaOptions,
): Promise<TranscribeMediaResult> {
  const { account, chatId, messageId, srt = false } = options;
  const cacheDir = options.cacheDir ?? transcriptsDir();
  const path = cachePath({ cacheDir, account, chatId, messageId, srt });

  if (existsSync(path)) {
    return { text: await readFile(path, "utf8"), cached: true, path, ms: 0 };
  }

  const pending = inFlight.get(path);
  if (pending) return pending;

  const job = serialized(() => transcribeFresh(options, path));
  inFlight.set(path, job);
  try {
    return await job;
  } finally {
    inFlight.delete(path);
  }
}

async function transcribeFresh(
  options: TranscribeMediaOptions,
  path: string,
): Promise<TranscribeMediaResult> {
  const { chatId, messageId, srt = false, call } = options;
  const transcribe = options.transcribe ?? brflyTranscribe;
  // A queued duplicate may find the work already done.
  if (existsSync(path)) {
    return { text: await readFile(path, "utf8"), cached: true, path, ms: 0 };
  }

  const started = Date.now();
  const work = await mkdtemp(join(tmpdir(), `${BIN_NAME}-media-`));
  try {
    const file = join(work, `${messageId}.media`);
    const downloaded = await call("telegram-download-media", {
      chatId,
      messageId,
      downloadPath: file,
    });
    if (/^Error:/.test(downloaded) || !existsSync(file)) {
      throw new TranscribeError(explainDownloadError(downloaded, messageId));
    }

    let text: string;
    try {
      text = await transcribe(file, srt);
    } catch (error) {
      throw new TranscribeError(explainTranscribeError(error, messageId));
    }

    await mkdir(dirname(path), { recursive: true });
    // Write then rename: a half-written file must never pass for a cache hit.
    const partial = `${path}.${process.pid}.partial`;
    await writeFile(partial, text);
    await rename(partial, path);
    return { text, cached: false, path, ms: Date.now() - started };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
