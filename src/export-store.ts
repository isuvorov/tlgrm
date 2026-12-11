import { createReadStream } from "node:fs";
import {
  appendFile,
  mkdir,
  open,
  rename,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { ExportedMessage } from "./export-format.ts";

export const MESSAGES_FILE = "messages.jsonl";
export const AUTHORS_FILE = "authors.csv";
const LINE_START = '{"id":';
const READ_BACK = 64 * 1024;

interface Author {
  senderId: string;
  name: string;
  username: string;
  messages: number;
  first: string;
  last: string;
}

export class ExportStore {
  readonly messagesFile: string;
  readonly authorsFile: string;
  chatId?: string;
  lastId = 0;
  total = 0;
  private readonly dir: string;
  private readonly authors = new Map<string, Author>();
  private size = 0;

  private constructor(dir: string) {
    this.dir = dir;
    this.messagesFile = join(dir, MESSAGES_FILE);
    this.authorsFile = join(dir, AUTHORS_FILE);
  }

  static async open(dir: string): Promise<ExportStore> {
    const store = new ExportStore(dir);
    await store.load();
    return store;
  }

  async append(text: string): Promise<number> {
    const fresh = text
      .split("\n")
      .filter(Boolean)
      .map((line) => ({ line, message: parseLine(line, "the server sent") }))
      .filter(({ message }) => message.id > this.lastId);
    if (fresh.length === 0) return 0;

    await mkdir(this.dir, { recursive: true });
    if ((await fileSize(this.messagesFile)) !== this.size) {
      throw new Error(
        `${this.messagesFile} was changed by another process during the export`,
      );
    }
    const block = `${fresh.map(({ line }) => line).join("\n")}\n`;
    await appendFile(this.messagesFile, block, { mode: 0o600 });
    this.size += Buffer.byteLength(block);
    for (const { message } of fresh) this.remember(message);
    return fresh.length;
  }

  async writeAuthors(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(this.messagesFile, "", { mode: 0o600 });
    const rows = [...this.authors.values()]
      .sort((left, right) => right.messages - left.messages)
      .map((author) => [
        author.senderId,
        author.name,
        author.username,
        author.messages,
        author.first,
        author.last,
      ]);
    const header = [
      "sender_id",
      "name",
      "username",
      "messages",
      "first_date",
      "last_date",
    ];
    const csv = [header, ...rows].map((row) => `${row.map(csvCell).join(",")}\n`);
    const partial = `${this.authorsFile}.partial`;
    await writeFile(partial, csv.join(""), { mode: 0o600 });
    await rename(partial, this.authorsFile);
  }

  private async load(): Promise<void> {
    const size = await fileSize(this.messagesFile);
    if (size === 0) return;
    const complete = await completeSize(this.messagesFile, size);
    if (complete < size) {
      await this.assertOwnTail(complete, size);
    }
    if (complete > 0) {
      for await (const line of readLines(this.messagesFile, complete)) {
        this.remember(parseLine(line, `${this.messagesFile} holds`));
      }
    }
    if (complete < size) await truncate(this.messagesFile, complete);
    this.size = complete;
  }

  private async assertOwnTail(start: number, end: number): Promise<void> {
    const length = Math.min(LINE_START.length, end - start);
    const tail = (await readPart(this.messagesFile, start, length)).toString("utf8");
    if (!LINE_START.startsWith(tail)) throw foreignLines(`${this.messagesFile} holds`);
  }

  private remember(message: ExportedMessage): void {
    this.chatId ??= message.chatId;
    this.lastId = Math.max(this.lastId, message.id);
    this.total += 1;
    if (message.service) return;
    const senderId = message.senderId ?? "";
    const known = this.authors.get(senderId);
    this.authors.set(senderId, {
      senderId,
      name: message.senderName ?? known?.name ?? "",
      username: message.username ?? known?.username ?? "",
      messages: (known?.messages ?? 0) + 1,
      first: known?.first ?? message.date,
      last: message.date,
    });
  }
}

function foreignLines(source: string): Error {
  return new Error(`${source} lines that are not exported messages`);
}

function parseLine(line: string, source: string): ExportedMessage {
  let message: ExportedMessage | undefined;
  try {
    message = JSON.parse(line) as ExportedMessage;
  } catch {
    throw foreignLines(source);
  }
  if (!Number.isInteger(message?.id) || typeof message.chatId !== "string") {
    throw foreignLines(source);
  }
  return message;
}

function csvCell(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function fileSize(path: string): Promise<number> {
  return stat(path).then(
    (info) => info.size,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return 0;
      throw error;
    },
  );
}

async function readPart(path: string, start: number, length: number): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function completeSize(path: string, size: number): Promise<number> {
  for (let end = size; end > 0; end -= READ_BACK) {
    const start = Math.max(0, end - READ_BACK);
    const index = (await readPart(path, start, end - start)).lastIndexOf("\n");
    if (index !== -1) return start + index + 1;
  }
  return 0;
}

async function* readLines(path: string, size: number): AsyncGenerator<string> {
  let rest = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8", end: size - 1 })) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    yield* lines;
  }
}
