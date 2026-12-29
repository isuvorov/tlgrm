import { open } from "node:fs/promises";
import {
  type ExportedMessage,
  type ExportedReaction,
  type ExportSummary,
  toJsonLine,
} from "./export-format.ts";
import { errorMessage } from "./utils/errors.ts";

const PAGE_SIZE = 100;

interface Typed {
  className?: string;
}

interface Sender extends Typed {
  title?: string;
  firstName?: string;
  lastName?: string;
  username?: string;
  usernames?: { username: string; active?: boolean }[];
  deleted?: boolean;
  id?: unknown;
}

interface DocumentAttribute extends Typed {
  roundMessage?: boolean;
  voice?: boolean;
}

interface Media extends Typed {
  document?: { attributes?: DocumentAttribute[] };
}

interface Reaction extends Typed {
  emoticon?: string;
  documentId?: unknown;
}

interface ReplyHeader {
  replyToMsgId?: number;
  replyToPeerId?: unknown;
  replyToTopId?: number;
  forumTopic?: boolean;
}

export interface HistoryMessage extends Typed {
  id: number;
  date?: number;
  message?: string;
  out?: boolean;
  senderId?: unknown;
  sender?: Sender;
  replyTo?: ReplyHeader;
  reactions?: { results?: { reaction: Reaction; count: number }[] };
  media?: Media;
  action?: Typed;
}

interface HistoryClient {
  getEntity(peer: unknown): Promise<Sender | undefined>;
  getPeerId(peer: unknown): Promise<string>;
  getMe(): Promise<Sender>;
  getMessages(
    peer: unknown,
    options: { limit: number; reverse: true; minId: number },
  ): Promise<HistoryMessage[]>;
}

export interface HistoryService {
  client?: HistoryClient | null;
  lastError?: string;
  ensureConnected(): Promise<boolean>;
  resolvePeerToRead(chatId: string): Promise<unknown>;
  markUnhealthy?(reason: string): void;
}

export interface ExportRequest {
  chatId: string;
  afterId?: number;
  savePath: string;
}

export interface ExportPace {
  budgetMs: number;
  pauseMs: number;
  pageTimeoutMs: number;
}

export const EXPORT_PACE: ExportPace = {
  budgetMs: 45_000,
  pauseMs: 1000,
  pageTimeoutMs: 150_000,
};

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function exportHistory(
  service: HistoryService,
  request: ExportRequest,
  pace: ExportPace = EXPORT_PACE,
): Promise<ExportSummary> {
  const deadline = Date.now() + pace.budgetMs;
  const summary: ExportSummary = {
    count: 0,
    lastId: request.afterId ?? 0,
    complete: false,
  };
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const chat = await openChat(service, request.chatId);
    summary.chatId = chat.id;
    summary.title = nameOf(chat.entity) ?? undefined;
    let self: Sender | undefined;

    while (true) {
      const page = await readPage(service, chat.entity, summary.lastId, pace);
      const last = page.at(-1);
      if (!last) {
        summary.complete = true;
        break;
      }
      const kept = page.filter((message) => message.className !== "MessageEmpty");
      if (!self && kept.some(isSentBySelf)) {
        self = await (await connected(service)).getMe();
      }
      if (kept.length > 0) {
        file ??= await open(request.savePath, "wx", 0o600);
        const lines = kept.map((message) =>
          toJsonLine(toExportedMessage(message, chat.id, self)),
        );
        await file.appendFile(lines.join(""));
        summary.firstId ??= kept[0]?.id;
        summary.count += kept.length;
      }
      summary.lastId = last.id;
      if (Date.now() >= deadline) break;
      await sleep(pace.pauseMs);
    }
  } catch (error) {
    const retryAfterSeconds = floodSeconds(error);
    if (retryAfterSeconds !== undefined) summary.retryAfterSeconds = retryAfterSeconds;
    else if (summary.count === 0) throw explain(error, request.chatId);
    else summary.stopped = explain(error, request.chatId).message;
  } finally {
    await file?.close();
  }
  return summary;
}

async function connected(service: HistoryService): Promise<HistoryClient> {
  if ((await service.ensureConnected()) && service.client) return service.client;
  throw new Error(
    `not connected to Telegram: ${service.lastError || "no saved session, log in first"}`,
  );
}

async function openChat(
  service: HistoryService,
  chatId: string,
): Promise<{ id: string; entity: Sender }> {
  const client = await connected(service);
  const peer = await service.resolvePeerToRead(chatId);
  const entity = isBarePeer(peer) ? await client.getEntity(peer) : (peer as Sender);
  if (!entity) throw new Error(`Cannot find chat "${chatId}"`);
  return { id: String(await client.getPeerId(entity)), entity };
}

/** An address without the chat's name: an @username or an input peer. */
function isBarePeer(peer: unknown): boolean {
  if (typeof peer === "string") return true;
  return Boolean((peer as Typed | undefined)?.className?.startsWith("InputPeer"));
}

async function readPage(
  service: HistoryService,
  entity: Sender,
  afterId: number,
  pace: ExportPace,
): Promise<HistoryMessage[]> {
  const client = await connected(service);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      service.markUnhealthy?.("a history page timed out");
      reject(new Error("Telegram did not answer in time"));
    }, pace.pageTimeoutMs);
  });
  try {
    const page = await Promise.race([
      client.getMessages(entity, { limit: PAGE_SIZE, reverse: true, minId: afterId }),
      timeout,
    ]);
    return page
      .filter((message) => message.id > afterId)
      .sort((left, right) => left.id - right.id);
  } finally {
    clearTimeout(timer);
  }
}

function floodSeconds(error: unknown): number | undefined {
  // The number itself where the library gives it: its wording has changed before.
  const { seconds } = (error ?? {}) as { seconds?: unknown };
  if (typeof seconds === "number") return seconds;
  const match = errorMessage(error).match(
    /FLOOD_(?:PREMIUM_)?WAIT_(\d+)|wait of (\d+) seconds/i,
  );
  return match ? Number(match[1] ?? match[2]) : undefined;
}

const NOT_FOUND =
  /USERNAME_NOT_OCCUPIED|USERNAME_INVALID|PEER_ID_INVALID|CHAT_ID_INVALID|No user has|Cannot find (?:any entity|chat)|Could not find the input entity|Cannot cast/i;
const NO_ACCESS =
  /CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_FORBIDDEN|CHAT_ADMIN_REQUIRED|USER_BANNED_IN_CHANNEL|INVITE_HASH|not part of/i;

function explain(error: unknown, chatId: string): Error {
  const message = errorMessage(error);
  if (NO_ACCESS.test(message)) {
    return new Error(
      `no access to chat "${chatId}": this account is not a member, was removed or may not read it (${message})`,
    );
  }
  if (NOT_FOUND.test(message)) {
    return new Error(
      `chat "${chatId}" not found: pass a numeric ID, an @username or the exact name of a chat this account has`,
    );
  }
  return new Error(message);
}

const isSentBySelf = (message: HistoryMessage) =>
  Boolean(message.out) && !message.senderId;

function toExportedMessage(
  message: HistoryMessage,
  chatId: string,
  self: Sender | undefined,
): ExportedMessage {
  const sender = isSentBySelf(message) ? self : message.sender;
  const senderId = isSentBySelf(message) ? self?.id : message.senderId;
  return {
    id: message.id,
    chatId,
    date: new Date((message.date ?? 0) * 1000).toISOString(),
    senderId: senderId ? String(senderId) : null,
    senderName: nameOf(sender),
    username: usernameOf(sender),
    text: message.message ?? "",
    replyTo: repliedId(message.replyTo),
    reactions: reactionsOf(message),
    media: mediaKind(message.media),
    service: message.action ? kindOf(message.action, "MessageAction") : null,
  };
}

function nameOf(sender: Sender | undefined): string | null {
  if (!sender) return null;
  const fullName = [sender.firstName, sender.lastName].filter(Boolean).join(" ");
  return sender.title || fullName || (sender.deleted ? "Deleted Account" : null);
}

function usernameOf(sender: Sender | undefined): string | null {
  const extra = sender?.usernames?.find((item) => item.active)?.username;
  return sender?.username ?? extra ?? null;
}

function repliedId(header: ReplyHeader | undefined): number | null {
  if (!header?.replyToMsgId || header.replyToPeerId) return null;
  const onlyTopicMark = header.forumTopic && !header.replyToTopId;
  return onlyTopicMark ? null : header.replyToMsgId;
}

function reactionsOf(message: HistoryMessage): ExportedReaction[] {
  return (message.reactions?.results ?? []).map(({ reaction, count }) => ({
    emoji:
      reaction.emoticon ??
      (reaction.documentId ? `custom:${reaction.documentId}` : undefined) ??
      (reaction.className === "ReactionPaid" ? "⭐" : "unknown"),
    count,
  }));
}

const NOT_MEDIA = new Set(["MessageMediaEmpty", "MessageMediaWebPage"]);

function mediaKind(media: Media | undefined): string | null {
  if (!media || NOT_MEDIA.has(media.className ?? "")) return null;
  if (media.className === "MessageMediaDocument") return documentKind(media);
  return kindOf(media, "MessageMedia");
}

function documentKind(media: Media): string {
  const find = (name: string) =>
    media.document?.attributes?.find(
      (attribute) => attribute.className === `DocumentAttribute${name}`,
    );
  if (find("Sticker")) return "sticker";
  if (find("Animated")) return "animation";
  const video = find("Video");
  if (video) return video.roundMessage ? "video_note" : "video";
  const audio = find("Audio");
  if (audio) return audio.voice ? "voice" : "audio";
  return "document";
}

function kindOf(value: Typed, prefix: string): string {
  return (value.className ?? "unknown")
    .replace(prefix, "")
    .replace(/(?<=[a-z])(?=[A-Z])/g, "_")
    .toLowerCase();
}
