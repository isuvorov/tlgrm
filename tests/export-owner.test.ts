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
import { exportChat } from "../src/api/export-chat.ts";
import { startHttp } from "../src/http.ts";
import { type Config, loadConfig } from "../src/utils/config.ts";
import { setColor } from "../src/utils/logger.ts";
import { ownerPreloadPath, packageDistDir, socketPath } from "../src/utils/paths.ts";

setColor(false);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("export through the package's real owner", () => {
  const count = Number(process.env.TLGRM_TEST_EXPORT_MESSAGES ?? 250);
  const base = mkdtempSync(join(tmpdir(), "tlgrm-exown-"));
  const config: Config = {
    projectDir: process.cwd(),
    sessionBase: base,
    logBase: join(base, "logs"),
    accounts: ["solo"],
    env: {},
  };
  let owner: ChildProcess;
  let http: Awaited<ReturnType<typeof startHttp>>;

  before(async () => {
    const dist = packageDistDir(loadConfig());
    assert.ok(dist);
    const real = realpathSync(dist);
    const bin = join(base, "bin");
    mkdirSync(bin);
    mkdirSync(join(base, "solo"));
    symlinkSync(join(real, "telegram-client.js"), join(bin, "telegram-client.js"));
    const url = (file: string) => JSON.stringify(pathToFileURL(file).href);
    writeFileSync(
      join(bin, "cli.mjs"),
      `
const { startOwner } = await import(${url(join(real, "master.js"))});
const { TelegramService } = await import(${url(join(real, "telegram-client.js"))});
const { FakeTelegram } = await import(${url(join(process.cwd(), "tests/fake-telegram.ts"))});
const fake = new FakeTelegram(${JSON.stringify(real)});
fake.fill(${count - 1});
const bold = fake.make("TextBold", { text: fake.plain("Weekly events") });
const link = fake.make("TextUrl", { text: fake.plain("Meet_up"), url: "https://example.com/a_b", webpageId: fake.id(0) });
const item = fake.make("PageListItemText", { text: fake.make("TextConcat", { texts: [fake.plain("18:30 "), link] }) });
const title = fake.make("PageBlockHeading2", { text: bold });
fake.sayRich(${count}, [title], [title, fake.make("PageBlockList", { items: [item] })]);
fake.latency = 300;
const service = new TelegramService(1, "x");
Object.assign(service, {
  client: fake.client, connected: true, ensureConnected: async () => true, connect: async () => true,
  getMe: async () => ({ username: "fake" }),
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
          // The package refuses hidden folders, and a sandbox may keep its temp in one.
          MCP_TELEGRAM_FILE_DIRS: tmpdir(),
          TELEGRAM_SESSION_PATH: join(base, "solo", "session"),
        },
        stdio: "inherit",
      },
    );
    for (let i = 0; i < 100 && !existsSync(socketPath(config, "solo")); i++) {
      await sleep(100);
    }
    http = await startHttp({ config, port: 7940, token: "t" });
  });

  after(() => {
    owner.kill("SIGKILL");
    http.server.closeAllConnections();
    http.server.close();
    rmSync(base, { recursive: true, force: true });
  });

  const richText = "## **Weekly events**\n\n- 18:30 [Meet_up](https://example.com/a_b)";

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

  test("a rich message is read whole, with its links", async () => {
    const listing = await call("telegram-read-messages", {
      chatId: "@example",
      limit: 2,
    });
    assert.ok(listing.includes(richText.replaceAll("\n", "\n  ")), listing);
    assert.ok(listing.includes(`text ${count - 1}`), listing);
  });

  test("other tools keep answering while the history is read", async () => {
    const url = `http://${http.host}:${http.port}/mcp`;
    const status = async () => {
      const started = Date.now();
      assert.ok(!(await call("telegram-status", {})).includes("timed out"));
      return Date.now() - started;
    };

    let exporting = true;
    const outDir = join(base, "out");
    const running = exportChat({ chat: "@example", outDir, url, token: "t" }).finally(
      () => {
        exporting = false;
      },
    );
    const waits: number[] = [];
    while (exporting) {
      waits.push(await status());
      await sleep(300);
    }
    const result = await running;
    assert.equal(result.added, count);
    const lines = readFileSync(result.messagesFile, "utf8").trim().split("\n");
    assert.deepEqual(
      lines.map((line) => JSON.parse(line).id),
      Array.from({ length: count }, (_, i) => i + 1),
    );
    assert.equal(JSON.parse(lines.at(-1) ?? "").text, richText);
    assert.ok(waits.length > 3);
    assert.ok(
      Math.max(...waits) < 3000,
      `the slowest answer took ${Math.max(...waits)} ms`,
    );
    console.log(
      `${count} messages, ${waits.length} calls meanwhile, the slowest ${Math.max(...waits)} ms`,
    );
  });
});
