import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as zm from "zod/mini";
import {
  framesAt,
  type MediaDigest,
  understandMedia,
  withKnownSpeech,
} from "./api/understand-media.ts";
import { SHEET_COLUMNS } from "./media-frames.ts";
import { errorMessage } from "./utils/errors.ts";

export const UNDERSTAND_MEDIA_TOOL = "telegram-understand-media";
const MAX_FRAMES_AT = 6;

/** The words that go with the picture: what it is, what was said, what is where. */
export function describeDigest(digest: MediaDigest): string {
  const kind = digest.hasVideo ? (digest.duration > 0 ? "video" : "picture") : "audio";
  const lines = [digest.duration > 0 ? `${kind}, ${digest.duration.toFixed(1)} s` : kind];
  if (digest.speechError) lines.push("", `Speech failed: ${digest.speechError}`);
  else if (digest.hasAudio) {
    lines.push("", "Speech:", digest.speech || "(no speech recognized)");
  } else if (digest.duration > 0) lines.push("", "No audio track");
  if (digest.framesError) lines.push("", `Frames failed: ${digest.framesError}`);
  else if (digest.times.length > 1) {
    lines.push("", "Frames in the picture, seconds, left to right:");
    for (let i = 0; i < digest.times.length; i += SHEET_COLUMNS) {
      const row = digest.times.slice(i, i + SHEET_COLUMNS);
      lines.push(`row ${i / SHEET_COLUMNS + 1}: ${row.join(", ")}`);
    }
  }
  return lines.join("\n");
}

const image = (jpeg: Buffer) => ({
  type: "image" as const,
  data: jpeg.toString("base64"),
  mimeType: "image/jpeg",
});
const words = (text: string) => ({ type: "text" as const, text });

/** Add the speech we already know to a `telegram-read-messages` result. */
export async function showKnownSpeech(
  result: unknown,
  account: string,
  chatId: string,
): Promise<unknown> {
  const { content, isError } = (result ?? {}) as {
    content?: { type: string; text?: string }[];
    isError?: boolean;
  };
  if (isError || !Array.isArray(content)) return result;
  const parts = content.map(async (part) =>
    part.type === "text" && part.text
      ? { ...part, text: await withKnownSpeech(part.text, { account, chatId }) }
      : part,
  );
  return { ...(result as object), content: await Promise.all(parts) };
}

export function registerUnderstandMedia(params: {
  server: McpServer;
  accountArg: zm.ZodMiniOptional<zm.ZodMiniString>;
  resolveAccount: (named: unknown) => string;
  call: (account: string, tool: string, args: Record<string, unknown>) => Promise<string>;
}): void {
  const { server, accountArg, resolveAccount, call } = params;

  server.registerTool(
    UNDERSTAND_MEDIA_TOOL,
    {
      description:
        "Hear and see a voice message, video note, video, audio or photo in one call: speech with timestamps plus one picture of frames with the second of each. " +
        "Use it first for any [voice], [video message], [video] or [audio]. Nothing to download. Results are cached per message. " +
        "Something in the picture is too small to read: call again with `at` for full-size frames",
      inputSchema: zm.object({
        account: accountArg,
        chatId: zm.string().register(zm.globalRegistry, {
          description: "Chat ID or username",
        }),
        messageId: zm.number().register(zm.globalRegistry, {
          description: "ID of the message holding the media",
        }),
        at: zm.optional(
          zm
            .array(zm.number().check(zm.minimum(0)))
            .check(zm.minLength(1), zm.maxLength(MAX_FRAMES_AT))
            .register(zm.globalRegistry, {
              description: `Return only full-size frames at these seconds, up to ${MAX_FRAMES_AT}`,
            }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args: {
      account?: string;
      chatId: string;
      messageId: number;
      at?: number[];
    }) => {
      try {
        const account = resolveAccount(args.account);
        const source = {
          account,
          chatId: args.chatId,
          messageId: args.messageId,
          call: (tool: string, toolArgs: Record<string, unknown>) =>
            call(account, tool, toolArgs),
        };
        if (args.at) {
          const frames = await framesAt({ ...source, at: args.at });
          return {
            content: frames.flatMap(({ at, jpeg }) => [words(`${at} s`), image(jpeg)]),
          };
        }
        const digest = await understandMedia(source);
        const text = words(describeDigest(digest));
        if (!digest.sheet) return { content: [text] };
        return { content: [text, image(await readFile(digest.sheet))] };
      } catch (error) {
        return { content: [words(`Error: ${errorMessage(error)}`)], isError: true };
      }
    },
  );
}
