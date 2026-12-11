import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { type ExportChatOptions, exportChat } from "../src/api/export-chat.ts";
import { EXPORT_TOOL, type ExportedMessage } from "../src/export-format.ts";
import { startHttp } from "../src/http.ts";
import { createMcpServer } from "../src/mcp-server.ts";
import { type ExportRequest, exportHistory } from "../src/owner-export.ts";
import { withJobs } from "../src/owner-jobs.ts";
import { type Config, loadConfig } from "../src/utils/config.ts";
import { setColor } from "../src/utils/logger.ts";
import { packageDistDir, socketPath } from "../src/utils/paths.ts";
import { DIRECT_CHAT_ID, FakeTelegram, GROUP_CHAT_ID } from "./fake-telegram.ts";

setColor(false);

const TOKEN = "synthetic-token-for-tests";
const base = mkdtempSync(join(tmpdir(), "tlgrm-export-"));
const config: Config = {
  projectDir: process.cwd(),
  sessionBase: base,
  logBase: join(base, "logs"),
  accounts: ["solo"],
  env: {},
};
const dist = packageDistDir(loadConfig());
assert.ok(dist);

let telegram = new FakeTelegram(dist);
let pace = { budgetMs: 60_000, pauseMs: 0, pageTimeoutMs: 5000 };
let ownerKnowsExport = true;
const handler = withJobs(
  (args) =>
    exportHistory(telegram.service, args as unknown as ExportRequest, { ...pace }),
  20,
);

const socket = socketPath(config, "solo");
mkdirSync(dirname(socket), { recursive: true });
const connections = new Set<Socket>();
const owner = createServer((connection) => {
  connections.add(connection);
  let buffered = "";
  connection.on("data", async (chunk) => {
    buffered += chunk.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines.filter(Boolean)) {
      const { id, tool, args } = JSON.parse(line);
      const known = ownerKnowsExport && tool === EXPORT_TOOL;
      const answer = known
        ? await Promise.resolve(handler(args)).then(
            (result) => ({ result }),
            (error: Error) => ({ error: error.message }),
          )
        : { error: `Unknown tool: ${tool}` };
      connection.write(`${JSON.stringify({ type: "tool_response", id, ...answer })}\n`);
    }
  });
});
await new Promise<void>((ready) => owner.listen(socket, ready));
const http = await startHttp({ config, port: 7920, token: TOKEN });
const url = `http://${http.host}:${http.port}/mcp`;

after(() => {
  http.server.closeAllConnections();
  http.server.close();
  for (const connection of connections) connection.destroy();
  owner.close();
  rmSync(base, { recursive: true, force: true });
});

let folder = 0;
let outDir = "";
beforeEach(() => {
  telegram = new FakeTelegram(dist);
  pace = { budgetMs: 60_000, pauseMs: 0, pageTimeoutMs: 5000 };
  ownerKnowsExport = true;
  folder += 1;
  outDir = join(base, `out-${folder}`);
});

const run = (options: Partial<ExportChatOptions> = {}) =>
  exportChat({ chat: "@example", outDir, url, token: TOKEN, ...options });
const messagesFile = () => join(outDir, "messages.jsonl");
const saved = (): ExportedMessage[] =>
  readFileSync(messagesFile(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const savedIds = () => saved().map((message) => message.id);
const authors = () => readFileSync(join(outDir, "authors.csv"), "utf8");
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const callTool = async (args: unknown, name = EXPORT_TOOL) => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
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
  return JSON.parse(body.match(/^data:(.*)$/m)?.[1] ?? body).result;
};

describe("paging", () => {
  test("a 22,000-message chat arrives whole, in order, in several short calls", async () => {
    telegram.fill(22_000);
    pace.budgetMs = 150;
    let calls = 0;
    const result = await run({ onProgress: () => (calls += 1) });
    assert.equal(result.added, 22_000);
    assert.deepEqual(savedIds(), range(1, 22_000));
    assert.ok(calls > 1, `${calls} calls`);
    assert.match(authors(), /^1,Ada Example,ada_example,22000,/m);
  });

  test("gaps in the ids and an exact page boundary lose nothing", async () => {
    const ids = range(1, 200).map((i) => i * 7);
    for (const id of ids) telegram.say(id);
    await run();
    assert.deepEqual(savedIds(), ids);
  });

  test("pages are separated by a pause", async () => {
    telegram.fill(250);
    pace.pauseMs = 60;
    await run();
    const times = telegram.requests
      .filter(({ name }) => name === "messages.GetHistory")
      .map(({ at }) => at);
    assert.equal(times.length, 4);
    for (let i = 1; i < times.length; i++) {
      assert.ok(Number(times[i]) - Number(times[i - 1]) >= 55);
    }
  });

  test("an empty chat gives two files with no messages", async () => {
    const result = await run();
    assert.equal(result.total, 0);
    assert.deepEqual(saved(), []);
    assert.equal(authors(), "sender_id,name,username,messages,first_date,last_date\n");
  });
});

describe("resume", () => {
  test("a second run adds only newer messages", async () => {
    telegram.fill(130);
    await run();
    telegram.fill(5);
    telegram.requests.length = 0;
    const result = await run();
    assert.equal(result.added, 5);
    assert.equal(result.total, 135);
    assert.deepEqual(savedIds(), range(1, 135));
    const pages = telegram.requests.filter(({ name }) => name === "messages.GetHistory");
    assert.equal(pages.length, 2);
    const again = await run();
    assert.equal(again.added, 0);
    assert.deepEqual(savedIds(), range(1, 135));
    assert.match(authors(), /,135,/);
  });

  test("a run cut in the middle of a line continues without loss or duplicates", async () => {
    telegram.fill(150);
    await run();
    truncateSync(messagesFile(), readFileSync(messagesFile()).length - 40);
    rmSync(join(outDir, "authors.csv"));
    const result = await run();
    assert.equal(result.added, 1);
    assert.deepEqual(savedIds(), range(1, 150));
    assert.match(authors(), /,150,/);
  });

  test("a connection lost between parts keeps the saved messages", async () => {
    telegram.fill(450);
    telegram.failures = [undefined, undefined, new Error("CONNECTION LOST")];
    const result = await run();
    assert.equal(result.added, 450);
    telegram.fill(300);
    telegram.failures = [undefined, new Error("LOST"), new Error("LOST")];
    await assert.rejects(run(), /LOST\. Saved 550 messages up to id 550/);
    assert.match(authors(), /,550,/);
    await run();
    assert.deepEqual(savedIds(), range(1, 750));
  });

  test("a folder of another chat is refused and left as it was", async () => {
    telegram.fill(3);
    await run();
    const before = readFileSync(messagesFile(), "utf8");
    await assert.rejects(run({ chat: "@friend" }), /holds chat -1005000, not 77/);
    assert.equal(readFileSync(messagesFile(), "utf8"), before);
  });

  test("a foreign messages.jsonl is never touched", async () => {
    telegram.fill(3);
    mkdirSync(outDir);
    for (const content of ["my own notes", '{"note":1}\n{"note":2}', "a\nb\n"]) {
      writeFileSync(messagesFile(), content);
      await assert.rejects(run(), /not exported messages/);
      assert.equal(readFileSync(messagesFile(), "utf8"), content);
    }
  });

  test("two runs in one folder cannot mix their lines", async () => {
    telegram.fill(300);
    pace.budgetMs = 0;
    await assert.rejects(
      run({ onProgress: () => appendFileSync(messagesFile(), "x") }),
      /changed by another process/,
    );
  });
});

describe("message fields", () => {
  const byId = (id: number) => saved().find((message) => message.id === id);

  test("text, reply, reactions and media", async () => {
    const reaction = (name: string, args = {}) => telegram.make(name, args);
    const count = (value: unknown, number: number) =>
      telegram.make("ReactionCount", { reaction: value, count: number });
    const text = 'first line\nsecond, "quoted"\r\n третья 🦊';
    telegram.say(1, { message: text });
    telegram.say(2, {
      replyTo: telegram.make("MessageReplyHeader", { replyToMsgId: 1 }),
      reactions: telegram.make("MessageReactions", {
        results: [
          count(reaction("ReactionEmoji", { emoticon: "👍" }), 3),
          count(reaction("ReactionCustomEmoji", { documentId: telegram.id(42) }), 1),
          count(reaction("ReactionPaid"), 2),
        ],
      }),
    });
    telegram.say(3, {
      replyTo: telegram.make("MessageReplyHeader", { replyToMsgId: 1, forumTopic: true }),
    });
    const attribute = (name: string, args = {}) =>
      telegram.make(`DocumentAttribute${name}`, args);
    const document = (...attributes: unknown[]) =>
      telegram.make("MessageMediaDocument", {
        document: telegram.make("Document", { id: telegram.id(1), attributes }),
      });
    const media = [
      [telegram.make("MessageMediaPhoto"), "photo"],
      [document(attribute("Video")), "video"],
      [document(attribute("Video", { roundMessage: true })), "video_note"],
      [document(attribute("Audio", { voice: true })), "voice"],
      [document(attribute("Audio")), "audio"],
      [document(attribute("Animated"), attribute("Video")), "animation"],
      [document(attribute("Sticker"), attribute("Video")), "sticker"],
      [document(attribute("Filename", { fileName: "a.pdf" })), "document"],
      [telegram.make("MessageMediaGeoLive"), "geo_live"],
      [telegram.make("MessageMediaContact", { phoneNumber: "10000000001" }), "contact"],
      [telegram.make("MessageMediaWebPage"), null],
    ] as const;
    media.forEach(([value], i) => {
      telegram.say(10 + i, { media: value });
    });
    await run();

    const lines = readFileSync(messagesFile(), "utf8").split("\n");
    assert.equal(lines.length, 3 + media.length + 1);
    assert.ok(!lines.join("").includes(" "));
    assert.ok(!lines.join("").includes("1000000000"), "a phone number was exported");
    assert.deepEqual(byId(1), {
      id: 1,
      chatId: GROUP_CHAT_ID,
      date: "2023-11-14T22:13:21.000Z",
      senderId: "1",
      senderName: "Ada Example",
      username: "ada_example",
      text,
      replyTo: null,
      reactions: [],
      media: null,
      service: null,
    });
    assert.equal(byId(2)?.replyTo, 1);
    assert.deepEqual(byId(2)?.reactions, [
      { emoji: "👍", count: 3 },
      { emoji: "custom:42", count: 1 },
      { emoji: "⭐", count: 2 },
    ]);
    assert.equal(byId(3)?.replyTo, null);
    assert.deepEqual(
      media.map((_, i) => byId(10 + i)?.media),
      media.map(([, kind]) => kind),
    );
  });

  test("senders without a username, anonymous, channel, deleted and unknown", async () => {
    telegram.say(1, { fromId: telegram.user(2) });
    telegram.say(2, { fromId: telegram.group() });
    const news = telegram.make("PeerChannel", { channelId: telegram.id(6000) });
    telegram.say(3, { fromId: news });
    telegram.say(4, { fromId: undefined, post: true });
    telegram.say(5, { fromId: telegram.user(3) });
    telegram.say(6, { fromId: telegram.user(404) });
    await run();
    assert.deepEqual(
      saved().map(({ senderId, senderName, username }) => [
        senderId,
        senderName,
        username,
      ]),
      [
        ["2", 'No "Nick", Jr', null],
        [GROUP_CHAT_ID, "Example Group", null],
        ["-1006000", "Example News", "example_news"],
        [GROUP_CHAT_ID, "Example Group", null],
        ["3", "Deleted Account", null],
        ["404", null, null],
      ],
    );
    assert.match(authors(), /^2,"No ""Nick"", Jr",,1,2023-/m);
    assert.match(authors(), /^-1005000,Example Group,,2,/m);
  });

  test("my own messages in a direct chat carry my name", async () => {
    const peerId = telegram.user(77);
    telegram.say(1, { peerId, fromId: undefined });
    telegram.say(2, { peerId, fromId: undefined, out: true });
    await run({ chat: "@friend" });
    assert.deepEqual(
      saved().map(({ chatId, senderId, senderName }) => [chatId, senderId, senderName]),
      [
        [DIRECT_CHAT_ID, "77", "Friend"],
        [DIRECT_CHAT_ID, "9", "Me"],
      ],
    );
  });

  test("service messages are marked and not counted, empty ones are skipped", async () => {
    telegram.say(1);
    const action = telegram.make("MessageActionChatAddUser", { users: [telegram.id(2)] });
    telegram.say(
      2,
      { action, fromId: telegram.user(2), message: undefined },
      "MessageService",
    );
    for (const id of range(3, 220)) telegram.say(id, {}, "MessageEmpty");
    telegram.say(221);
    await run();
    assert.deepEqual(savedIds(), [1, 2, 221]);
    assert.equal(byId(2)?.service, "chat_add_user");
    assert.equal(byId(2)?.text, "");
    assert.equal(authors().trim().split("\n").length, 2);
    assert.match(authors(), /^1,Ada Example,ada_example,2,/m);
  });
});

describe("FLOOD_WAIT", () => {
  test("a short wait is honoured and the export goes on", async () => {
    telegram.fill(250);
    telegram.failures = [undefined, telegram.flood(90), telegram.flood(30)];
    const waits: number[] = [];
    const result = await run({ sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(waits, [91_000, 31_000]);
    assert.equal(result.added, 250);
    assert.deepEqual(savedIds(), range(1, 250));
  });

  test("a long wait stops the export and keeps what is saved", async () => {
    telegram.fill(250);
    telegram.failures = [undefined, telegram.flood(3600)];
    const sleep = async () => assert.fail("must not wait");
    await assert.rejects(
      run({ sleep }),
      /again in 3600 seconds\. Saved 100 messages up to id 100/,
    );
    assert.deepEqual(savedIds(), range(1, 100));
    assert.match(authors(), /,100,/);
    await run();
    assert.deepEqual(savedIds(), range(1, 250));
  });

  test("endless waits without progress stop too", async () => {
    telegram.fill(1);
    telegram.failures = range(1, 10).map(() => telegram.flood(5));
    let waits = 0;
    const sleep = async () => {
      waits += 1;
    };
    await assert.rejects(run({ sleep }), /limits the requests/);
    assert.equal(waits, 3);
  });
});

describe("a silent Telegram connection", () => {
  test("ends with an error and is marked for a reconnect", async () => {
    const reasons: string[] = [];
    const service = {
      ...telegram.service,
      markUnhealthy: (reason: string) => void reasons.push(reason),
    };
    telegram.latency = 500;
    const savePath = join(base, "silent.jsonl");
    await assert.rejects(
      exportHistory(
        service,
        { chatId: "@example", savePath },
        { ...pace, pageTimeoutMs: 20 },
      ),
      /did not answer in time/,
    );
    assert.equal(reasons.length, 1);
    assert.ok(!existsSync(savePath));
  });
});

describe("MCP tool", () => {
  test("over HTTP answers with a summary and a one-time link, not with messages", async () => {
    telegram.fill(120);
    const { content, structuredContent } = await callTool({ chatId: "@example" });
    const text = content[0].text as string;
    assert.match(text, /^120 messages, ids 1\.\.120/);
    assert.match(text, /The end of the history is reached$/);
    assert.ok(!JSON.stringify({ content, structuredContent }).includes("text 5"));
    const link = await fetch(structuredContent.url);
    assert.match(
      link.headers.get("content-disposition") ?? "",
      /example-after-0\.jsonl$/,
    );
    assert.equal((await link.text()).trim().split("\n").length, 120);
    assert.equal((await fetch(structuredContent.url)).status, 404);
  });

  test("takes afterId and names the next one when messages remain", async () => {
    telegram.fill(350);
    pace.budgetMs = 0;
    const { content } = await callTool({ chatId: "@example", afterId: 50 });
    assert.match(content[0].text, /^100 messages, ids 51\.\.150/);
    assert.match(content[0].text, /call again with afterId 150$/);
    const end = await callTool({ chatId: "@example", afterId: 350 });
    assert.match(end.content[0].text, /^No messages read after id 350\nThe end/);
    assert.equal(end.structuredContent.url, undefined);
  });

  test("says how long Telegram asks to wait", async () => {
    telegram.fill(200);
    telegram.failures = [undefined, telegram.flood(400)];
    const { content } = await callTool({ chatId: "@example" });
    assert.match(content[0].text, /wait 400 seconds before the next call/);
  });

  test("an owner of an older version is named", async () => {
    ownerKnowsExport = false;
    const { content, isError } = await callTool({ chatId: "@example" });
    assert.equal(isError, true);
    assert.match(content[0].text, /owner of "solo" cannot export chats: restart it/);
  });

  test("over stdio writes to savePath, never into the session folder", async () => {
    telegram.fill(5);
    const { server } = await createMcpServer({ config });
    const registry = (
      server as unknown as {
        _registeredTools: Record<
          string,
          {
            handler: (args: unknown) => Promise<{ content: { text: string }[] }>;
            inputSchema: { shape: Record<string, unknown> };
          }
        >;
      }
    )._registeredTools;
    const tool = registry[EXPORT_TOOL];
    assert.ok(tool);
    assert.deepEqual(Object.keys(tool.inputSchema.shape), [
      "account",
      "chatId",
      "afterId",
      "savePath",
    ]);
    const savePath = join(tmpdir(), `tlgrm-stdio-${process.pid}.jsonl`);
    const result = await tool.handler({ chatId: "@example", savePath });
    assert.match(result.content[0]?.text ?? "", /^5 messages, ids 1\.\.5/);
    assert.equal(readFileSync(savePath, "utf8").trim().split("\n").length, 5);
    rmSync(savePath);
    const refused = await tool.handler({
      chatId: "x",
      savePath: join(base, "solo", "a"),
    });
    assert.match(refused.content[0]?.text ?? "", /holds Telegram sessions/);
    const relative = await tool.handler({ chatId: "x", savePath: "a.jsonl" });
    assert.match(relative.content[0]?.text ?? "", /absolute path/);
  });
});

describe("tlgrm export", () => {
  const cli = async (args: string[], env: Record<string, string> = {}) => {
    const child = spawn(process.execPath, [join(process.cwd(), "src/cli.ts"), ...args], {
      cwd: base,
      env: {
        PATH: process.env.PATH,
        HOME: join(base, "empty-home"),
        TLGRM_CONFIG: process.env.TLGRM_CONFIG,
        TLGRM_MCP_URL: url,
        TLGRM_MCP_TOKEN: TOKEN,
        ...env,
      },
    });
    let output = "";
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    const code = await new Promise<number | null>((done) => child.on("close", done));
    assert.ok(!output.includes(env.TLGRM_MCP_TOKEN || TOKEN), "the token was printed");
    return { code, output, stdout };
  };

  test("writes exactly two files on a machine without a session", async () => {
    telegram.fill(120);
    const { code, output } = await cli(["export", "@example", "--out", outDir]);
    assert.equal(code, 0, output);
    assert.match(output, /Example Group {2}120 new messages, 120 in total/);
    assert.deepEqual(readdirSync(outDir).sort(), ["authors.csv", "messages.jsonl"]);
  });

  test("takes a negative chat id, an account and --json", async () => {
    telegram.fill(2);
    await run();
    const args = ["export", "-1005000", "--account=other", "--out", outDir, "--json"];
    const { code, output, stdout } = await cli(args);
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(output, /unknown account "other" — available: solo/);
    const ok = await cli([
      "export",
      "@example",
      "--account",
      "solo",
      "--out",
      outDir,
      "--json",
    ]);
    assert.equal(JSON.parse(ok.stdout).total, 2);
  });

  const failing: [string, string[], Record<string, string>, RegExp][] = [
    [
      "a missing token",
      ["@example"],
      { TLGRM_MCP_TOKEN: "" },
      /TLGRM_MCP_TOKEN is not set/,
    ],
    [
      "a wrong token",
      ["@example"],
      { TLGRM_MCP_TOKEN: "wrong-one" },
      /rejected the token/,
    ],
    [
      "a token with a line break",
      ["@example"],
      { TLGRM_MCP_TOKEN: "broken\ntoken" },
      /TLGRM_MCP_TOKEN holds characters/,
    ],
    [
      "a missing address",
      ["@example"],
      { TLGRM_MCP_URL: "" },
      /TLGRM_MCP_URL is not set/,
    ],
    [
      "plain http to another host",
      ["@example"],
      { TLGRM_MCP_URL: "http://tg.example.com/mcp" },
      /must start with https/,
    ],
    [
      "an unreachable server",
      ["@example"],
      { TLGRM_MCP_URL: "http://127.0.0.1:7999/mcp" },
      /cannot reach http:\/\/127\.0\.0\.1:7999: ECONNREFUSED/,
    ],
    ["an unknown chat", ["@nobody"], {}, /chat "@nobody" not found/],
    ["a closed chat", ["@example_private"], {}, /no access to chat "@example_private"/],
    ["a token flag", ["@example", "--token", TOKEN], {}, /--token is not accepted/],
    [
      "a token flag with a dash in the value",
      ["@example", "--token", "-dashed"],
      { TLGRM_MCP_TOKEN: "-dashed" },
      /--token is not accepted/,
    ],
    [
      "a mistyped token flag",
      ["@example", `--tokn=${TOKEN}`],
      {},
      /Unknown flag: --tokn$/m,
    ],
    ["no chat", [], {}, /Name one chat/],
    ["an --out without a value", ["@example", "--out"], {}, /--out needs a value/],
  ];
  for (const [name, args, env, expected] of failing) {
    test(`${name} is an error with a non-zero code`, async () => {
      telegram.fill(1);
      const { code, output } = await cli(["export", ...args], env);
      assert.equal(code, 1);
      assert.match(output, expected);
      assert.ok(!existsSync(join(base, "tlgrm-export-example")));
    });
  }

  test("a server without the tool is named as the reason", async () => {
    const old = createHttpStub((body) => ({
      jsonrpc: "2.0",
      id: JSON.parse(body).id,
      result: {
        isError: true,
        content: [
          { type: "text", text: `MCP error -32602: Tool ${EXPORT_TOOL} not found` },
        ],
      },
    }));
    const address = await old.listen();
    const { code, output } = await cli(["export", "@example"], {
      TLGRM_MCP_URL: address,
    });
    old.close();
    assert.equal(code, 1);
    assert.match(output, /has no telegram-export-chat tool: update tlgrm on the server/);
  });
});

function createHttpStub(answer: (body: string) => unknown) {
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(answer(body)));
  });
  return {
    listen: () =>
      new Promise<string>((done) =>
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address() as { port: number };
          done(`http://127.0.0.1:${port}/mcp`);
        }),
      ),
    close: () => server.close(),
  };
}
