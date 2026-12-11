import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as zm from "zod/mini";
import { transcribeMedia } from "./api/transcribe-media.ts";
import { PACKAGE_NAME } from "./constants.ts";
import { registerExportChat } from "./export-tool.ts";
import {
  assertOutsideSessions,
  hasPathArgs,
  isPathKey,
  mapPathArgs,
} from "./file-args.ts";
import { type FileLinks, LINK_TTL_MS, UPLOAD_REF, UPLOAD_TTL_MS } from "./file-links.ts";
import { runJob } from "./owner-jobs.ts";
import { ACCOUNT_ENV, type Config } from "./utils/config.ts";
import { packageDistDir, socketPath } from "./utils/paths.ts";

/**
 * The supervised package's internals, imported by path.
 *
 * Its `exports` map only publishes `.`, `./service` and `./manifest`, so the
 * tool registry and the IPC client are reached through the file path instead.
 * That is a deliberate coupling to a private surface: the alternative is
 * reimplementing 181 tool schemas, and the version is pinned in this repo, so a
 * breaking rename shows up as a load error here rather than as silent drift.
 */
function packageModule(config: Config, file: string): string {
  const dist = packageDistDir(config);
  if (!dist) throw new Error(`${PACKAGE_NAME} not found next to ${config.projectDir}`);
  return join(dist, file);
}

interface IpcClientLike {
  connect(): Promise<boolean>;
  call(tool: string, args: unknown): Promise<unknown>;
  setOnDisconnect(cb: () => void): void;
}

interface RegisteredTool {
  inputSchema?: { shape?: Record<string, unknown> };
  handler: (args: Record<string, unknown>, extra?: unknown) => unknown;
}

export interface FileTransfer {
  links: FileLinks;
  origin: string;
}

const SAVE_KEYS: Record<string, string> = {
  "telegram-download-media": "downloadPath",
  "telegram-get-profile-photo": "savePath",
};

export interface TelegramToolsResult {
  /** How many Telegram tools were registered. */
  count: number;
  /** Accounts the tools can address. */
  accounts: string[];
  /** Used when a call does not name an account. */
  defaultAccount?: string;
}

/**
 * Register the package's Telegram tools on our server, forwarding every call to
 * the owner of the account the call names.
 *
 * One MCP channel for every account. Each proxied tool gets an extra optional
 * `account` argument and the handler routes to that owner's socket, so an agent
 * picks the account per call instead of the human wiring one server entry per
 * account. With a single account the argument can be omitted entirely.
 *
 * The schema extension is what makes this possible: the package's own tools
 * have no account dimension, but we already replace their handlers, so adding
 * one parameter is the same edit.
 */
export async function registerTelegramTools(params: {
  server: McpServer;
  config: Config;
  /** Accounts to expose; defaults to every discovered one. */
  accounts?: string[];
  defaultAccount?: string;
  files?: FileTransfer;
}): Promise<TelegramToolsResult> {
  const { server, config, files } = params;
  const accounts = params.accounts?.length ? params.accounts : config.accounts;
  const defaultAccount =
    params.defaultAccount ??
    process.env[ACCOUNT_ENV] ??
    (accounts.length === 1 ? accounts[0] : undefined);

  const { IpcClient } = (await import(packageModule(config, "client.js"))) as {
    IpcClient: new (opts?: { connectFn?: typeof connect }) => IpcClientLike;
  };
  const { registerTools } = (await import(packageModule(config, "tools/index.js"))) as {
    registerTools: (server: McpServer, telegram: unknown) => void;
  };
  const { TelegramService } = (await import(
    packageModule(config, "telegram-client.js")
  )) as { TelegramService: new (apiId: number, apiHash: string) => unknown };

  // Credentials are not needed: the dummy service only supplies tool schemas,
  // and every actual call is forwarded to the owner that holds the connection.
  registerTools(server, new TelegramService(0, ""));

  // One client per account, connected on first use and dropped when its socket
  // closes, so a restarted owner is picked up without restarting us.
  const clients = new Map<string, IpcClientLike>();

  const ipcFor = async (account: string): Promise<IpcClientLike> => {
    const existing = clients.get(account);
    if (existing) return existing;

    const socket = socketPath(config, account);
    // The package resolves the socket from TELEGRAM_SESSION_PATH at call time.
    // Overriding connectFn targets the account we were asked for instead, so
    // one process can speak for all of them.
    const candidate = new IpcClient({
      connectFn: (() => connect(socket)) as unknown as typeof connect,
    });
    if (!(await candidate.connect())) {
      throw new Error(
        `cannot reach the owner of "${account}" at ${socket} — start it with \`tlgrm serve\``,
      );
    }
    candidate.setOnDisconnect(() => clients.delete(account));
    clients.set(account, candidate);
    return candidate;
  };

  const callOwner = async (
    account: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    const ipc = await ipcFor(account);
    if (!hasPathArgs(args)) return ipc.call(tool, args);
    return runJob({ id: randomUUID(), args, call: (next) => ipc.call(tool, next) });
  };

  const resolveAccount = (named: unknown): string => {
    if (typeof named === "string" && named !== "") {
      if (!accounts.includes(named)) {
        throw new Error(
          `unknown account "${named}" — available: ${accounts.join(", ") || "none"}`,
        );
      }
      return named;
    }
    if (defaultAccount) return defaultAccount;
    throw new Error(
      accounts.length === 0
        ? "no accounts found — run `tlgrm login <account>` first"
        : `name the account: one of ${accounts.join(", ")} (pass it as the "account" argument)`,
    );
  };

  const accountArg = zm.optional(
    zm.string().register(zm.globalRegistry, {
      description:
        accounts.length > 1
          ? `Which Telegram account to act as: ${accounts.join(", ")}`
          : "Which Telegram account to act as; optional while there is only one",
    }),
  );

  const registry = (
    server as unknown as { _registeredTools: Record<string, RegisteredTool> }
  )._registeredTools;

  let count = 0;
  for (const [name, tool] of Object.entries(registry)) {
    // Our own supervision tools run locally and already take an account where
    // it matters; only the package's go over IPC.
    if (!name.startsWith("telegram-") || name.startsWith("telegram-daemon")) continue;

    // A tool the package registered with no parameters at all — `telegram-status`,
    // `-login`, `-logout` — still needs the account dimension, and skipping it
    // here broke them twice over: the client saw no `account` field to fill, and
    // the SDK picks the calling convention from `inputSchema` at call time
    // (`handler(extra)` instead of `handler(args, extra)`), so the argument
    // could not have arrived even if it had been sent. Giving such a tool a
    // schema of its own fixes the advertisement and the convention together.
    const schema = files
      ? remoteSchema(tool.inputSchema, SAVE_KEYS[name])
      : tool.inputSchema;
    Object.assign(tool, {
      // zod 4 mini has no `.extend` method; the functional form is the API.
      inputSchema: schema
        ? zm.extend(schema as never, { account: accountArg })
        : zm.object({ account: accountArg }),
    });

    Object.assign(tool, {
      handler: async (args: Record<string, unknown> = {}) => {
        const { account, ...rest } = args;
        const target = resolveAccount(account);
        if (!files) {
          mapPathArgs(rest, (path) => {
            assertOutsideSessions(path, config.sessionBase);
            return path;
          });
          return callOwner(target, name, rest);
        }

        const saveKey = SAVE_KEYS[name];
        if (saveKey) {
          return downloadByLink({
            files,
            stem: String(rest.messageId ?? `${rest.entityId}-photo`),
            save: (path) => callOwner(target, name, { ...rest, [saveKey]: path }),
          });
        }

        const withFiles = mapPathArgs(rest, (ref, key) => {
          if (typeof ref !== "string" || !ref.startsWith(UPLOAD_REF)) {
            throw new Error(
              `${key} takes "${UPLOAD_REF}…" from ${UPLOAD_LINK_TOOL}, not a path: this server has its own disk`,
            );
          }
          return files.links.resolveUpload(ref);
        });
        return callOwner(target, name, withFiles);
      },
    });
    if (files && SAVE_KEYS[name]) {
      Object.assign(tool, { description: DOWNLOAD_DESCRIPTIONS[name] });
    }
    count += 1;
  }

  // Registered after the loop on purpose: it runs here, on the owner's host,
  // and only uses the owner for the download.
  registerTranscribeMedia({
    server,
    accountArg,
    resolveAccount,
    call: async (account, tool, args) => textOf(await callOwner(account, tool, args)),
  });

  registerExportChat({
    server,
    sessionBase: config.sessionBase,
    files,
    accountArg,
    resolveAccount,
    call: callOwner,
  });

  if (files) registerUploadLink(server, files);

  return { count, accounts, defaultAccount };
}

export const UPLOAD_LINK_TOOL = "telegram-create-upload-link";

const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`;

const DOWNLOAD_DESCRIPTIONS: Record<string, string> = {
  "telegram-download-media": `Get a one-time link to the media of a Telegram message: photo, video, document, voice. Valid for ${minutes(LINK_TTL_MS)}, needs no token. Fetch it with curl, then open the file on your machine`,
  "telegram-get-profile-photo": `Get a one-time link to the profile photo of a Telegram user, group or channel. Valid for ${minutes(LINK_TTL_MS)}, needs no token. Fetch it with curl, then open the file on your machine`,
};

type ToolSchema = RegisteredTool["inputSchema"];

function remoteSchema(schema: ToolSchema, saveKey?: string): ToolSchema {
  if (!schema?.shape) return schema;
  if (saveKey) return zm.omit(schema as never, { [saveKey]: true } as never);

  const uploadArg = () =>
    zm.string().register(zm.globalRegistry, {
      description: `"${UPLOAD_REF}…" returned by ${UPLOAD_LINK_TOOL}. Local paths and URLs are rejected`,
    });
  const replaced: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema.shape)) {
    if (isPathKey(key)) {
      replaced[key] = isOptional(field) ? zm.optional(uploadArg()) : uploadArg();
    }
    const item = (field as { element?: ToolSchema }).element;
    if (item?.shape && Object.keys(item.shape).some(isPathKey)) {
      replaced[key] = zm
        .array(remoteSchema(item) as never)
        .check(zm.minLength(2), zm.maxLength(10));
    }
  }
  if (Object.keys(replaced).length === 0) return schema;
  return zm.extend(schema as never, replaced as never);
}

function isOptional(field: unknown): boolean {
  return (field as { _zod?: { def?: { type?: string } } })._zod?.def?.type === "optional";
}

async function downloadByLink(params: {
  files: FileTransfer;
  stem: string;
  save: (path: string) => Promise<unknown>;
}): Promise<unknown> {
  const { files, stem, save } = params;
  let result: unknown;
  const link = await files.links.offerDownload(stem, async (path) => {
    result = await save(path);
  });
  if (!link) return result;
  const url = `${files.origin}${link.path}`;
  const text = [
    `${link.name} · ${link.mimeType} · ${link.size} bytes`,
    url,
    `One-time link, valid for ${minutes(LINK_TTL_MS)}: curl -fsS -o "${link.name}" "${url}"`,
  ].join("\n");
  return { content: [{ type: "text", text }] };
}

function registerUploadLink(server: McpServer, files: FileTransfer): void {
  server.registerTool(
    UPLOAD_LINK_TOOL,
    {
      description: `Get a one-time link to upload a file from your machine, valid for ${minutes(LINK_TTL_MS)}. Send the file with curl, then pass the returned "${UPLOAD_REF}…" as filePath or photoPath to telegram-send-file, -send-album, -send-voice and other tools that take a file. The uploaded file is kept for ${minutes(UPLOAD_TTL_MS)}`,
      inputSchema: zm.object({
        fileName: zm.string().check(zm.minLength(1)).register(zm.globalRegistry, {
          description:
            "File name with extension, e.g. photo.jpg. Telegram shows it and picks photo, video or document by the extension",
        }),
      }),
    },
    async ({ fileName }: { fileName: string }) => {
      const link = await files.links.offerUpload(fileName);
      const url = `${files.origin}${link.path}`;
      const text = [
        `file: ${link.ref}`,
        `Upload first, one time, within ${minutes(LINK_TTL_MS)}: curl -fsS -T "<local path>" "${url}"`,
        `Then pass ${link.ref} as the file argument`,
      ].join("\n");
      return { content: [{ type: "text" as const, text }] };
    },
  );
}

/** Text of a tool result coming back over IPC, `Error: …` included. */
function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)
    ?.content;
  return (content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

export const TRANSCRIBE_MEDIA_TOOL = "telegram-transcribe-media";

/**
 * `telegram-transcribe-media`: a voice, video note, audio or video message →
 * text, transcribed by brfly on this host. The media never reaches the caller,
 * and a repeated call returns the cached text.
 */
function registerTranscribeMedia(params: {
  server: McpServer;
  accountArg: zm.ZodMiniOptional<zm.ZodMiniString>;
  resolveAccount: (named: unknown) => string;
  call: (account: string, tool: string, args: Record<string, unknown>) => Promise<string>;
}): void {
  const { server, accountArg, resolveAccount, call } = params;
  const fail = (text: string) => ({
    content: [{ type: "text" as const, text: `Error: ${text}` }],
    isError: true,
  });

  server.registerTool(
    TRANSCRIBE_MEDIA_TOOL,
    {
      description:
        "Transcribe a voice message, video note, audio or video to text on the Telegram host (GigaAM via brfly; Russian + English). " +
        "Returns the text only — the file never leaves the host. Results are cached per message. No Premium needed.",
      inputSchema: zm.object({
        account: accountArg,
        chatId: zm.string().register(zm.globalRegistry, {
          description: "Chat ID or username",
        }),
        messageId: zm.number().register(zm.globalRegistry, {
          description: "ID of the message holding the voice, video note, audio or video",
        }),
        srt: zm.optional(
          zm.boolean().register(zm.globalRegistry, {
            description: "Return SRT subtitles with timestamps instead of plain text",
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args: {
      account?: string;
      chatId: string;
      messageId: number;
      srt?: boolean;
    }) => {
      try {
        const account = resolveAccount(args.account);
        const result = await transcribeMedia({
          account,
          chatId: args.chatId,
          messageId: args.messageId,
          srt: args.srt,
          call: (tool, toolArgs) => call(account, tool, toolArgs),
        });
        return {
          content: [
            { type: "text" as const, text: result.text || "(no speech recognized)" },
          ],
        };
      } catch (error) {
        // The message only, never a stack trace.
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );
}
