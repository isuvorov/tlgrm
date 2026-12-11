import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, rmSync } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BIN_NAME } from "./constants.ts";
import { type MediaType, sniffMedia } from "./utils/sniff.ts";

export const FILES_PREFIX = "/files/";
export const UPLOAD_REF = "upload:";
export const LINK_TTL_MS = 3 * 60_000;
export const UPLOAD_TTL_MS = 60 * 60_000;
export const MAX_FILE_BYTES = 4000 * 512 * 1024;

export interface FileLinksOptions {
  linkTtlMs?: number;
  uploadTtlMs?: number;
  maxBytes?: number;
}

export interface DownloadLink {
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface UploadLink {
  path: string;
  ref: string;
  name: string;
}

interface Entry {
  kind: "download" | "upload";
  dir: string;
  file: string;
  name: string;
  mimeType: string;
  size: number;
  ref?: string;
  expiresAt: number;
  busy: boolean;
  timer?: NodeJS.Timeout;
}

class TooLargeError extends Error {}

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const secret = () => randomBytes(32).toString("base64url");

export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? "";
  const clean = base.replace(/[^\p{L}\p{N}._ ()-]/gu, "_").replace(/^\.+/, "");
  const dot = clean.lastIndexOf(".");
  const ext = dot > 0 ? clean.slice(dot).slice(0, 16) : "";
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  return `${[...stem].slice(0, 60).join("") || "file"}${ext}`;
}

export class FileLinks {
  private readonly links = new Map<string, Entry>();
  private readonly uploads = new Map<string, Entry>();
  private readonly linkTtlMs: number;
  private readonly uploadTtlMs: number;
  private readonly maxBytes: number;
  private root?: Promise<string>;
  private rootPath?: string;
  private readonly removeRoot = () => {
    if (this.rootPath) rmSync(this.rootPath, { recursive: true, force: true });
  };

  constructor(options: FileLinksOptions = {}) {
    this.linkTtlMs = options.linkTtlMs ?? LINK_TTL_MS;
    this.uploadTtlMs = options.uploadTtlMs ?? UPLOAD_TTL_MS;
    this.maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
  }

  async offerDownload(
    stem: string,
    fill: (file: string) => Promise<void>,
    type?: MediaType,
  ): Promise<DownloadLink | undefined> {
    const dir = await this.createDir();
    const file = join(dir, "media");
    try {
      await fill(file);
      const size = await stat(file).then(
        (info) => info.size,
        () => undefined,
      );
      if (size === undefined) {
        await rm(dir, { recursive: true, force: true });
        return undefined;
      }
      const { mimeType, ext } = type ?? sniffMedia(await readHead(file));
      const name = safeFileName(`${stem}${ext}`);
      const token = secret();
      const key = hash(token);
      const entry: Entry = {
        kind: "download",
        dir,
        file,
        name,
        mimeType,
        size,
        expiresAt: Date.now() + this.linkTtlMs,
        busy: false,
      };
      this.links.set(key, entry);
      this.expire(entry, () => this.links.delete(key));
      const path = `${FILES_PREFIX}${token}/${encodeURIComponent(name)}`;
      return { path, name, mimeType, size };
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async offerUpload(fileName: string): Promise<UploadLink> {
    const dir = await this.createDir();
    const name = safeFileName(fileName);
    const token = secret();
    const key = hash(token);
    const ref = `${UPLOAD_REF}${randomBytes(16).toString("base64url")}`;
    const entry: Entry = {
      kind: "upload",
      dir,
      file: join(dir, name),
      name,
      mimeType: "application/octet-stream",
      size: 0,
      ref,
      expiresAt: Date.now() + this.linkTtlMs,
      busy: false,
    };
    this.links.set(key, entry);
    this.expire(entry, () => this.links.delete(key));
    return { path: `${FILES_PREFIX}${token}`, ref, name };
  }

  resolveUpload(ref: string): string {
    const entry = this.uploads.get(ref);
    if (!entry) {
      throw new Error(
        `no uploaded file "${ref}": it expired, or nothing was sent to its upload link`,
      );
    }
    entry.expiresAt = Date.now() + this.uploadTtlMs;
    this.expire(entry, () => this.uploads.delete(ref));
    return entry.file;
  }

  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<number> {
    const token = pathname.slice(FILES_PREFIX.length).split("/")[0] ?? "";
    const key = hash(token);
    const entry = this.links.get(key);
    if (!entry || entry.busy || entry.expiresAt <= Date.now()) {
      return reply(res, 404, { error: "link is unknown, used or expired" });
    }
    if (entry.kind === "upload") {
      if (req.method !== "PUT") return reply(res, 405, { error: "PUT required" });
      return this.receive(req, res, key, entry);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return reply(res, 405, { error: "GET required" });
    }
    return this.serve(req, res, key, entry);
  }

  async close(): Promise<void> {
    for (const entry of [...this.links.values(), ...this.uploads.values()]) {
      clearTimeout(entry.timer);
    }
    this.links.clear();
    this.uploads.clear();
    process.removeListener("exit", this.removeRoot);
    const root = await this.root?.catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true });
  }

  private async serve(
    req: IncomingMessage,
    res: ServerResponse,
    key: string,
    entry: Entry,
  ): Promise<number> {
    const headers = {
      "content-type": entry.mimeType,
      "content-length": entry.size,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(entry.name)}`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (req.method === "HEAD") {
      res.writeHead(200, headers);
      res.end();
      return 200;
    }
    entry.busy = true;
    try {
      res.writeHead(200, headers);
      await pipeline(createReadStream(entry.file), res);
    } catch {
      entry.busy = false;
      return 499;
    }
    this.links.delete(key);
    await this.discard(entry);
    return 200;
  }

  private async receive(
    req: IncomingMessage,
    res: ServerResponse,
    key: string,
    entry: Entry,
  ): Promise<number> {
    if (Number(req.headers["content-length"] ?? 0) > this.maxBytes) {
      return reply(res, 413, { error: `the limit is ${this.maxBytes} bytes` });
    }
    entry.busy = true;
    clearTimeout(entry.timer);
    const partial = join(entry.dir, ".partial");
    let size = 0;
    const limit = new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        size += chunk.length;
        done(size > this.maxBytes ? new TooLargeError() : null, chunk);
      },
    });
    try {
      await pipeline(req, limit, createWriteStream(partial, { mode: 0o600 }), {
        end: true,
      });
      if (size === 0) throw new Error("empty body");
      await rename(partial, entry.file);
    } catch (error) {
      await rm(partial, { force: true });
      entry.busy = false;
      this.expire(entry, () => this.links.delete(key));
      if (error instanceof TooLargeError) {
        return reply(res, 413, { error: `the limit is ${this.maxBytes} bytes` });
      }
      return reply(res, 400, { error: "upload is empty or was cut off, send it again" });
    }
    const ref = entry.ref ?? "";
    this.links.delete(key);
    entry.size = size;
    entry.expiresAt = Date.now() + this.uploadTtlMs;
    this.uploads.set(ref, entry);
    this.expire(entry, () => this.uploads.delete(ref));
    return reply(res, 201, { file: ref, name: entry.name, size });
  }

  private expire(entry: Entry, forget: () => void): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(
      () => {
        forget();
        void this.discard(entry);
      },
      Math.max(0, entry.expiresAt - Date.now()),
    );
    entry.timer.unref();
  }

  private async discard(entry: Entry): Promise<void> {
    clearTimeout(entry.timer);
    await rm(entry.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  private async createDir(): Promise<string> {
    this.root ??= mkdtemp(join(tmpdir(), `${BIN_NAME}-files-`)).then((root) => {
      this.rootPath = root;
      process.once("exit", this.removeRoot);
      return root;
    });
    const dir = join(await this.root, randomBytes(12).toString("hex"));
    await mkdir(dir, { mode: 0o700 });
    return dir;
  }
}

async function readHead(file: string): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(16), 0, 16, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function reply(res: ServerResponse, status: number, body: unknown): number {
  if (res.destroyed || res.headersSent) return 499;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...(status >= 400 ? { connection: "close" } : {}),
  });
  res.end(payload);
  return status;
}
