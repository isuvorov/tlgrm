import { errorMessage } from "./utils/errors.ts";

/** How many messages after the asked one are searched for direct replies. */
export const REPLY_SCAN_LIMIT = 200;

/**
 * Errors Telegram returns from `messages.getReplies` for a message that does
 * not head a thread — a message that is itself a reply. The thread belongs to
 * its root, so asking for the reply's own thread is refused.
 */
const NOT_A_THREAD = /MSG_ID_INVALID|PEER_ID_INVALID/;

interface ReplyHeader {
  replyToMsgId?: number;
}

export interface HistoryMessage {
  id: number;
  replyTo?: ReplyHeader;
  className?: string;
}

/** Messages that answer `messageId` directly, oldest first. */
export function directReplies<T extends HistoryMessage>(
  messages: T[],
  messageId: number,
): T[] {
  return messages
    .filter((m) => m.id > messageId && m.replyTo?.replyToMsgId === messageId)
    .sort((a, b) => a.id - b.id);
}

interface Reply {
  id: number;
  text: string;
  sender: unknown;
  date: string;
  media: unknown;
  reactions: unknown;
}

interface Message extends HistoryMessage {
  message?: string;
  senderId?: unknown;
  date?: number;
  media?: unknown;
  reactions?: unknown;
}

export interface RepliesService {
  connected: boolean;
  client?: {
    getMessages(
      peer: unknown,
      options: { minId: number; limit: number; reverse: boolean },
    ): Promise<Message[]>;
  };
  resolvePeerToRead(chatId: string): Promise<unknown>;
  resolveSenderName(senderId: unknown): Promise<unknown>;
  extractReactions(reactions: unknown): unknown;
}

export type GetReplies = (
  this: RepliesService,
  chatId: string,
  messageId: number,
  limit?: number,
  offsetId?: number,
) => Promise<Reply[]>;

/**
 * Wrap `getReplies` so a message that is itself a reply still gets its answers.
 *
 * Telegram keeps one thread per root message and refuses `getReplies` on a
 * reply with MSG_ID_INVALID or PEER_ID_INVALID. The package turns most of these
 * refusals into an empty list, which reads as "nobody answered". The fallback
 * reads the first messages that came after it, oldest first, and keeps those
 * that reply to it directly.
 *
 * `describe` is the package's own label of a message's attachment.
 */
export function withReplyFallback(
  original: GetReplies,
  describe: (message: unknown) => unknown,
): GetReplies {
  return async function (
    this: RepliesService,
    chatId,
    messageId,
    limit = 20,
    offsetId = undefined,
  ) {
    try {
      const replies = await original.call(this, chatId, messageId, limit, offsetId);
      // An offset asks for the next page: an empty one is the end of the thread.
      if (replies.length > 0 || offsetId || !this.client) return replies;
    } catch (error) {
      if (!NOT_A_THREAD.test(errorMessage(error)) || !this.client) throw error;
    }
    const peer = await this.resolvePeerToRead(chatId);
    const after = await this.client.getMessages(peer, {
      minId: messageId,
      limit: REPLY_SCAN_LIMIT,
      reverse: true,
    });
    const replies = directReplies(
      after.filter((m) => m.className === undefined || m.className === "Message"),
      messageId,
    ).slice(0, limit);
    return Promise.all(
      replies.map(async (m) => ({
        id: m.id,
        text: m.message ?? "",
        sender: await this.resolveSenderName(m.senderId),
        date: new Date((m.date ?? 0) * 1000).toISOString(),
        media: describe(m),
        reactions: this.extractReactions(m.reactions),
      })),
    );
  };
}
