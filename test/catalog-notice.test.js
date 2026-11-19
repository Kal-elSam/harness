import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readClaudeCatalog } from "../src/global/catalog/adapters/claude-compat.js";
import { refreshClaudeCatalog } from "../src/global/catalog/refresh.js";
import { catalogProviderPaths } from "../src/global/catalog/store.js";
import {
  acknowledgePendingReevaluation, clearPendingReevaluation, readCatalogAcks, readCatalogChanges, readPendingReevaluation, recordCatalogChange, summarizeDiff
} from "../src/global/catalog/notice.js";

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), "kairo-catalog-notice-"));
  try { await fn(home); } finally { await rm(home, { recursive: true, force: true }); }
}
const diff = (overrides = {}) => ({
  initial: false, fromDigest: "a".repeat(64), toDigest: "b".repeat(64),
  added: ["claude-fable-5-2"], removed: [], accessChanged: [], aliasChanged: [], newerGenerationDetected: [], coverageChanged: null,
  ...overrides
});

test("a change is appended to changes.jsonl and raises one pending notice", async () => {
  await withHome(async (home) => {
    const result = await recordCatalogChange(home, "claude", { diff: diff(), at: "2026-11-18T10:00:00.000Z" });
    assert.equal(result.recorded, true);
    const lines = (await readFile(catalogProviderPaths(home, "claude").changesPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.schema, "kairo.catalog-change/v1");
    assert.equal(entry.toDigest, "b".repeat(64));
    assert.deepEqual(entry.summary.added, ["claude-fable-5-2"]);
    const pending = await readPendingReevaluation(home, "claude");
    assert.equal(pending.schema, "kairo.catalog-pending/v1");
    assert.equal(pending.changeCount, 1);
    assert.equal(pending.toDigest, "b".repeat(64));
    assert.equal(pending.firstDetectedAt, "2026-11-18T10:00:00.000Z");
    assert.match(pending.note, /approved teams are not modified/i);
  });
});

test("repeated changes accumulate in the pending notice without losing the first detection", async () => {
  await withHome(async (home) => {
    await recordCatalogChange(home, "claude", { diff: diff(), at: "2026-11-18T10:00:00.000Z" });
    await recordCatalogChange(home, "claude", {
      diff: diff({ fromDigest: "b".repeat(64), toDigest: "c".repeat(64), added: [], accessChanged: [{ id: "claude-fable-5-2", from: "unverified", to: "allowed" }] }),
      at: "2026-11-18T11:00:00.000Z"
    });
    const pending = await readPendingReevaluation(home, "claude");
    assert.equal(pending.changeCount, 2);
    assert.equal(pending.firstDetectedAt, "2026-11-18T10:00:00.000Z");
    assert.equal(pending.updatedAt, "2026-11-18T11:00:00.000Z");
    assert.equal(pending.fromDigest, "a".repeat(64));
    assert.equal(pending.toDigest, "c".repeat(64));
    assert.equal(pending.changes.length, 2);
  });
});

test("a baseline or empty diff records nothing", async () => {
  await withHome(async (home) => {
    assert.equal((await recordCatalogChange(home, "claude", { diff: diff({ initial: true }), at: "2026-11-18T10:00:00.000Z" })).recorded, false);
    assert.equal((await recordCatalogChange(home, "claude", { diff: diff({ added: [] }), at: "2026-11-18T10:00:00.000Z" })).recorded, false);
    await assert.rejects(stat(catalogProviderPaths(home, "claude").changesPath));
    assert.equal(await readPendingReevaluation(home, "claude"), null);
  });
});

test("readCatalogChanges returns the entries after a digest, or all when it is unknown", async () => {
  await withHome(async (home) => {
    const d = (n) => String(n).repeat(64);
    await recordCatalogChange(home, "claude", { diff: diff({ fromDigest: d(1), toDigest: d(2) }), at: "2026-11-18T10:00:00.000Z" });
    await recordCatalogChange(home, "claude", { diff: diff({ fromDigest: d(2), toDigest: d(3) }), at: "2026-11-18T11:00:00.000Z" });
    await recordCatalogChange(home, "claude", { diff: diff({ fromDigest: d(3), toDigest: d(4) }), at: "2026-11-18T12:00:00.000Z" });
    assert.deepEqual((await readCatalogChanges(home, "claude", d(2))).map((e) => e.toDigest), [d(3), d(4)]);
    assert.deepEqual((await readCatalogChanges(home, "claude", d(4))).map((e) => e.toDigest), []);
    assert.equal((await readCatalogChanges(home, "claude", d(9))).length, 3);
    assert.equal((await readCatalogChanges(home, "claude")).length, 3);
    assert.deepEqual(await readCatalogChanges(home, "other"), []);
  });
});

test("corrupt lines and a corrupt pending file are tolerated", async () => {
  await withHome(async (home) => {
    await recordCatalogChange(home, "claude", { diff: diff(), at: "2026-11-18T10:00:00.000Z" });
    const paths = catalogProviderPaths(home, "claude");
    await appendFile(paths.changesPath, "not json\n");
    assert.equal((await readCatalogChanges(home, "claude")).length, 1);
    await writeFile(paths.pendingPath, "{broken");
    assert.equal(await readPendingReevaluation(home, "claude"), null);
  });
});

test("the pending notice is cleared only by an explicit call", async () => {
  await withHome(async (home) => {
    await recordCatalogChange(home, "claude", { diff: diff(), at: "2026-11-18T10:00:00.000Z" });
    assert.ok(await readPendingReevaluation(home, "claude"));
    await clearPendingReevaluation(home, "claude");
    assert.equal(await readPendingReevaluation(home, "claude"), null);
  });
});

test("acknowledging clears the notice by digest, records an ack and keeps every change line", async () => {
  await withHome(async (home) => {
    await recordCatalogChange(home, "claude", { diff: diff(), at: "2026-11-18T10:00:00.000Z" });
    const paths = catalogProviderPaths(home, "claude");
    const before = await readFile(paths.changesPath, "utf8");
    const result = await acknowledgePendingReevaluation(home, "claude", { digest: "b".repeat(64), at: "2026-11-18T11:00:00.000Z" });
    assert.equal(result.status, "acknowledged");
    assert.equal(result.digest, "b".repeat(64));
    assert.equal(result.changeCount, 1);
    assert.equal(await readPendingReevaluation(home, "claude"), null);
    const after = await readFile(paths.changesPath, "utf8");
    assert.ok(after.startsWith(before), "append-only: the earlier bytes are untouched");
    assert.equal(after.trim().split("\n").length, 2);
    assert.equal((await readCatalogChanges(home, "claude")).length, 1, "the ack is not a change");
    const acks = await readCatalogAcks(home, "claude");
    assert.equal(acks.length, 1);
    assert.equal(acks[0].digest, "b".repeat(64));
    assert.equal(acks[0].at, "2026-11-18T11:00:00.000Z");
    assert.equal(acks[0].schema, "kairo.catalog-ack/v1");
  });
});

test("acknowledging is idempotent: a second call finds nothing pending and writes nothing", async () => {
  await withHome(async (home) => {
    await recordCatalogChange(home, "claude", { diff: diff(), at: "2026-11-18T10:00:00.000Z" });
    await acknowledgePendingReevaluation(home, "claude", { digest: "b".repeat(64) });
    const paths = catalogProviderPaths(home, "claude");
    const before = await readFile(paths.changesPath, "utf8");
    const again = await acknowledgePendingReevaluation(home, "claude", { digest: "b".repeat(64) });
    assert.equal(again.status, "nothing_pending");
    assert.equal(await readFile(paths.changesPath, "utf8"), before);
    assert.equal((await readCatalogAcks(home, "claude")).length, 1);
  });
});

test("acknowledging refuses a digest that is not the current pending digest", async () => {
  await withHome(async (home) => {
    await recordCatalogChange(home, "claude", { diff: diff(), at: "2026-11-18T10:00:00.000Z" });
    const paths = catalogProviderPaths(home, "claude");
    const before = await readFile(paths.changesPath, "utf8");
    for (const digest of ["c".repeat(64), undefined, ""]) {
      const result = await acknowledgePendingReevaluation(home, "claude", { digest });
      assert.equal(result.status, "digest_mismatch");
      assert.equal(result.pendingDigest, "b".repeat(64));
    }
    assert.ok(await readPendingReevaluation(home, "claude"), "the notice stays");
    assert.equal(await readFile(paths.changesPath, "utf8"), before);
  });
});

test("a change after an ack raises a new pending notice and the ack survives later rewrites", async () => {
  await withHome(async (home) => {
    await recordCatalogChange(home, "claude", { diff: diff(), at: "2026-11-18T10:00:00.000Z" });
    await acknowledgePendingReevaluation(home, "claude", { digest: "b".repeat(64), at: "2026-11-18T11:00:00.000Z" });
    await recordCatalogChange(home, "claude", { diff: diff({ fromDigest: "b".repeat(64), toDigest: "c".repeat(64) }), at: "2026-11-18T12:00:00.000Z" });
    const pending = await readPendingReevaluation(home, "claude");
    assert.equal(pending.changeCount, 1, "a fresh notice, not the acknowledged one");
    assert.equal(pending.firstDetectedAt, "2026-11-18T12:00:00.000Z");
    assert.equal(pending.toDigest, "c".repeat(64));
    assert.equal((await readCatalogChanges(home, "claude")).length, 2);
    assert.equal((await readCatalogAcks(home, "claude")).length, 1, "the rewrite kept the ack line");
    const stale = await acknowledgePendingReevaluation(home, "claude", { digest: "b".repeat(64) });
    assert.equal(stale.status, "digest_mismatch", "the old digest cannot clear the new notice");
  });
});

test("acknowledging with nothing pending creates no file", async () => {
  await withHome(async (home) => {
    const result = await acknowledgePendingReevaluation(home, "claude", { digest: "b".repeat(64) });
    assert.equal(result.status, "nothing_pending");
    await assert.rejects(stat(catalogProviderPaths(home, "claude").changesPath));
  });
});

test("summarizeDiff carries ids and counts only", () => {
  const summary = summarizeDiff(diff({ added: Array.from({ length: 80 }, (_, i) => `claude-model-${i}`) }));
  assert.equal(summary.added.length, 50);
  assert.equal(summary.addedCount, 80);
});

// ---- full refresh: change notice, approved teams untouched, offline ----

const aaCache = (slugs, at = "2026-11-18T06:00:00.000Z") => ({ fetchedAt: at, models: slugs.map((slug) => ({ slug, creator: "anthropic", intelligenceIndex: 70 })) });
const clock = (start) => { let t = Date.parse(start); return () => (t += 60_000); };
const noNet = () => { throw new Error("network is forbidden in this test"); };

async function hashTree(root, skip) {
  const out = {};
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (skip(path)) continue;
      if (entry.isDirectory()) await walk(path);
      else out[path.slice(root.length)] = createHash("sha256").update(await readFile(path)).digest("hex");
    }
  }
  await walk(root);
  return out;
}

test("refresh: the first run is a baseline, a later newer generation raises a pending notice", async () => {
  await withHome(async (home) => {
    const now = clock("2026-11-18T10:00:00.000Z");
    let slugs = ["claude-fable-5-2-high"];
    const deps = { fetchImpl: noNet, readAa: async () => aaCache(slugs), readOpenRouter: async () => ({ fetchedAt: null, rows: [] }) };
    const first = await refreshClaudeCatalog({ homeDir: home, now, deps });
    assert.equal(first.status, "written");
    assert.equal(first.diff.initial, true);
    assert.equal(await readPendingReevaluation(home, "claude"), null);
    assert.deepEqual(await readCatalogChanges(home, "claude"), []);

    slugs = ["claude-fable-5-2-high", "claude-fable-5-3"];
    const second = await refreshClaudeCatalog({ homeDir: home, now, deps });
    assert.deepEqual(second.diff.added, ["claude-fable-5-3"]);
    assert.deepEqual(second.diff.newerGenerationDetected.map((d) => [d.lineageKey, d.from, d.to]), [["claude-fable", 5.2, 5.3]]);
    const pending = await readPendingReevaluation(home, "claude");
    assert.equal(pending.changeCount, 1);
    assert.equal(pending.toDigest, second.digest);
    assert.deepEqual((await readCatalogChanges(home, "claude", first.digest)).map((e) => e.toDigest), [second.digest]);

    const view = await readClaudeCatalog({ homeDir: home, nowMs: Date.parse("2026-11-18T10:30:00.000Z") });
    assert.deepEqual(view.candidates.map((c) => c.id), ["claude-fable-5-2", "claude-fable-5-3"]);
    assert.equal(view.models.some((m) => m.id.startsWith("claude-fable-5-3")), false);
    assert.equal(view.candidates.every((c) => c.launchable === false), true);
  });
});

test("refresh never changes approved teams, strategies or any file outside the catalog", async () => {
  await withHome(async (home) => {
    const root = join(home, ".harness");
    const session = join(root, "sessions", "proj-abc123");
    await mkdir(session, { recursive: true });
    await writeFile(join(session, "project-strategy.json"), JSON.stringify({ schema: "kairo.project-strategy/v1", status: "approved", roles: { builder: "claude-opus-5-5" } }, null, 2));
    await writeFile(join(session, "team.json"), "{\"approved\":true}\n");
    await writeFile(join(root, "claude-entitlement.json"), JSON.stringify({ fetchedAt: "2026-11-18T00:00:00.000Z", models: {} }));
    await writeFile(join(root, "model-intelligence.json"), JSON.stringify(aaCache(["claude-fable-5-2"])));
    await writeFile(join(root, "openrouter-benchmarks.json"), JSON.stringify({ fetchedAt: "2026-11-18T05:00:00.000Z", rows: [{ model_permaslug: "anthropic/claude-fable-5.2-20261109" }], meta: {} }));
    const skipCatalog = (path) => path.startsWith(join(root, "catalog"));
    const before = await hashTree(home, skipCatalog);

    const realFetch = globalThis.fetch;
    globalThis.fetch = noNet;
    try {
      const now = clock("2026-11-18T10:00:00.000Z");
      const deps = { fetchImpl: noNet, env: {} };
      assert.equal((await refreshClaudeCatalog({ homeDir: home, now, deps })).status, "written");
      await writeFile(join(root, "model-intelligence.json"), JSON.stringify(aaCache(["claude-fable-5-2", "claude-fable-5-4"])));
      const beforeSecond = await hashTree(home, skipCatalog);
      const second = await refreshClaudeCatalog({ homeDir: home, now, deps });
      assert.equal(second.status, "written");
      assert.ok(second.diff.added.includes("claude-fable-5-4"));
      assert.deepEqual(await hashTree(home, skipCatalog), beforeSecond, "a change must not touch any store outside the catalog");
    } finally { globalThis.fetch = realFetch; }
    assert.equal(before["/.harness/sessions/proj-abc123/project-strategy.json"], (await hashTree(home, skipCatalog))["/.harness/sessions/proj-abc123/project-strategy.json"]);
    assert.ok((await readdir(join(root, "catalog", "claude"))).includes("pending-reevaluation.json"));
  });
});

test("refresh stores nothing when the documented source fails, and reports a held lock as busy", async () => {
  await withHome(async (home) => {
    const failed = await refreshClaudeCatalog({ homeDir: home, deps: { fetchImpl: noNet, readModels: () => { throw new Error("x"); }, readAa: async () => null, readOpenRouter: async () => null } });
    assert.deepEqual(failed, { status: "failed", reason: "no_documented_models" });
    await assert.rejects(stat(catalogProviderPaths(home, "claude").dir));
    await mkdir(join(catalogProviderPaths(home, "claude").dir, ".lock"), { recursive: true });
    const busy = await refreshClaudeCatalog({ homeDir: home, deps: { fetchImpl: noNet, env: {} }, lockOptions: { lockWaitMs: 30 } });
    assert.equal(busy.status, "busy");
  });
});

test("a hint source disappearing between refreshes never reports a removal", async () => {
  await withHome(async (home) => {
    const now = clock("2026-11-18T10:00:00.000Z");
    let slugs = ["claude-fable-5-2"];
    const deps = { fetchImpl: noNet, readAa: async () => aaCache(slugs), readOpenRouter: async () => null };
    await refreshClaudeCatalog({ homeDir: home, now, deps });
    slugs = [];
    await refreshClaudeCatalog({ homeDir: home, now, deps });
    const third = await refreshClaudeCatalog({ homeDir: home, now, deps });
    assert.deepEqual(third.diff.removed, []);
    assert.equal((await readCatalogChanges(home, "claude")).every((e) => e.summary.removedCount === 0), true);
  });
});
