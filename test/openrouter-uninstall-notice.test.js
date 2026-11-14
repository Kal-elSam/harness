import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGlobalUninstall } from "../src/global/global-cli.js";
import { storedKeyKeptNotice } from "../src/global/observability/artificial-analysis-key.js";

test("H7 uninstall names both stored keys, preserves AA-only text and omits absent keys", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-or-uninstall-"));
  const previous = process.env.HARNESS_HOME;
  const log = console.log;
  try {
    process.env.HARNESS_HOME = homeDir;
    const dir = join(homeDir, ".harness", "secrets");
    await mkdir(dir, { recursive: true });
    for (const files of [[], ["artificial-analysis.key"], ["artificial-analysis.key", "openrouter.key"]]) {
      for (const file of files) await writeFile(join(dir, file), "synthetic-placeholder\n");
      const lines = [];
      console.log = line => lines.push(line);
      await runGlobalUninstall({ dryRun: true }, { version: "test" });
      const notices = lines.filter(line => line.startsWith("A stored "));
      assert.equal(notices.length, files.length);
      if (files.length) assert.equal(notices[0], storedKeyKeptNotice({ homeDir, dryRun: true }));
      if (files.length === 2) assert.match(notices[1], /stored OpenRouter key would be kept/);
    }
  } finally {
    console.log = log;
    if (previous === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = previous;
    await rm(homeDir, { recursive: true, force: true });
  }
});
