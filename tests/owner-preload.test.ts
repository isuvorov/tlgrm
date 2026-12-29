import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/utils/config.ts";
import { ownerArgs, ownerPreloadPath, packageDistDir } from "../src/utils/paths.ts";

describe("owner preload", () => {
  test("the owner is started with the preload ahead of the package CLI", () => {
    const args = ownerArgs(loadConfig());
    assert.equal(args[0], "--import");
    assert.equal(args[1], pathToFileURL(ownerPreloadPath()).href);
    assert.match(args[2] ?? "", /mcp-telegram\/dist\/cli\.js$/);
    assert.equal(args[3], "serve");
  });

  test("every patch finds its place in the installed package", () => {
    // The owner's argv[1] is the package CLI; a stand-in script whose directory
    // holds a link to the real telegram-client.js exercises the same lookup.
    const dist = packageDistDir(loadConfig());
    assert.ok(dist);
    const dir = mkdtempSync(join(tmpdir(), "tlgrm-preload-"));
    try {
      const client = realpathSync(join(dist, "telegram-client.js"));
      symlinkSync(client, join(dir, "telegram-client.js"));
      const probe = join(dir, "probe.mjs");
      writeFileSync(probe, "");
      const { status, stderr } = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(ownerPreloadPath()).href, probe],
        { env: { ...process.env, TLGRM_OWNER_PRELOAD: "1" }, encoding: "utf8" },
      );
      assert.equal(status, 0);
      assert.doesNotMatch(stderr, /owner preload/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
