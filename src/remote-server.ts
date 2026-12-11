import { ENV_PREFIX } from "./constants.ts";
import { errorMessage } from "./utils/errors.ts";

export const MCP_URL_ENV = `${ENV_PREFIX}_MCP_URL`;
export const MCP_TOKEN_ENV = `${ENV_PREFIX}_MCP_TOKEN`;

const CALL_TIMEOUT_MS = 4 * 60_000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

interface ToolResult {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface RpcResponse {
  result?: ToolResult;
  error?: { message?: string };
}

export interface RemoteServer {
  origin: string;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  download(link: string): Promise<string>;
}

export function connectRemote(options: { url?: string; token?: string }): RemoteServer {
  const address = options.url ?? process.env[MCP_URL_ENV] ?? "";
  const token = (options.token ?? process.env[MCP_TOKEN_ENV] ?? "").trim();
  if (!address) {
    throw new Error(
      `${MCP_URL_ENV} is not set: put the address of the ${ENV_PREFIX.toLowerCase()} server there, e.g. https://tg.example.com/mcp`,
    );
  }
  if (!token) {
    throw new Error(
      `${MCP_TOKEN_ENV} is not set: put the bearer token of the server there`,
    );
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error(
      `${MCP_TOKEN_ENV} holds characters that a bearer token cannot contain`,
    );
  }
  const url = checkAddress(address);
  const { origin } = url;

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const response = await request(origin, url, {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    if (response.status === 401) {
      throw new Error(`${origin} rejected the token from ${MCP_TOKEN_ENV}`);
    }
    if (!response.ok) {
      throw new Error(
        `${origin} answered HTTP ${response.status}: check ${MCP_URL_ENV} and the server`,
      );
    }
    const { result, error } = parseRpc(await readText(origin, response), origin);
    const text = (result?.content ?? []).map((part) => part.text ?? "").join("\n");
    const failure = error?.message ?? (result?.isError ? text : undefined);
    if (failure !== undefined) {
      if (isMissingTool(failure, name)) {
        throw new Error(
          `${origin} has no ${name} tool: update ${ENV_PREFIX.toLowerCase()} on the server`,
        );
      }
      throw new Error(failure.replace(/^Error:\s*/, ""));
    }
    return result?.structuredContent;
  };

  const download = async (link: string) => {
    const response = await request(origin, new URL(link), {});
    if (!response.ok) {
      throw new Error(`the one-time link of ${origin} answered HTTP ${response.status}`);
    }
    return readText(origin, response);
  };

  return { origin, callTool, download };
}

function checkAddress(address: string): URL {
  if (!URL.canParse(address)) throw new Error(`${MCP_URL_ENV} is not a valid URL`);
  const url = new URL(address);
  if (url.username || url.password) {
    throw new Error(
      `${MCP_URL_ENV} must not contain a login or a password: the token goes to ${MCP_TOKEN_ENV}`,
    );
  }
  const secure = url.protocol === "https:";
  const local = url.protocol === "http:" && LOOPBACK.has(url.hostname);
  if (!secure && !local) {
    throw new Error(
      `${MCP_URL_ENV} must start with https://, plain http is allowed for localhost only`,
    );
  }
  return url;
}

async function request(origin: string, url: URL, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  } catch (error) {
    throw unreachable(origin, error);
  }
}

async function readText(origin: string, response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw unreachable(origin, error);
  }
}

function unreachable(origin: string, error: unknown): Error {
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  const reason = cause?.code ?? cause?.message ?? errorMessage(error);
  return new Error(`cannot reach ${origin}: ${reason}`);
}

function parseRpc(body: string, origin: string): RpcResponse {
  try {
    return JSON.parse(body.match(/^data:(.*)$/m)?.[1] ?? body) as RpcResponse;
  } catch {
    throw new Error(`${origin} did not answer as an MCP server: check ${MCP_URL_ENV}`);
  }
}

function isMissingTool(message: string, name: string): boolean {
  return message.includes(name) && /not found|unknown tool/i.test(message);
}
