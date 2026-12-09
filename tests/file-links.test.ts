import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { mapPathArgs } from "../src/file-args.ts";
import { safeFileName } from "../src/file-links.ts";
import { publicOrigin, startHttp } from "../src/http.ts";
import { createMcpServer } from "../src/mcp-server.ts";
import type { Config } from "../src/utils/config.ts";
import { formatRequestLine, setColor } from "../src/utils/logger.ts";
import { socketPath } from "../src/utils/paths.ts";

setColor(false);

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(200_000, 7),
]);
const VIDEO = Buffer.concat([
  Buffer.from("\0\0\0\x20ftypisom"),
  Buffer.alloc(30_000_000),
]);
const sessionBase = mkdtempSync(join(tmpdir(), "tlgrm-links-"));
const config: Config = {
  projectDir: process.cwd(),
  sessionBase,
  logBase: join(sessionBase, "logs"),
  accounts: ["solo"],
  env: {},
};

interface OwnerCall {
  tool: string;
  args: Record<string, unknown>;
  sent: Buffer[];
}
const calls: OwnerCall[] = [];

const socket = socketPath(config, "solo");
mkdirSync(dirname(socket), { recursive: true });
writeFileSync(join(dirname(socket), "session"), "secret session");

const connections = new Set<Socket>();
const owner = createServer((connection) => {
  connections.add(connection);
  let buffered = "";
  connection.on("data", (chunk) => {
    buffered += chunk.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines.filter(Boolean)) {
      const { id, tool, args } = JSON.parse(line);
      const sent: Buffer[] = [];
      mapPathArgs(args, (path, key) => {
        if (key === "filePath" || key === "photoPath")
          sent.push(readFileSync(String(path)));
        return path;
      });
      calls.push({ tool, args, sent });
      let text = "done";
      if (args.messageId === 404) text = "Error: Message 404 has no media";
      else if (args.downloadPath) {
        writeFileSync(args.downloadPath, args.messageId === 30 ? VIDEO : JPEG);
      }
      const result = { content: [{ type: "text", text }] };
      connection.write(`${JSON.stringify({ type: "tool_response", id, result })}\n`);
    }
  });
});
await new Promise<void>((ready) => owner.listen(socket, ready));

const open = async (port: number, files = {}) => {
  const started = await startHttp({ config, port, token: "test-token", files });
  const base = `http://${started.host}:${started.port}`;
  const rpc = async (method: string, params: unknown, headers = {}) => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = await response.text();
    return JSON.parse(body.match(/^data:(.*)$/m)?.[1] ?? body).result;
  };
  const call = async (name: string, args: unknown, headers = {}) => {
    const result = await rpc("tools/call", { name, arguments: args }, headers);
    return { text: result.content[0].text as string, isError: result.isError === true };
  };
  const upload = async (fileName: string, body: Buffer) => {
    const { text } = await call("telegram-create-upload-link", { fileName });
    const ref = text.match(/upload:[\w-]+/)?.[0] ?? "";
    const url = linkIn(text);
    const response = await fetch(url, { method: "PUT", body: new Uint8Array(body) });
    return { ref, url, response };
  };
  return { server: started.server, base, rpc, call, upload };
};
const linkIn = (text: string) => text.match(/https?:\/\/[^\s"]+/)?.[0] ?? "";

const main = await open(7870);
const brief = await open(7880, { linkTtlMs: 80 });
const limited = await open(7900, { maxBytes: 1000 });
const expiring = await open(7890, { uploadTtlMs: 80 });

after(() => {
  for (const { server } of [main, brief, limited, expiring]) {
    server.closeAllConnections();
    server.close();
  }
  for (const connection of connections) connection.destroy();
  owner.close();
  rmSync(sessionBase, { recursive: true, force: true });
});

describe("download links", () => {
  const media = { chatId: "@chat", messageId: 1671 };

  test("give the exact bytes once, with no token", async () => {
    const { text } = await main.call("telegram-download-media", media);
    assert.match(text, /^1671\.jpg · image\/jpeg · 200004 bytes\n/);
    const response = await fetch(linkIn(text));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    assert.match(response.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), JPEG);
    assert.equal((await fetch(linkIn(text))).status, 404);
  });

  test("remove the server copy after the download", async () => {
    const { text } = await main.call("telegram-download-media", media);
    const path = String(calls.at(-1)?.args.downloadPath);
    assert.ok(existsSync(path));
    await (await fetch(linkIn(text))).arrayBuffer();
    await new Promise((done) => setTimeout(done, 50));
    assert.ok(!existsSync(path));
  });

  test("survive a HEAD request and an interrupted download", async () => {
    const { text } = await main.call("telegram-download-media", {
      ...media,
      messageId: 30,
    });
    assert.equal((await fetch(linkIn(text), { method: "HEAD" })).status, 200);
    await new Promise<void>((done) => {
      const req = request(linkIn(text), (res) => {
        res.on("error", () => undefined);
        res.once("data", () => req.destroy());
        res.once("close", () => done());
      });
      req.on("error", () => undefined);
      req.end();
    });
    await new Promise((done) => setTimeout(done, 100));
    const again = await fetch(linkIn(text));
    assert.equal(again.status, 200);
    assert.equal((await again.arrayBuffer()).byteLength, VIDEO.length);
  });

  test("expire", async () => {
    const { text } = await brief.call("telegram-download-media", media);
    const path = String(calls.at(-1)?.args.downloadPath);
    await new Promise((done) => setTimeout(done, 150));
    assert.equal((await fetch(linkIn(text))).status, 404);
    assert.ok(!existsSync(path));
  });

  test("pass the Telegram error through", async () => {
    const { text } = await main.call("telegram-download-media", {
      ...media,
      messageId: 404,
    });
    assert.equal(text, "Error: Message 404 has no media");
  });

  test("ignore a server path sent by an old client", async () => {
    const target = join(sessionBase, "chosen.jpg");
    await main.call("telegram-download-media", { ...media, downloadPath: target });
    assert.ok(!existsSync(target));
  });

  test("follow the address of the request, https behind a proxy", async () => {
    const { text } = await main.call("telegram-download-media", media, {
      "x-forwarded-proto": "https",
    });
    assert.match(linkIn(text), /^https:\/\/127\.0\.0\.1:/);
    const origin = (headers: Record<string, string>) =>
      publicOrigin({ headers } as never);
    assert.equal(origin({ host: "tg.example.com" }), "http://tg.example.com");
    assert.equal(origin({ host: "bad host" }), "http://localhost");
    process.env.TLGRM_PUBLIC_URL = "https://public.example.com/";
    assert.equal(origin({ host: "tg.example.com" }), "https://public.example.com");
    delete process.env.TLGRM_PUBLIC_URL;
  });
});

describe("uploads", () => {
  test("reach Telegram with their bytes and file name", async () => {
    const { ref, response } = await main.upload("отчёт за май.pdf", JPEG);
    assert.equal(response.status, 201);
    assert.equal(((await response.json()) as { file: string }).file, ref);
    const result = await main.call("telegram-send-file", { chatId: "me", filePath: ref });
    assert.equal(result.text, "done");
    assert.deepEqual(calls.at(-1)?.sent, [JPEG]);
    assert.match(String(calls.at(-1)?.args.filePath), /\/отчёт за май\.pdf$/);
  });

  test("work in albums and group photos", async () => {
    const one = await main.upload("1.jpg", JPEG);
    const two = await main.upload("2.jpg", JPEG);
    const items = [{ filePath: one.ref, caption: "first" }, { filePath: two.ref }];
    const album = await main.call("telegram-send-album", { chatId: "me", items });
    assert.equal(album.text, "done");
    assert.equal(calls.at(-1)?.sent.length, 2);
    const group = { chatId: "-1", photoPath: one.ref };
    assert.equal((await main.call("telegram-edit-group", group)).text, "done");
    assert.equal(calls.at(-1)?.sent.length, 1);
  });

  test("take one file per link", async () => {
    const { url } = await main.upload("1.jpg", JPEG);
    assert.equal((await fetch(url, { method: "PUT", body: "again" })).status, 404);
  });

  test("a cut-off upload is not accepted and the link still works", async () => {
    const { text } = await main.call("telegram-create-upload-link", {
      fileName: "a.jpg",
    });
    const url = linkIn(text);
    const ref = text.match(/upload:[\w-]+/)?.[0];
    await new Promise<void>((done) => {
      const req = request(url, { method: "PUT", headers: { "content-length": 5000 } });
      req.on("error", () => done());
      req.write(Buffer.alloc(1000));
      setTimeout(() => req.destroy(new Error("cut")), 50);
    });
    await new Promise((done) => setTimeout(done, 50));
    const early = await main.call("telegram-send-file", { chatId: "me", filePath: ref });
    assert.match(early.text, /no uploaded file/);
    assert.equal((await fetch(url, { method: "PUT", body: "whole" })).status, 201);
  });

  test("respect the size limit, declared or streamed", async () => {
    const { response } = await limited.upload("big.bin", Buffer.alloc(1001));
    assert.equal(response.status, 413);
    const { text } = await limited.call("telegram-create-upload-link", { fileName: "b" });
    const status = await new Promise<number | undefined>((done) => {
      const req = request(linkIn(text), { method: "PUT" }, (res) => done(res.statusCode));
      req.on("error", () => done(undefined));
      req.write(Buffer.alloc(600));
      req.end(Buffer.alloc(600));
    });
    assert.notEqual(status, 201);
  });

  test("expire after their own term", async () => {
    const { ref, response } = await expiring.upload("1.jpg", JPEG);
    assert.equal(response.status, 201);
    await new Promise((done) => setTimeout(done, 150));
    const result = await expiring.call("telegram-send-file", {
      chatId: "me",
      filePath: ref,
    });
    assert.equal(result.isError, true);
    assert.match(result.text, /no uploaded file/);
  });
});

describe("server disk", () => {
  test("no tool accepts a server path or a URL over HTTP", async () => {
    const session = join(dirname(socket), "session");
    const before = calls.length;
    for (const path of [
      session,
      "/etc/passwd",
      "https://example.com/a.jpg",
      "file:///etc/passwd",
    ]) {
      const attempts: Array<[string, Record<string, unknown>]> = [
        ["telegram-send-file", { chatId: "me", filePath: path }],
        ["telegram-send-voice", { chatId: "me", filePath: path }],
        ["telegram-send-video-note", { chatId: "me", filePath: path }],
        [
          "telegram-send-album",
          { chatId: "me", items: [{ filePath: path }, { filePath: path }] },
        ],
        ["telegram-set-profile-photo", { filePath: path }],
        ["telegram-edit-group", { chatId: "-1", photoPath: path }],
        ["telegram-send-story", { chatId: "me", filePath: path, type: "photo" }],
        [
          "telegram-edit-story",
          { chatId: "me", storyId: 1, filePath: path, type: "photo" },
        ],
      ];
      for (const [name, args] of attempts) {
        const result = await main.call(name, args);
        assert.equal(result.isError, true, `${name} accepted ${path}`);
        assert.match(result.text, /not a path/, name);
      }
    }
    assert.equal(calls.length, before);
  });

  test("every path argument in the advertised schemas is an upload", async () => {
    const { tools } = await main.rpc("tools/list", {});
    const found: string[] = [];
    const walk = (tool: string, schema: Record<string, unknown>) => {
      for (const [key, field] of Object.entries(schema)) {
        if (!field || typeof field !== "object") continue;
        if (/path$/i.test(key)) {
          found.push(`${tool}.${key}`);
          assert.match(
            (field as { description: string }).description,
            /^"upload:…"/,
            tool,
          );
        }
        walk(tool, field as Record<string, unknown>);
      }
    };
    for (const tool of tools) walk(tool.name, tool.inputSchema);
    assert.deepEqual(found.sort(), [
      "telegram-edit-group.photoPath",
      "telegram-edit-story.filePath",
      "telegram-send-album.filePath",
      "telegram-send-file.filePath",
      "telegram-send-story.filePath",
      "telegram-send-video-note.filePath",
      "telegram-send-voice.filePath",
      "telegram-set-profile-photo.filePath",
    ]);
  });

  test("stdio keeps local paths but never the session folder", async () => {
    const { server } = await createMcpServer({ config });
    const registry = (
      server as unknown as {
        _registeredTools: Record<
          string,
          { handler: (args: unknown) => Promise<unknown> }
        >;
      }
    )._registeredTools;
    const send = registry["telegram-send-file"];
    assert.ok(send);
    const session = join(dirname(socket), "session");
    await assert.rejects(
      async () => send.handler({ chatId: "me", filePath: session }),
      /holds Telegram sessions/,
    );
    const photo = join(sessionBase, "..", `tlgrm-local-${process.pid}.jpg`);
    writeFileSync(photo, JPEG);
    await send.handler({ chatId: "me", filePath: photo });
    rmSync(photo);
    assert.equal(calls.at(-1)?.args.filePath, photo);
    assert.ok(!("telegram-create-upload-link" in registry));
  });
});

describe("links stay private", () => {
  test("the request log masks them", () => {
    const line = formatRequestLine({
      method: "GET",
      pathname: "/files/very-secret/1671.jpg",
      status: 200,
      durationMs: 1,
    });
    assert.ok(!line.includes("very-secret"));
  });

  test("an unknown link says nothing", async () => {
    assert.equal((await fetch(`${main.base}/files/guess/1.jpg`)).status, 404);
    assert.equal(
      (await fetch(`${main.base}/files/guess`, { method: "PUT", body: "x" })).status,
      404,
    );
  });

  test("file names cannot leave their folder", () => {
    assert.equal(safeFileName("../../etc/passwd"), "passwd");
    assert.equal(safeFileName("..\\x\\.bashrc"), "bashrc");
    assert.equal(safeFileName(""), "file");
    assert.equal(safeFileName(`${"a".repeat(300)}.jpg`).length, 64);
  });
});
