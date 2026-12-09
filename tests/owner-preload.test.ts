import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { isVideoNote, withVideoNotes } from "../src/owner-preload.ts";
import { loadConfig } from "../src/utils/config.ts";
import { ownerArgs, ownerPreloadPath, packageDistDir } from "../src/utils/paths.ts";

const round = {
  document: {
    attributes: [{ className: "DocumentAttributeVideo", roundMessage: true }],
  },
};
const plain = {
  document: {
    attributes: [{ className: "DocumentAttributeVideo", roundMessage: false }],
  },
};

describe("owner preload", () => {
  test("tells a round video from a plain one", () => {
    assert.equal(isVideoNote(round), true);
    assert.equal(isVideoNote(plain), false);
    assert.equal(isVideoNote(undefined), false);
    assert.equal(isVideoNote({}), false);
  });

  test("relabels only videos that are round", () => {
    const extract = withVideoNotes(function (this: unknown, media: unknown) {
      return media === undefined ? undefined : { type: "video", size: 1 };
    });
    assert.deepEqual(extract(round), { type: "video_note", size: 1 });
    assert.deepEqual(extract(plain), { type: "video", size: 1 });
    assert.equal(extract(undefined), undefined);
  });

  test("the owner is started with the preload ahead of the package CLI", () => {
    const args = ownerArgs(loadConfig());
    assert.equal(args[0], "--import");
    assert.equal(args[1], pathToFileURL(ownerPreloadPath()).href);
    assert.match(args[2] ?? "", /mcp-telegram\/dist\/cli\.js$/);
    assert.equal(args[3], "serve");
  });

  test("patches the package's real class, judged on real GramJS objects", () => {
    // The owner's argv[1] is the package CLI; a stand-in script whose directory
    // holds a link to the real telegram-client.js exercises the same lookup.
    const dist = packageDistDir(loadConfig());
    assert.ok(dist);
    const dir = mkdtempSync(join(tmpdir(), "tlgrm-preload-"));
    try {
      const client = realpathSync(join(dist, "telegram-client.js"));
      symlinkSync(client, join(dir, "telegram-client.js"));
      const probe = join(dir, "probe.mjs");
      writeFileSync(
        probe,
        `
import { createRequire } from "node:module";
const { TelegramService } = await import(${JSON.stringify(pathToFileURL(client).href)});
const { Api } = createRequire(${JSON.stringify(client)})("telegram");
const doc = (attr) => new Api.MessageMediaDocument({
  document: new Api.Document({ id: 1n, accessHash: 1n, fileReference: Buffer.alloc(0),
    date: 0, mimeType: "video/mp4", size: 1n, dcId: 1, attributes: [attr] }),
});
const video = (roundMessage) => new Api.DocumentAttributeVideo({ duration: 3, w: 240, h: 240, roundMessage });
const extract = (m) => TelegramService.prototype.extractMediaInfo.call({}, m)?.type;
console.log(JSON.stringify([extract(doc(video(true))), extract(doc(video(false)))]));
`,
      );
      const out = execFileSync(
        process.execPath,
        ["--import", pathToFileURL(ownerPreloadPath()).href, probe],
        { env: { ...process.env, TLGRM_OWNER_PRELOAD: "1" }, encoding: "utf8" },
      );
      assert.deepEqual(JSON.parse(out.trim().split("\n").at(-1) ?? ""), [
        "video_note",
        "video",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
