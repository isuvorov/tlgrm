import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { startHttp } from "../src/http.ts";
import { downloadMediaToFile } from "../src/owner-download.ts";
import { JOB_KEY, runJob, withJobs } from "../src/owner-jobs.ts";
import { type Config, loadConfig } from "../src/utils/config.ts";
import { setColor } from "../src/utils/logger.ts";
import { ownerPreloadPath, packageDistDir, socketPath } from "../src/utils/paths.ts";

setColor(false);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("owner jobs", () => {
  const setup = (work: () => Promise<unknown>) => {
    let started = 0;
    const handler = withJobs(() => {
      started += 1;
      return work();
    }, 20);
    const run = (maxMs?: number) =>
      runJob({
        id: "a",
        args: { filePath: "/x" },
        call: async (args) => handler(args),
        pollMs: 10,
        maxMs,
      });
    return { handler, run, count: () => started };
  };

  test("a long transfer starts once and returns its result", async () => {
    const { run, count } = setup(() => sleep(120).then(() => "sent"));
    assert.equal(await run(), "sent");
    assert.equal(count(), 1);
  });

  test("a failure of a long transfer comes back as is", async () => {
    const { run } = setup(() =>
      sleep(60).then(() => {
        throw new Error("no rights");
      }),
    );
    await assert.rejects(run, /no rights/);
  });

  test("a restarted owner never repeats the transfer", async () => {
    const { handler, count } = setup(async () => "sent");
    await assert.rejects(
      async () => handler({ [JOB_KEY]: { id: "lost" } }),
      /check the chat before sending again/,
    );
    assert.equal(count(), 0);
  });

  test("the wait has an end", async () => {
    const { run } = setup(() => sleep(300));
    await assert.rejects(() => run(50), /still running/);
  });

  test("a call without a job goes straight through", async () => {
    const handler = withJobs((args) => args);
    assert.deepEqual(await handler({ chatId: "me" }), { chatId: "me" });
  });
});

describe("downloadMediaToFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "tlgrm-download-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const service = (media: unknown, chunks: Buffer[], returned?: Buffer) => ({
    connected: true,
    resolvePeer: async (chat: string) => chat,
    client: {
      getMessages: async () => [{ media }],
      downloadMedia: async (_message: unknown, options: { outputFile: unknown }) => {
        const writer = options.outputFile as { write(chunk: Buffer): Promise<void> };
        for (const chunk of chunks) await writer.write(chunk);
        return returned;
      },
    },
  });

  test("writes the chunks in order", async () => {
    const path = join(dir, "a");
    const chunks = [Buffer.from("one "), Buffer.from("two "), Buffer.from("three")];
    await downloadMediaToFile.call(service({}, chunks), "c", 1, path);
    assert.equal(readFileSync(path, "utf8"), "one two three");
  });

  test("keeps media that arrives as a buffer, and the package's errors", async () => {
    const path = join(dir, "b");
    await downloadMediaToFile.call(service({}, [], Buffer.from("card")), "c", 1, path);
    assert.equal(readFileSync(path, "utf8"), "card");
    const empty = join(dir, "c");
    await assert.rejects(
      () => downloadMediaToFile.call(service(undefined, []), "c", 1, empty),
      /Message 1 has no media/,
    );
    await assert.rejects(
      () => downloadMediaToFile.call(service({}, []), "c", 1, empty),
      /Failed to download media/,
    );
    assert.ok(!existsSync(empty));
  });
});

describe("the package's real owner with the preload", () => {
  const transferMs = Number(process.env.TLGRM_TEST_TRANSFER_MS ?? 2500);
  const base = mkdtempSync(join(tmpdir(), "tlgrm-owner-"));
  const config: Config = {
    projectDir: process.cwd(),
    sessionBase: base,
    logBase: join(base, "logs"),
    accounts: ["solo"],
    env: {},
  };
  let owner: ChildProcess;
  let http: Awaited<ReturnType<typeof startHttp>>;

  const call = async (name: string, args: unknown) => {
    const response = await fetch(`http://${http.host}:${http.port}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer t",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const body = await response.text();
    const data = body.match(/^data:(.*)$/m)?.[1] ?? body;
    return JSON.parse(data).result.content[0].text as string;
  };

  before(async () => {
    const dist = packageDistDir(loadConfig());
    assert.ok(dist);
    const real = realpathSync(dist);
    const bin = join(base, "bin");
    mkdirSync(bin);
    mkdirSync(join(base, "solo"));
    symlinkSync(join(real, "telegram-client.js"), join(bin, "telegram-client.js"));
    const url = (file: string) => JSON.stringify(pathToFileURL(join(real, file)).href);
    writeFileSync(
      join(bin, "cli.mjs"),
      `
import { appendFileSync } from "node:fs";
const { startOwner } = await import(${url("master.js")});
const { TelegramService } = await import(${url("telegram-client.js")});
const service = new TelegramService(1, "x");
Object.assign(service, {
  ensureConnected: async () => true, loadSession: async () => {}, connect: async () => true,
  getMe: async () => ({ username: "fake" }),
  sendFile: async () => {
    appendFileSync(${JSON.stringify(join(base, "sent"))}, "x");
    await new Promise((done) => setTimeout(done, ${transferMs}));
  },
});
await startOwner(service, "test", {});
`,
    );
    owner = spawn(
      process.execPath,
      ["--import", pathToFileURL(ownerPreloadPath()).href, join(bin, "cli.mjs"), "serve"],
      {
        env: {
          ...process.env,
          TLGRM_OWNER_PRELOAD: "1",
          TELEGRAM_SESSION_PATH: join(base, "solo", "session"),
        },
        stdio: "inherit",
      },
    );
    for (let i = 0; i < 100 && !existsSync(socketPath(config, "solo")); i++) {
      await sleep(100);
    }
    http = await startHttp({ config, port: 7910, token: "t" });
  });

  after(() => {
    owner.kill("SIGKILL");
    http.server.closeAllConnections();
    http.server.close();
    rmSync(base, { recursive: true, force: true });
  });

  test("sends a slow file once while other calls keep answering", async () => {
    const link = await call("telegram-create-upload-link", { fileName: "a.bin" });
    const url = link.match(/http:\/\/[^\s"]+/)?.[0] ?? "";
    const ref = link.match(/upload:[\w-]+/)?.[0];
    await fetch(url, { method: "PUT", body: "bytes" });

    const started = Date.now();
    const sending = call("telegram-send-file", { chatId: "me", filePath: ref });
    await sleep(1200);
    await call("telegram-status", {});
    const answered = Date.now() - started;
    assert.ok(answered < transferMs, `telegram-status waited ${answered} ms`);
    assert.equal(await sending, "File sent to me");
    assert.ok(Date.now() - started >= transferMs);
    assert.equal(readFileSync(join(base, "sent"), "utf8"), "x");
  });
});
