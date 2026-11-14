import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { readOpenRouterBenchmarks, openRouterBenchmarkPaths, SNAPSHOT_FRESH_MS, FAILED_ATTEMPT_PAUSE_MS } from "../src/global/observability/openrouter-benchmarks.js";

const KEY = "sk-or-v1-test" + "0".repeat(40);
const env = { OPENROUTER_BENCHMARKS_API_KEY: KEY };
const home = () => mkdtemp(join(tmpdir(), "kairo-or-snapshot-"));
const row = { source: "openrouter", model_permaslug: "openai/gpt-6", benchmark_type: "gpqa_diamond", accuracy: 0.9 };
const reply = data => new Response(JSON.stringify(data), { status: 200 });
async function seed(homeDir, fetchedAt) {
  const { snapshot } = openRouterBenchmarkPaths(homeDir);
  await mkdir(dirname(snapshot), { recursive: true });
  await writeFile(snapshot, JSON.stringify({ fetchedAt, rows: [row], meta: { as_of: "2026-11-14", citation: "upstream" } }));
}

test("no key fetches nothing and writes nothing", async () => {
  const homeDir = await home();
  let calls = 0;
  const result = await readOpenRouterBenchmarks({ homeDir, env: {}, fetchImpl: async () => { calls++; } });
  assert.equal(result.status, "no_key");
  assert.deepEqual(result.rows, []);
  assert.equal(calls, 0);
  assert.deepEqual(await readdir(homeDir), []);
});

test("one unfiltered request stores only allowed scalar fields and metadata, never a key or response object", async () => {
  const homeDir = await home();
  let calls = 0;
  const result = await readOpenRouterBenchmarks({ homeDir, env, fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, "https://openrouter.ai/api/v1/benchmarks");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.Authorization, "Bearer " + KEY);
    const lock = await readFile(openRouterBenchmarkPaths(homeDir).lock, "utf8");
    assert.ok(!lock.includes(KEY));
    return reply({ data: [{ ...row, display_name: KEY, category: { secret: KEY }, unknown: KEY }],
      meta: { as_of: "2026-11-14", citation: "Source " + KEY, unknown: KEY }, unknown: KEY });
  } });
  assert.equal(calls, 1);
  assert.equal(result.status, "live");
  const text = await readFile(openRouterBenchmarkPaths(homeDir).snapshot, "utf8");
  assert.ok(!text.includes(KEY));
  assert.ok(!text.includes("unknown"));
  const doc = JSON.parse(text);
  assert.deepEqual(Object.keys(doc).sort(), ["fetchedAt", "meta", "rows"]);
  assert.deepEqual(doc.rows, [{ ...row, display_name: "[redacted]" }]);
  assert.deepEqual(doc.meta, { as_of: "2026-11-14", citation: "Source [redacted]" });
});

test("freshness, stale refresh, failed-attempt pause, cache-only and concurrent reads obey the budget", async () => {
  const homeDir = await home();
  assert.equal(SNAPSHOT_FRESH_MS, 24 * 3600000);
  assert.equal(FAILED_ATTEMPT_PAUSE_MS, 3600000);
  let calls = 0;
  const fetchImpl = async () => { calls++; return reply({ data: [row] }); };
  await seed(homeDir, new Date().toISOString());
  await readOpenRouterBenchmarks({ homeDir, env, fetchImpl });
  assert.equal(calls, 0);
  await seed(homeDir, new Date(Date.now() - SNAPSHOT_FRESH_MS - 1000).toISOString());
  const [a, b] = await Promise.all([1, 2].map(() => readOpenRouterBenchmarks({ homeDir, env, fetchImpl })));
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  await seed(homeDir, new Date(Date.now() - SNAPSHOT_FRESH_MS - 1000).toISOString());
  const failed = await readOpenRouterBenchmarks({ homeDir, env, fetchImpl: async () => { calls++; throw Error(KEY); } });
  assert.equal(failed.status, "cached");
  assert.equal(failed.error, "unavailable");
  assert.deepEqual(failed.rows, [row]);
  assert.ok(!JSON.stringify(failed).includes(KEY));
  const { snapshot, lock } = openRouterBenchmarkPaths(homeDir);
  const before = await readFile(snapshot, "utf8");
  assert.ok(!before.includes(KEY));
  await assert.rejects(readFile(lock), { code: "ENOENT" });
  await readOpenRouterBenchmarks({ homeDir, env, fetchImpl });
  assert.equal(calls, 2);
  await readOpenRouterBenchmarks({ homeDir, env, cacheOnly: true, fetchImpl,
    mkdir: () => { throw Error("must not write"); }, writeAtomicJson: () => { throw Error("must not write"); } });
  assert.equal(calls, 2);
  assert.equal(await readFile(snapshot, "utf8"), before);
});

test("cache-only without a snapshot makes no request and no files", async () => {
  const homeDir = await home();
  const result = await readOpenRouterBenchmarks({ homeDir, env, cacheOnly: true, fetchImpl: () => { throw Error("must not fetch"); } });
  assert.deepEqual(result.rows, []);
  assert.deepEqual(await readdir(homeDir), []);
});


test("inference environment key does not enable benchmark requests", async () => {
  const homeDir = await home();
  let calls = 0;
  const result = await readOpenRouterBenchmarks({ homeDir,
    env: { OPENROUTER_API_KEY: KEY },
    fetchImpl: async () => { calls++; return reply({ data: [row] }); }
  });
  assert.equal(result.status, "no_key");
  assert.equal(result.error, "no_key");
  assert.equal(calls, 0);
  assert.deepEqual(await readdir(homeDir), []);
});

test("oversized response is unexpected and never persists partial rows", async () => {
  const homeDir = await home();
  await seed(homeDir, new Date(Date.now() - SNAPSHOT_FRESH_MS - 1000).toISOString());
  const result = await readOpenRouterBenchmarks({ homeDir, env,
    fetchImpl: async () => reply({ data: [{ ...row, display_name: "x".repeat(16 * 1024 * 1024) }] })
  });
  assert.equal(result.status, "cached");
  assert.equal(result.error, "unexpected");
  assert.deepEqual(result.rows, [row]);
  const stored = JSON.parse(await readFile(openRouterBenchmarkPaths(homeDir).snapshot, "utf8"));
  assert.deepEqual(stored.rows, [row]);
  assert.equal(stored.lastError, "unexpected");
});

test("benchmark response retains at most 20000 rows", async () => {
  const homeDir = await home();
  const rows = Array.from({ length: 20001 }, (_, i) => ({ ...row, display_name: String(i) }));
  const result = await readOpenRouterBenchmarks({ homeDir, env,
    fetchImpl: async () => reply({ data: rows })
  });
  assert.equal(result.status, "live");
  assert.deepEqual(result.rows, rows.slice(0, 20000));
  const stored = JSON.parse(await readFile(openRouterBenchmarkPaths(homeDir).snapshot, "utf8"));
  assert.deepEqual(stored.rows, rows.slice(0, 20000));
});
