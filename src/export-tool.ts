import { isAbsolute } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as zm from "zod/mini";
import { EXPORT_TOOL, type ExportSummary, JSONL } from "./export-format.ts";
import { assertOutsideSessions } from "./file-args.ts";
import { type DownloadLink, LINK_TTL_MS } from "./file-links.ts";
import { UNKNOWN_OUTCOME } from "./owner-jobs.ts";
import type { FileTransfer } from "./telegram-tools.ts";
import { errorMessage } from "./utils/errors.ts";

interface ExportArgs {
  account?: string;
  chatId: string;
  afterId?: number;
  savePath?: string;
}

export function registerExportChat(params: {
  server: McpServer;
  sessionBase: string;
  files?: FileTransfer;
  accountArg: zm.ZodMiniOptional<zm.ZodMiniString>;
  resolveAccount: (named: unknown) => string;
  call: (
    account: string,
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
}): void {
  const { server, sessionBase, files, accountArg, resolveAccount, call } = params;

  const readHistory = async (args: ExportArgs, savePath: string) => {
    const account = resolveAccount(args.account);
    const { chatId, afterId } = args;
    try {
      return (await call(account, EXPORT_TOOL, {
        chatId,
        afterId,
        savePath,
      })) as ExportSummary;
    } catch (error) {
      throw explainOwnerError(error, account);
    }
  };

  const saveByLink = async (args: ExportArgs, { links, origin }: FileTransfer) => {
    let summary: ExportSummary | undefined;
    const stem = `${args.chatId.replace(/^@/, "")}-after-${args.afterId ?? 0}`;
    const link = await links.offerDownload(
      stem,
      async (path) => {
        summary = await readHistory(args, path);
      },
      JSONL,
    );
    return { summary: summary as unknown as ExportSummary, link, origin };
  };

  const saveByPath = async (args: ExportArgs) => {
    const savePath = args.savePath ?? "";
    if (!isAbsolute(savePath)) throw new Error("savePath must be an absolute path");
    assertOutsideSessions(savePath, sessionBase);
    return { summary: await readHistory(args, savePath), savePath };
  };

  server.registerTool(
    EXPORT_TOOL,
    {
      description:
        `Export the history of a Telegram chat, oldest first, as a JSONL file: ${files ? `returns a message count, an id range and a one-time link valid for ${LINK_TTL_MS / 60_000} minutes` : "writes it to savePath and returns a message count and an id range"}. ` +
        "Reads only, downloads no media. One call runs for about 45 seconds; when messages remain, the answer names the afterId for the next call",
      inputSchema: zm.object({
        account: accountArg,
        chatId: zm.string().check(zm.minLength(1)).register(zm.globalRegistry, {
          description: "Chat ID or username",
        }),
        afterId: zm.optional(
          zm.int().check(zm.nonnegative()).register(zm.globalRegistry, {
            description:
              "Only messages after this message ID; omit to start from the first message",
          }),
        ),
        ...(files
          ? {}
          : {
              savePath: zm.string().register(zm.globalRegistry, {
                description: "Absolute path of the new .jsonl file",
              }),
            }),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (input) => {
      const args = input as ExportArgs;
      try {
        const { summary, ...target } = files
          ? await saveByLink(args, files)
          : await saveByPath(args);
        const url =
          "link" in target && target.link
            ? `${target.origin}${target.link.path}`
            : undefined;
        const where = "link" in target ? linkLines(target.link, url) : [target.savePath];
        return {
          content: [{ type: "text" as const, text: describe(summary, where) }],
          structuredContent: { ...summary, ...(url ? { url } : {}) },
        };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${errorMessage(error)}` }],
          isError: true,
        };
      }
    },
  );
}

function linkLines(link: DownloadLink | undefined, url: string | undefined): string[] {
  if (!link || !url) return [];
  return [
    url,
    `One-time link, valid for ${LINK_TTL_MS / 60_000} minutes: curl -fsS -o "${link.name}" "${url}"`,
  ];
}

function describe(summary: ExportSummary, where: string[]): string {
  const { count, firstId, lastId, complete, retryAfterSeconds, stopped } = summary;
  const lines =
    count > 0
      ? [
          `${count} messages, ids ${firstId}..${lastId}, one JSON object per line`,
          ...where,
        ]
      : [`No messages read after id ${lastId}`];
  if (complete) return [...lines, "The end of the history is reached"].join("\n");
  if (stopped) lines.push(`Stopped early: ${stopped}`);
  if (retryAfterSeconds !== undefined) {
    lines.push(`Telegram asks to wait ${retryAfterSeconds} seconds before the next call`);
  }
  return [...lines, `More messages may remain: call again with afterId ${lastId}`].join(
    "\n",
  );
}

function explainOwnerError(error: unknown, account: string): Error {
  const message = errorMessage(error);
  if (message.startsWith("Unknown tool")) {
    return new Error(
      `the owner of "${account}" cannot export chats: restart it with this version of tlgrm, and see its log if that does not help`,
    );
  }
  if (message.includes(UNKNOWN_OUTCOME) || message.startsWith("IPC ")) {
    return new Error(
      "the Telegram connection restarted during the export: repeat the call, nothing was changed",
    );
  }
  return new Error(message);
}
