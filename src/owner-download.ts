import { open } from "node:fs/promises";

interface Message {
  media?: unknown;
}

export interface DownloadService {
  connected: boolean;
  client?: {
    getMessages(peer: unknown, options: { ids: number[] }): Promise<Message[]>;
    downloadMedia(message: Message, options: { outputFile: unknown }): Promise<unknown>;
  };
  resolvePeer(chatId: string): Promise<unknown>;
}

export async function downloadMediaToFile(
  this: DownloadService,
  chatId: string,
  messageId: number,
  downloadPath: string,
): Promise<string> {
  if (!this.client || !this.connected) throw new Error("Not connected to Telegram");
  const peer = await this.resolvePeer(chatId);
  const [message] = await this.client.getMessages(peer, { ids: [messageId] });
  if (!message) throw new Error(`Message ${messageId} not found`);
  if (!message.media) throw new Error(`Message ${messageId} has no media`);

  let written = 0;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  const write = async (chunk: Buffer) => {
    file ??= await open(downloadPath, "w", 0o600);
    await file.writeFile(chunk);
    written += chunk.length;
  };
  try {
    const rest = await this.client.downloadMedia(message, { outputFile: { write } });
    if (written === 0 && Buffer.isBuffer(rest) && rest.length > 0) await write(rest);
  } finally {
    await file?.close();
  }
  if (written === 0) throw new Error("Failed to download media");
  return downloadPath;
}
