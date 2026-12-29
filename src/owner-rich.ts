import { errorMessage } from "./utils/errors.ts";

/** Ends the text of a rich message whose rest Telegram did not send. */
export const TRUNCATED_MARK = "… [the message is longer]";

/** Requests that read messages for their text: a cut one is asked for again, whole. */
const WHOLE_TEXT = new Set([
  "messages.GetHistory",
  "messages.GetMessages",
  "messages.GetReplies",
  "channels.GetMessages",
]);

const MARKDOWN_ESCAPE = /\\([\\`*_[\]|~])/g;

interface TlRequest {
  className?: string;
}

interface TlMessage {
  id: number;
  peerId?: unknown;
  message?: string;
  richMessage?: { part?: boolean };
  /** The library's own Markdown rendering of `richMessage`. */
  richMarkdown?: string;
}

interface RichClient {
  getRichMessage(peer: unknown, id: number): Promise<TlMessage | undefined>;
}

export type Invoke = (
  this: RichClient,
  request: TlRequest,
  ...rest: unknown[]
) => Promise<unknown>;

/**
 * Wrap `TelegramClient.invoke` so a rich message carries its text.
 *
 * Telegram sends a rich message (headings, lists, tables) with an empty
 * `message` and the content in `richMessage`, which the package does not read:
 * the message looked empty in every listing. All of them go through `invoke`,
 * so filling `message` here serves reading, search, replies and export at once.
 */
export function withRichText(original: Invoke): Invoke {
  return async function (this: RichClient, request, ...rest) {
    const result = await original.call(this, request, ...rest);
    let canAsk = WHOLE_TEXT.has(request?.className ?? "");
    for (const message of messagesIn(result)) {
      if (!message?.richMessage || message.message) continue;
      if (message.richMessage.part && canAsk) {
        const whole = await this.getRichMessage(message.peerId, message.id).catch(
          (error: unknown) => {
            // One refusal is enough: the rest of the page would meet the same one.
            canAsk = false;
            console.error(`[tlgrm] rich message stays cut: ${errorMessage(error)}`);
            return undefined;
          },
        );
        if (whole?.richMessage) message.richMessage = whole.richMessage;
      }
      const text = (message.richMarkdown ?? "").replace(MARKDOWN_ESCAPE, "$1");
      message.message = message.richMessage.part
        ? `${text}\n${TRUNCATED_MARK}`.trim()
        : text;
    }
    return result;
  };
}

function messagesIn(result: unknown): TlMessage[] {
  const { messages, newMessages } = (result ?? {}) as Record<string, unknown>;
  return [messages, newMessages].flatMap((list) => (Array.isArray(list) ? list : []));
}
