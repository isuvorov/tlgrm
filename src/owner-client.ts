import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { join } from "node:path";
import { PACKAGE_NAME } from "./constants.ts";
import { hasPathArgs } from "./file-args.ts";
import { runJob } from "./owner-jobs.ts";
import type { Config } from "./utils/config.ts";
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
export function packageModule(config: Config, file: string): string {
  const dist = packageDistDir(config);
  if (!dist) throw new Error(`${PACKAGE_NAME} not found next to ${config.projectDir}`);
  return join(dist, file);
}

interface IpcClientLike {
  connect(): Promise<boolean>;
  call(tool: string, args: unknown): Promise<unknown>;
  setOnDisconnect(cb: () => void): void;
}

export type CallOwner = (
  account: string,
  tool: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

/** Calls into the connection owners of every account. */
export async function connectOwners(config: Config): Promise<CallOwner> {
  const { IpcClient } = (await import(packageModule(config, "client.js"))) as {
    IpcClient: new (opts?: { connectFn?: typeof connect }) => IpcClientLike;
  };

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

  return async (account, tool, args) => {
    const ipc = await ipcFor(account);
    if (!hasPathArgs(args)) return ipc.call(tool, args);
    return runJob({ id: randomUUID(), args, call: (next) => ipc.call(tool, next) });
  };
}

/** Text of a tool result coming back over IPC, `Error: …` included. */
export function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)
    ?.content;
  return (content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}
