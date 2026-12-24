import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { BIN_NAME } from "./constants.ts";

const run = promisify(execFile);

const TOOL_TIMEOUT_MS = 60_000;
/** The file comes from a chat: never let a crafted one make ffmpeg open a URL. */
const LOCAL_ONLY = ["-protocol_whitelist", "file"];
export const SHEET_COLUMNS = 3;
const MAX_SHEET_FRAMES = 12;
const SECONDS_PER_FRAME = 3;

export interface MediaInfo {
  /** Seconds; 0 for a still picture. */
  duration: number;
  hasAudio: boolean;
  hasVideo: boolean;
}

export interface FrameSheet {
  /** JPEG holding every frame, left to right, top to bottom. */
  path: string;
  /** Second of the recording each frame was taken at, in sheet order. */
  times: number[];
}

/** What a media file holds and how to cut pictures out of it. */
export interface FrameTools {
  probe(file: string): Promise<MediaInfo>;
  sheet(file: string, info: MediaInfo, dir: string): Promise<FrameSheet>;
  frame(file: string, at: number, output: string): Promise<void>;
}

async function tool(name: "ffmpeg" | "ffprobe", args: string[]): Promise<string> {
  try {
    const { stdout } = await run(name, args, { timeout: TOOL_TIMEOUT_MS });
    return stdout;
  } catch (error) {
    const { code, killed, stderr } = error as {
      code?: unknown;
      killed?: boolean;
      stderr?: string;
    };
    if (code === "ENOENT")
      throw new Error(`${name} is not installed on the ${BIN_NAME} host`);
    if (killed) throw new Error(`${name} ran past ${TOOL_TIMEOUT_MS / 1000} s`);
    throw new Error(stderr?.trim().split("\n").at(-1) || `${name} failed`);
  }
}

/** Seconds to look at: evenly spread, each in the middle of its own stretch. */
export function sheetTimes(duration: number): number[] {
  if (duration <= 0) return [0];
  const wanted = Math.ceil(duration / SECONDS_PER_FRAME / SHEET_COLUMNS) * SHEET_COLUMNS;
  const count = Math.min(MAX_SHEET_FRAMES, wanted);
  return Array.from(
    { length: count },
    (_, i) => Math.round(((i + 0.5) * duration * 10) / count) / 10,
  );
}

async function cut(
  file: string,
  at: number,
  output: string,
  box: number,
): Promise<boolean> {
  const scale = `scale=w='min(${box},iw)':h='min(${box},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
  await tool("ffmpeg", [
    ...["-nostdin", "-v", "error", ...LOCAL_ONLY, "-ss", String(at), "-i", file],
    ...["-map", "0:V:0", "-frames:v", "1", "-vf", scale, "-q:v", "3", "-y", output],
  ]).catch((error: Error) => {
    // Past the last frame: ffmpeg 5 writes nothing and exits with 0, newer
    // versions call it a failure.
    if (!/Nothing was written|received no packets/.test(error.message)) throw error;
  });
  return existsSync(output);
}

export const ffmpegFrames: FrameTools = {
  async probe(file) {
    const out = await tool("ffprobe", [
      ...["-v", "error", ...LOCAL_ONLY, "-of", "json", "-show_entries"],
      "format=duration,format_name:stream=codec_type:stream_disposition=attached_pic",
      file,
    ]);
    const { format, streams = [] } = JSON.parse(out) as {
      format?: { duration?: string; format_name?: string };
      streams?: { codec_type?: string; disposition?: { attached_pic?: number } }[];
    };
    const still = /image2|_pipe/.test(format?.format_name ?? "");
    return {
      duration: still ? 0 : Number(format?.duration) || 0,
      hasAudio: streams.some((s) => s.codec_type === "audio"),
      // A cover inside an mp3 is a video stream too, and nothing to watch.
      hasVideo: streams.some(
        (s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1,
      ),
    };
  },

  async sheet(file, info, dir) {
    const path = join(dir, "sheet.jpg");
    const wanted = sheetTimes(info.duration);
    if (wanted.length === 1) {
      if (!(await cut(file, 0, path, 1280))) throw new Error("no picture in the file");
      return { path, times: wanted };
    }
    const times: number[] = [];
    for (const at of wanted) {
      const name = `sheet-${String(times.length).padStart(2, "0")}.jpg`;
      if (await cut(file, at, join(dir, name), 480)) times.push(at);
    }
    if (times.length === 0) throw new Error("no picture in the file");
    const rows = Math.ceil(times.length / SHEET_COLUMNS);
    await tool("ffmpeg", [
      ...["-nostdin", "-v", "error", "-i", join(dir, "sheet-%02d.jpg")],
      ...[
        "-vf",
        `tile=${SHEET_COLUMNS}x${rows}`,
        "-frames:v",
        "1",
        "-q:v",
        "4",
        "-y",
        path,
      ],
    ]);
    return { path, times };
  },

  async frame(file, at, output) {
    if (!(await cut(file, at, output, 1280))) throw new Error(`no frame at ${at} s`);
  },
};
