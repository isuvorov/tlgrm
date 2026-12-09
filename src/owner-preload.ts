import { realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { downloadMediaToFile } from "./owner-download.ts";
import { withJobs } from "./owner-jobs.ts";

/** Label the package's media info gets for a round video message. */
export const VIDEO_NOTE_TYPE = "video_note";

interface MediaInfo {
  type: string;
  [key: string]: unknown;
}

interface TlObject {
  className?: string;
  roundMessage?: boolean;
}

interface MediaLike {
  document?: { attributes?: TlObject[] };
}

/** True for a message media whose video attribute carries `roundMessage`. */
export function isVideoNote(media: unknown): boolean {
  const attributes = (media as MediaLike | undefined)?.document?.attributes;
  if (!Array.isArray(attributes)) return false;
  return attributes.some(
    (attr) => attr?.className === "DocumentAttributeVideo" && attr.roundMessage === true,
  );
}

type Extract = (this: unknown, media: unknown) => MediaInfo | undefined;

/** Wrap `extractMediaInfo` so a round video comes back as `video_note`. */
export function withVideoNotes(original: Extract): Extract {
  return function (this: unknown, media: unknown) {
    const info = original.call(this, media);
    if (info?.type === "video" && isVideoNote(media)) {
      return { ...info, type: VIDEO_NOTE_TYPE };
    }
    return info;
  };
}

type RegisterTool = (
  this: unknown,
  name: string,
  config: unknown,
  handler: (args: Record<string, unknown>, extra?: unknown) => unknown,
) => unknown;

interface ServiceClass {
  prototype: { extractMediaInfo?: Extract; downloadMedia?: unknown };
}

async function patchJobs(packageFile: string): Promise<void> {
  const sdk = findPackageJSON("@modelcontextprotocol/sdk", pathToFileURL(packageFile));
  if (!sdk) throw new Error("MCP SDK of the package not found");
  const file = join(dirname(sdk), "dist", "esm", "server", "mcp.js");
  const { McpServer } = (await import(pathToFileURL(file).href)) as {
    McpServer: { prototype: { registerTool: RegisterTool } };
  };
  const registerTool = McpServer.prototype.registerTool;
  McpServer.prototype.registerTool = function (name, config, handler) {
    return registerTool.call(this, name, config, withJobs(handler));
  };
}

async function patchService(packageFile: string): Promise<void> {
  const { TelegramService } = (await import(pathToFileURL(packageFile).href)) as {
    TelegramService?: ServiceClass;
  };
  const proto = TelegramService?.prototype;
  if (typeof proto?.extractMediaInfo === "function") {
    proto.extractMediaInfo = withVideoNotes(proto.extractMediaInfo);
  } else {
    console.error(
      "[tlgrm] extractMediaInfo not found — video notes stay labelled `video`",
    );
  }
  if (typeof proto?.downloadMedia === "function") {
    proto.downloadMedia = downloadMediaToFile;
  } else {
    console.error("[tlgrm] downloadMedia not found — big files are held in memory");
  }
}

async function patchOwner(): Promise<void> {
  const cli = process.argv[1];
  if (!cli) return;
  const packageFile = realpathSync(
    join(dirname(realpathSync(cli)), "telegram-client.js"),
  );
  const patches = {
    "transfers stay limited to 28 seconds": patchJobs,
    "video notes stay labelled `video`": patchService,
  };
  for (const [loss, patch] of Object.entries(patches)) {
    await patch(packageFile).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[tlgrm] owner preload failed — ${loss}: ${reason}`);
    });
  }
}

if (process.env.TLGRM_OWNER_PRELOAD === "1") await patchOwner();
