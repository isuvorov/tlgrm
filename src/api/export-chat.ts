import { EXPORT_TOOL, type ExportSummary } from "../export-format.ts";
import { ExportStore } from "../export-store.ts";
import { connectRemote } from "../remote-server.ts";
import { errorMessage } from "../utils/errors.ts";

const MAX_FLOOD_WAIT_SECONDS = 10 * 60;
const MAX_FLOODS_IN_A_ROW = 3;

export interface ExportProgress {
  added: number;
  total: number;
  lastId: number;
  waitSeconds?: number;
}

export interface ExportChatOptions {
  chat: string;
  outDir: string;
  account?: string;
  url?: string;
  token?: string;
  maxFloodWaitSeconds?: number;
  onProgress?: (progress: ExportProgress) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface ExportChatResult {
  chatId?: string;
  title?: string;
  added: number;
  total: number;
  lastId: number;
  messagesFile: string;
  authorsFile: string;
}

type Part = ExportSummary & { url?: string };

const realSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function exportChat(options: ExportChatOptions): Promise<ExportChatResult> {
  const { chat, account, outDir, onProgress, sleep = realSleep } = options;
  const maxWait = options.maxFloodWaitSeconds ?? MAX_FLOOD_WAIT_SECONDS;
  const server = connectRemote(options);
  const store = await ExportStore.open(outDir);

  let title: string | undefined;
  let added = 0;
  let afterId = store.lastId;
  let floods = 0;

  const readParts = async () => {
    while (true) {
      const part = (await server.callTool(EXPORT_TOOL, {
        chatId: chat,
        afterId,
        ...(account ? { account } : {}),
      })) as Part | undefined;
      if (!part || !Number.isInteger(part.lastId)) {
        throw new Error(`${server.origin} returned an unexpected export result`);
      }
      assertSameChat(store, part, outDir);
      title = part.title ?? title;
      if (part.url) added += await store.append(await server.download(part.url));
      const moved = part.lastId > afterId;
      afterId = Math.max(afterId, part.lastId);
      const progress = { added, total: store.total, lastId: store.lastId };
      onProgress?.(progress);
      if (part.complete) return;

      const waitSeconds = part.retryAfterSeconds;
      if (waitSeconds === undefined) {
        if (!moved) throw new Error(`the export does not move past message ${afterId}`);
        floods = 0;
        continue;
      }
      floods = moved ? 1 : floods + 1;
      if (waitSeconds > maxWait || floods > MAX_FLOODS_IN_A_ROW) {
        throw new Error(
          `Telegram limits the requests: run the same command again in ${waitSeconds} seconds`,
        );
      }
      onProgress?.({ ...progress, waitSeconds });
      await sleep((waitSeconds + 1) * 1000);
    }
  };

  try {
    await readParts();
  } catch (error) {
    if (added === 0) throw error;
    await store.writeAuthors();
    throw new Error(
      `${errorMessage(error)}. Saved ${store.total} messages up to id ${store.lastId} in ${outDir}, the next run continues from there`,
    );
  }
  await store.writeAuthors();

  return {
    chatId: store.chatId,
    title,
    added,
    total: store.total,
    lastId: store.lastId,
    messagesFile: store.messagesFile,
    authorsFile: store.authorsFile,
  };
}

function assertSameChat(store: ExportStore, part: Part, outDir: string): void {
  if (!store.chatId || !part.chatId || store.chatId === part.chatId) return;
  throw new Error(
    `${outDir} holds chat ${store.chatId}, not ${part.chatId}: choose another folder`,
  );
}
