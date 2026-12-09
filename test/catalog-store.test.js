import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSnapshot } from "../src/global/catalog/contract.js";
import {
  CATALOG_HISTORY_LIMIT, catalogProviderPaths, listSnapshotHistory, readCurrentSnapshot,
  withCatalogLock, writeCatalogSnapshot
} from "../src/global/catalog/store.js";
import { harnessHomePaths } from "../src/global/paths.js";

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), "kairo-catalog-store-"));
  try { await fn(home); } finally { await rm(home, { recursive: true, force: true }); }
}
function snap(minute, models = [{ id: "claude-opus-5-5", existence: "documented" }]) {
  return buildSnapshot({
    provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged",
    fetchedAt: new Date(Date.UTC(2026, 10, 18, 0, minute)).toISOString(), adapterVersion: "1", models
  });
}

test("catalogDir lives under the harness root and paths are per provider", async () => {
  const paths = harnessHomePaths("/h");
  assert.equal(paths.catalogDir, "/h/.harness/catalog");
  const p = catalogProviderPaths("/h", "claude");
  assert.equal(p.currentPath, "/h/.harness/catalog/claude/current.json");
  assert.equal(p.historyDir, "/h/.harness/catalog/claude/history");
  assert.equal(p.changesPath, "/h/.harness/catalog/claude/changes.jsonl");
  assert.equal(p.pendingPath, "/h/.harness/catalog/claude/pending-reevaluation.json");
  assert.throws(() => catalogProviderPaths("/h", "../escape"));
});

test("write publishes current.json and a history file, and reads them back", async () => {
  await withHome(async (home) => {
    const snapshot = snap(1);
    const result = await writeCatalogSnapshot(home, "claude", snapshot);
    assert.equal(result.status, "written");
    assert.deepEqual(await readCurrentSnapshot(home, "claude"), snapshot);
    const files = await readdir(catalogProviderPaths(home, "claude").historyDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^2026-11-18T00-01-00-000Z-[0-9a-f]{8}\.json$/);
    assert.ok(files[0].includes(snapshot.digest.slice(0, 8)));
    assert.deepEqual((await listSnapshotHistory(home, "claude")).map((s) => s.digest), [snapshot.digest]);
  });
});

test("history keeps the newest 20 and lists newest first", async () => {
  await withHome(async (home) => {
    assert.equal(CATALOG_HISTORY_LIMIT, 20);
    for (let minute = 1; minute <= 23; minute += 1) {
      await writeCatalogSnapshot(home, "claude", snap(minute, [{ id: `claude-model-${minute}`, existence: "documented" }]));
    }
    const files = await readdir(catalogProviderPaths(home, "claude").historyDir);
    assert.equal(files.length, 20);
    const history = await listSnapshotHistory(home, "claude");
    assert.equal(history.length, 20);
    assert.equal(history[0].fetchedAt, new Date(Date.UTC(2026, 10, 18, 0, 23)).toISOString());
    assert.equal(history[19].fetchedAt, new Date(Date.UTC(2026, 10, 18, 0, 4)).toISOString());
  });
});

test("a snapshot above the size cap is refused and nothing is written", async () => {
  await withHome(async (home) => {
    const models = Array.from({ length: 1500 }, (_, i) => ({
      id: `claude-model-${i}`, existence: "hint",
      evidenceRefs: Array.from({ length: 6 }, (_, j) => ({ source: "artificial-analysis", slug: `claude-model-${i}-variant-${j}-padding-padding`, fetchedAt: null }))
    }));
    const result = await writeCatalogSnapshot(home, "claude", snap(1, models));
    assert.equal(result.status, "too_large");
    assert.equal(await readCurrentSnapshot(home, "claude"), null);
    await assert.rejects(stat(catalogProviderPaths(home, "claude").historyDir));
  });
});

test("corrupt or foreign files read as null and are skipped in history", async () => {
  await withHome(async (home) => {
    await writeCatalogSnapshot(home, "claude", snap(1));
    const p = catalogProviderPaths(home, "claude");
    await writeFile(p.currentPath, "{not json");
    assert.equal(await readCurrentSnapshot(home, "claude"), null);
    await writeFile(p.currentPath, JSON.stringify({ schema: "other/v1" }));
    assert.equal(await readCurrentSnapshot(home, "claude"), null);
    await writeFile(join(p.historyDir, "2026-11-18T00-02-00-000Z-deadbeef.json"), "garbage");
    assert.equal((await listSnapshotHistory(home, "claude")).length, 1);
    assert.equal(await readCurrentSnapshot(home, "never-written"), null);
  });
});

test("no secret or email reaches the disk", async () => {
  await withHome(async (home) => {
    const snapshot = snap(1, [{
      id: "claude-opus-5-5", existence: "documented", displayName: "owner@example.com",
      evidenceRefs: [{ source: "entitlement", slug: "sk-ant-abcdefghijklmnop1234", fetchedAt: null }]
    }]);
    await writeCatalogSnapshot(home, "claude", snapshot);
    const p = catalogProviderPaths(home, "claude");
    const text = await readFile(p.currentPath, "utf8");
    assert.doesNotMatch(text, /@|sk-ant/);
  });
});

test("writers are serialized by a lock and a held lock yields busy", async () => {
  await withHome(async (home) => {
    let inside = 0;
    let maxInside = 0;
    const work = async () => {
      inside += 1; maxInside = Math.max(maxInside, inside);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inside -= 1;
    };
    await Promise.all([1, 2, 3].map(() => withCatalogLock(home, "claude", work)));
    assert.equal(maxInside, 1);

    const lockDir = `${catalogProviderPaths(home, "claude").dir}/.lock`;
    await mkdir(lockDir, { recursive: true });
    const busy = await writeCatalogSnapshot(home, "claude", snap(1), { lockWaitMs: 30 });
    assert.equal(busy.status, "busy");
  });
});

test("a stale lock from a crashed writer is recovered", async () => {
  await withHome(async (home) => {
    const lockDir = `${catalogProviderPaths(home, "claude").dir}/.lock`;
    await mkdir(lockDir, { recursive: true });
    const result = await writeCatalogSnapshot(home, "claude", snap(1), { lockWaitMs: 200, lockStaleMs: -1 });
    assert.equal(result.status, "written");
  });
});
