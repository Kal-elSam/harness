// Read-only Claude on the direct run path (L1). The allow-default sandbox-exec profile (writes denied under the project root only, the home and
// every other path writable) is retired: a read-only Claude launch either carries the contained srt profile (`kairo team exec`) or is refused.
// The refusal tests run on every platform; the real canary is skipped with an explicit reason where macOS or the pinned srt is missing.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as readonly from "../src/global/runtime/readonly-containment.js";
import { ReadOnlyIsolationError, verifyClaudeReadOnlySandbox } from "../src/global/runtime/readonly-containment.js";
import { PINNED_SRT } from "../src/global/runtime/claude-write-containment.js";
import claude, { buildClaudeLaunch, preflightClaude } from "../src/global/runtime/execution-adapters/claude.js";
import { makeTempGitRepo, snapshotTree } from "./helpers/readonly-canary.js";

const liveSkip = (() => {
  if (process.platform !== "darwin") return "the contained read-only canary needs macOS (Seatbelt through srt)";
  const srt = join(process.env.HARNESS_HOME ?? process.env.HOME ?? "", ".harness", "tools", "sandbox-runtime", PINNED_SRT.version, "node_modules", ".bin", "srt");
  return existsSync(srt) ? false : `the Kairo-pinned srt ${PINNED_SRT.version} is not installed at ${srt}`;
})();

test("the allow-default sandbox-exec profile is gone: no profile builder, no wrapper, no sandbox-exec path is exported", () => {
  for (const name of ["buildReadOnlyWriteProfile", "wrapWithWriteSandbox", "SANDBOX_EXEC_PATH"]) assert.equal(name in readonly, false, name);
});

test("a read-only Claude launch with no contained profile is refused on every platform: no sandbox-exec command, nothing built", () => {
  for (const permissions of [["read-only"], ["READ-ONLY"], [" read-only "]]) {
    assert.throws(
      () => buildClaudeLaunch({ task: "t", cwd: "/tmp", model: "haiku", permissions }),
      (error) => error instanceof ReadOnlyIsolationError && error.code === "isolation_unavailable" && /kairo team exec/.test(error.message) && /retired/.test(error.message)
    );
  }
  assert.throws(() => claude.buildLaunch({ task: "t", cwd: "/tmp", model: "haiku", permissions: ["read-only", "force"] }), /read-only/i, "read-only stays exclusive of bypass permissions");
});

test("preflight of a read-only Claude run with no contained profile refuses before auth is ever contacted", async () => {
  let authCalls = 0;
  await assert.rejects(
    () => preflightClaude({ cwd: "/tmp", permissions: ["read-only"], verifyAuth: async () => { authCalls += 1; return { mode: "subscription" }; } }),
    (error) => error instanceof ReadOnlyIsolationError && error.code === "isolation_unavailable"
  );
  assert.equal(authCalls, 0);
});

test("the historical read-only canary name is the CONTAINED canary: a platform without verified containment refuses, never a weaker profile", async () => {
  await assert.rejects(
    () => verifyClaudeReadOnlySandbox({ cwd: "/tmp", platform: "linux" }),
    (error) => error instanceof ReadOnlyIsolationError && error.code === "isolation_unavailable" && /macOS/.test(error.message)
  );
});

test("real contained read-only preflight passes for a temp repo and leaves no file behind (macOS, pinned srt)", { skip: liveSkip }, async () => {
  const root = makeTempGitRepo();
  try {
    const before = snapshotTree(root);
    const result = await verifyClaudeReadOnlySandbox({ cwd: root });
    assert.equal(result.verified, true);
    assert.equal(result.mode, "read-only");
    assert.deepEqual(snapshotTree(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
