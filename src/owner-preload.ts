import { realpathSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { EXPORT_TOOL } from "./export-format.ts";
import {
  type ExportRequest,
  exportHistory,
  type HistoryService,
} from "./owner-export.ts";
import { withJobs } from "./owner-jobs.ts";
import { type GetReplies, withReplyFallback } from "./owner-replies.ts";
import { type Invoke, withRichText } from "./owner-rich.ts";

type RegisterTool = (
  this: unknown,
  name: string,
  config: unknown,
  handler: (args: Record<string, unknown>, extra?: unknown) => unknown,
) => unknown;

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

/** Put our export in place of the package's: it continues an earlier one. */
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
    if (name !== EXPORT_TOOL) return registerTool.call(this, name, config, handler);
    return registerTool.call(this, name, { description: "Chat history" }, (args) => {
      if (!service) throw new Error("the Telegram connection is still starting");
      return exportHistory(service, args as unknown as ExportRequest);
    });
  };
}

async function patchReplies(packageFile: string): Promise<void> {
  const { TelegramService } = (await import(pathToFileURL(packageFile).href)) as {
    TelegramService?: { prototype: { getReplies?: GetReplies } };
  };
  const { describeContent } = (await import(
    pathToFileURL(join(dirname(packageFile), "message-media.js")).href
  )) as { describeContent?: (message: unknown) => unknown };
  const proto = TelegramService?.prototype;
  if (!proto?.getReplies) throw new Error("getReplies not found");
  if (!describeContent) throw new Error("describeContent not found");
  proto.getReplies = withReplyFallback(proto.getReplies, describeContent);
}

async function patchRichText(packageFile: string): Promise<void> {
  const { TelegramClient } = createRequire(packageFile)("teleproto") as {
    TelegramClient?: { prototype: { invoke?: Invoke; getRichMessage?: unknown } };
  };
  const proto = TelegramClient?.prototype;
  if (!proto?.invoke) throw new Error("invoke not found");
  if (!proto.getRichMessage) throw new Error("getRichMessage not found");
  proto.invoke = withRichText(proto.invoke);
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
    "replies to a reply look empty": patchReplies,
    "rich messages look empty": patchRichText,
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
