import type { MediaType } from "./utils/sniff.ts";

export const EXPORT_TOOL = "telegram-export-chat";

export const JSONL: MediaType = { mimeType: "application/x-ndjson", ext: ".jsonl" };

export interface ExportedReaction {
  emoji: string;
  count: number;
}

export interface ExportedMessage {
  id: number;
  chatId: string;
  date: string;
  senderId: string | null;
  senderName: string | null;
  username: string | null;
  text: string;
  replyTo: number | null;
  reactions: ExportedReaction[];
  media: string | null;
  service: string | null;
}

export interface ExportSummary {
  chatId?: string;
  title?: string;
  count: number;
  firstId?: number;
  lastId: number;
  complete: boolean;
  retryAfterSeconds?: number;
  stopped?: string;
}

const LINE_BREAKERS = /[\u0085\u2028\u2029]/g;

const escaped = (char: string) =>
  `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;

export function toJsonLine(message: ExportedMessage): string {
  return `${JSON.stringify(message).replace(LINE_BREAKERS, escaped)}\n`;
}
