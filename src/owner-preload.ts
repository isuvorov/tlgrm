import { realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { EXPORT_TOOL } from "./export-format.ts";
import { downloadMediaToFile } from "./owner-download.ts";
import {
  type ExportRequest,
  exportHistory,
  type HistoryService,
} from "./owner-export.ts";
import { withJobs } from "./owner-jobs.ts";
import { type GetReplies, withReplyFallback } from "./owner-replies.ts";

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
  prototype: {
    extractMediaInfo?: Extract;
    downloadMedia?: unknown;
    getReplies?: GetReplies;
  };
}

async function ownerServer(
  packageFile: string,
): Promise<{ prototype: { registerTool: RegisterTool } }> {
  const sdk = findPackageJSON("@modelcontextprotocol/sdk", pathToFileURL(packageFile));
  if (!sdk) throw new Error("MCP SDK of the package not found");
  const file = join(dirname(sdk), "dist", "esm", "server", "mcp.js");
  const { McpServer } = await import(pathToFileURL(file).href);
  return McpServer;
}

async function patchJobs(packageFile: string): Promise<void> {
  const { prototype } = await ownerServer(packageFile);
  const registerTool = prototype.registerTool;
  prototype.registerTool = function (name, config, handler) {
    return registerTool.call(this, name, config, withJobs(handler));
  };
}

const EXPORT_NEIGHBOUR = "telegram-read-messages";

async function patchExport(packageFile: string): Promise<void> {
  const { TelegramService } = (await import(pathToFileURL(packageFile).href)) as {
    TelegramService?: { prototype: { loadSession?: () => Promise<boolean> } };
  };
  const proto = TelegramService?.prototype;
  const loadSession = proto?.loadSession;
  if (!proto || !loadSession) throw new Error("loadSession not found");
  let service: HistoryService | undefined;
  proto.loadSession = function (this: unknown) {
    service = this as HistoryService;
    return loadSession.call(this);
  };

  const { prototype } = await ownerServer(packageFile);
  const registerTool = prototype.registerTool;
  prototype.registerTool = function (name, config, handler) {
    if (name === EXPORT_NEIGHBOUR) {
      registerTool.call(this, EXPORT_TOOL, { description: "Chat history" }, (args) => {
        if (!service) throw new Error("the Telegram connection is still starting");
        return exportHistory(service, args as unknown as ExportRequest);
      });
    }
    return registerTool.call(this, name, config, handler);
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
  if (typeof proto?.getReplies === "function") {
    proto.getReplies = withReplyFallback(proto.getReplies);
  } else {
    console.error("[tlgrm] getReplies not found — replies to a reply stay an error");
  }
}

async function patchOwner(): Promise<void> {
  const cli = process.argv[1];
  if (!cli) return;
  let packageFile: string;
  try {
    packageFile = realpathSync(join(dirname(realpathSync(cli)), "telegram-client.js"));
  } catch (error) {
    // Not the package we know how to patch: the owner still runs, unpatched.
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[tlgrm] owner preload skipped — no package client: ${reason}`);
    return;
  }
  const patches = {
    "transfers stay limited to 28 seconds": patchJobs,
    "video notes stay labelled `video`": patchService,
    "chat export is unavailable": patchExport,
  };
  for (const [loss, patch] of Object.entries(patches)) {
    await patch(packageFile).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[tlgrm] owner preload failed — ${loss}: ${reason}`);
    });
  }
}

if (process.env.TLGRM_OWNER_PRELOAD === "1") await patchOwner();
