import { mediaIds, understandMedia } from "./api/understand-media.ts";
import { ENV_PREFIX } from "./constants.ts";
import { type CallOwner, connectOwners, textOf } from "./owner-client.ts";
import type { Config } from "./utils/config.ts";
import { errorMessage } from "./utils/errors.ts";
import { writeError } from "./utils/logger.ts";

/** Chats whose media is digested as it arrives: `account:chatId`, comma-separated. */
export const WARM_CHATS_ENV = `${ENV_PREFIX}_WARM_CHATS`;

const POLL_MS = 20_000;
const LOOK_BACK = 10;
const MAX_ATTEMPTS = 2;
const MAX_SECONDS = 10 * 60;

export interface WarmChat {
  account: string;
  chatId: string;
}

export function parseWarmChats(value: string | undefined): WarmChat[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf(":");
      if (at < 1 || at === entry.length - 1) {
        throw new Error(`${WARM_CHATS_ENV} takes account:chatId pairs, comma-separated`);
      }
      return { account: entry.slice(0, at), chatId: entry.slice(at + 1) };
    });
}

/**
 * One look at the latest messages of a chat, digesting media not seen before.
 *
 * `attempts` outlives the look: a message that keeps failing is left alone
 * instead of being downloaded every time.
 */
export async function warmChat(params: {
  chat: WarmChat;
  callOwner: CallOwner;
  attempts: Map<string, number>;
  digest?: typeof understandMedia;
}): Promise<void> {
  const { chat, callOwner, attempts, digest = understandMedia } = params;
  const call = async (tool: string, args: Record<string, unknown>) =>
    textOf(await callOwner(chat.account, tool, args));
  const listing = await call("telegram-read-messages", {
    chatId: chat.chatId,
    limit: LOOK_BACK,
  });
  if (/^Error:/.test(listing)) throw new Error(listing.replace(/^Error:\s*/, ""));

  for (const messageId of mediaIds(listing)) {
    const key = `${chat.account}:${chat.chatId}:${messageId}`;
    const tried = attempts.get(key) ?? 0;
    if (tried >= MAX_ATTEMPTS) continue;
    attempts.set(key, tried + 1);
    try {
      const result = await digest({ ...chat, messageId, call, maxSeconds: MAX_SECONDS });
      if (!result.speechError && !result.framesError) attempts.set(key, MAX_ATTEMPTS);
    } catch (error) {
      writeError(`[warm] message ${messageId}: ${errorMessage(error)}`);
    }
  }
}

/** Start watching the configured chats; returns the way to stop. */
export async function startWarming(config: Config): Promise<() => void> {
  let chats: WarmChat[];
  try {
    chats = parseWarmChats(process.env[WARM_CHATS_ENV]);
  } catch (error) {
    writeError(`[warm] off: ${errorMessage(error)}`);
    return () => {};
  }
  if (chats.length === 0) return () => {};

  const callOwner = await connectOwners(config);
  const attempts = new Map<string, number>();
  const lastError = new Map<WarmChat, string>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const look = async () => {
    for (const chat of chats) {
      if (stopped) return;
      try {
        await warmChat({ chat, callOwner, attempts });
        lastError.delete(chat);
      } catch (error) {
        // The owner takes a while to connect: say a reason once, not every look.
        const reason = errorMessage(error);
        if (lastError.get(chat) !== reason) writeError(`[warm] ${reason}`);
        lastError.set(chat, reason);
      }
    }
    if (!stopped) timer = setTimeout(look, POLL_MS).unref();
  };
  timer = setTimeout(look, POLL_MS).unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
