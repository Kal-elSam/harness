import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FAILED_ATTEMPT_PAUSE_MS, SNAPSHOT_FRESH_MS, readArtificialAnalysisModels } from "../src/global/observability/artificial-analysis-models.js";
import { harnessHomePaths } from "../src/global/paths.js";

const originalKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;
beforeEach(() => { process.env.ARTIFICIAL_ANALYSIS_API_KEY = "aa_fixture_secret"; });
after(() => {
  if (originalKey === undefined) delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  else process.env.ARTIFICIAL_ANALYSIS_API_KEY = originalKey;
});

async function tempHome() {
  return mkdtemp(join(tmpdir(), "kairo-home-"));
}

function fakeResponse(body, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

test("returns unknown, never a fabricated score, when no API key is configured and there is no cache", async () => {
  const homeDir = await tempHome();
  delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  const result = await readArtificialAnalysisModels({ apiKey: "ignored", homeDir, fetchImpl: async () => { throw new Error("must not fetch without env key"); } });
  assert.equal(result.status, "unknown");
  assert.deepEqual(result.models, []);
  assert.match(result.error, /no API key/);
});

test("a successful live fetch normalizes real entries and persists a cache", async () => {
  const homeDir = await tempHome();
  const payload = {
    data: [
      {
        slug: "gpt-6-astra", name: "GPT-6 Astra (max)",
        model_creator: { slug: "openai" },
        evaluations: { artificial_analysis_intelligence_index: 52.8, artificial_analysis_coding_index: 76.9, artificial_analysis_math_index: null }
      }
    ]
  };
  const result = await readArtificialAnalysisModels({
    apiKey: "aa_test_key", homeDir, fetchImpl: async () => fakeResponse(payload)
  });
  assert.equal(result.status, "live");
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].slug, "gpt-6-astra");
  assert.equal(result.models[0].intelligenceIndex, 52.8);
  assert.equal(result.error, null);

  const onDisk = JSON.parse(await readFile(harnessHomePaths(homeDir).modelIntelligencePath, "utf8"));
  assert.equal(onDisk.models[0].slug, "gpt-6-astra");
});

test("normalizeModel also extracts real per-benchmark scores (gpqa, hle, etc.) that the free API already returns alongside the composite indices", async () => {
  const homeDir = await tempHome();
  const payload = {
    data: [{
      slug: "kimi-k3", name: "Kimi K3",
      model_creator: { slug: "moonshotai" },
      evaluations: {
        artificial_analysis_intelligence_index: 43.8, artificial_analysis_coding_index: 76.2, artificial_analysis_math_index: null,
        gpqa: 0.935, hle: 0.469, scicode: 0.595, mmlu_pro: null, livecodebench: null, ifbench: null,
        terminalbench_hard: null, terminalbench_v2_1: 0.850187265917603, tau2: null, tau_banking: 0.45979381443299
      }
    }]
  };
  const result = await readArtificialAnalysisModels({ apiKey: "aa_test_key", homeDir, fetchImpl: async () => fakeResponse(payload) });
  const model = result.models[0];
  assert.equal(model.gpqa, 0.935);
  assert.equal(model.hle, 0.469);
  assert.equal(model.sciCode, 0.595);
  assert.equal(model.terminalBenchV2, 0.850187265917603);
  assert.equal(model.tauBanking, 0.45979381443299);
  assert.equal(model.mmluPro, null); // never fabricated when AA itself reports null
});

// Changed for R4: a snapshot fetched just now is now reused without a request,
// so the failure fallback is exercised with a snapshot older than the 6 hour window.
test("falls back to a cached snapshot (marked as such, with a real age) when the live fetch fails", async () => {
  const homeDir = await tempHome();
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "claude-opus-5", name: "Claude Opus 5" }] });

  const result = await readArtificialAnalysisModels({
    apiKey: "aa_test_key", homeDir, fetchImpl: async () => { throw new Error("network down"); }
  });
  assert.equal(result.status, "cached");
  assert.equal(result.models[0].slug, "claude-opus-5");
  assert.match(result.error, /network down/);
  assert.ok(result.age);
});

test("fails closed to unknown, never throwing, on a non-2xx response with no cache", async () => {
  const homeDir = await tempHome();
  const result = await readArtificialAnalysisModels({
    apiKey: "bad_key", homeDir, fetchImpl: async () => fakeResponse({ error: "Invalid API key." }, false, 401)
  });
  assert.equal(result.status, "unknown");
  assert.match(result.error, /401/);
});

test("normalizeModel carries Terminal-Bench v4.0 and keeps absent versions null", async () => {
  const homeDir = await tempHome();
  const result = await readArtificialAnalysisModels({
    apiKey: "aa_test_key", homeDir,
    fetchImpl: async () => fakeResponse({ data: [
      { slug: "v4-only", evaluations: { terminalbench_v4_0: 0.6 } },
      { slug: "absent", evaluations: {} }
    ] })
  });
  assert.equal(result.models[0].terminalBenchV4, 0.6);
  assert.equal(result.models[0].terminalBenchV2, null);
  assert.equal(result.models[0].terminalBenchHard, null);
  assert.equal(result.models[1].terminalBenchV4, null);
  const cached = JSON.parse(await readFile(harnessHomePaths(homeDir).modelIntelligencePath, "utf8"));
  assert.equal(cached.models[0].terminalBenchV4, 0.6);
});

// Synthetic fixtures, not a snapshot of AA data.
const variant = (slug, cost) => ({ slug, name: slug, evaluations: { artificial_analysis_agentic_index: 42 }, artificial_analysis_intelligence_index_cost: { cost_per_task: { total_cost: cost } } });
const bySlug = (result, slug) => result.models.find(model => model.slug === slug);
async function documentedResult(rows, options = {}) {
  return readArtificialAnalysisModels({
    homeDir: await tempHome(),
    fetchImpl: async () => fakeResponse({ data: rows }),
    ...options
  });
}

const hoursAgo = hours => new Date(Date.now() - hours * 3_600_000).toISOString();
async function seedCache(homeDir, doc) {
  const path = harnessHomePaths(homeDir).modelIntelligencePath;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(doc));
}
const readCacheFile = async homeDir => JSON.parse(await readFile(harnessHomePaths(homeDir).modelIntelligencePath, "utf8"));

// Changed for R1: the legacy request is gone, so four pages mean four requests and the
// legacy-only benchmark (gpqa) is no longer merged in.
test("S21 pagination reads every documented page exactly once", async () => {
  const calls = [];
  const result = await documentedResult([], { fetchImpl: async (url, init) => {
    calls.push(url);
    assert.equal(init.headers["x-api-key"], process.env.ARTIFICIAL_ANALYSIS_API_KEY);
    const page = Number(new URL(url).searchParams.get("page") ?? 1);
    return fakeResponse({ data: [variant(page === 4 ? "fixture-model-medium" : "other-" + page, page / 10)],
      pagination: { page, total_pages: 4, has_more: page < 4 } });
  } });
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls).size, 4);
  assert.equal(bySlug(result, "fixture-model").costPerTask, .4);
});

// Changed for R1/R2: models come from the documented entries only (no legacy gpqa).
test("S21 normalizes task cost and stores agentic index from the documented entry", async () => {
  const result = await documentedResult([variant("fixture-model-medium", .5)]);
  const model = bySlug(result, "fixture-model");
  assert.equal(model.costPerTask, .5);
  assert.equal(model.agenticIndex, 42);
  assert.equal(model.gpqa, null);
});

// Changed for R1/R2: the list now starts with the raw entries, so the merged model is looked up by slug.
test("S21 effort preference is bare, then medium, then lower median cost with slug ties", async () => {
  const rows = [variant("fixture-model-high", 3), variant("fixture-model-low", 1),
    variant("fixture-model-xhigh", 5), variant("fixture-model-medium", 2), variant("fixture-model", 4)];
  for (const [input, slug, cost] of [[rows, "fixture-model", 4],
    [rows.slice(0, 4), "fixture-model-medium", 2], [rows.slice(0, 3), "fixture-model-high", 3],
    [rows.slice(0, 2), "fixture-model-low", 1]]) {
    for (const order of [input, [...input].reverse()]) {
      const model = bySlug(await documentedResult(order), "fixture-model");
      assert.equal(model.costPerTaskVariant, slug);
      assert.equal(model.costPerTask, cost);
    }
  }
});

// Changed for R4: the seed snapshot must be stale (older than 6 hours) for the second call to request pages.
test("S21 incomplete pagination falls back to cache without persisting partial costs", async () => {
  const homeDir = await tempHome();
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "fixture-model", costPerTask: .5 }] });
  const result = await documentedResult([], { homeDir, fetchImpl: async url => {
    if (url.includes("page=2")) throw new Error("page unavailable");
    return fakeResponse({ data: [variant("fixture-model-medium", 99)], pagination: { page: 1, total_pages: 2, has_more: true } });
  } });
  assert.equal(result.status, "cached");
  assert.equal(result.models[0].costPerTask, .5);
  assert.equal((await readCacheFile(homeDir)).models[0].costPerTask, .5);
});

// Changed for R1: the legacy endpoint no longer exists, so the entry is carried by the documented reply.
test("S24 only env key is used and secrets never reach errors, cache or status", async () => {
  const key = process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  const homeDir = await tempHome();
  const live = await documentedResult([], { homeDir, apiKey: "must-not-be-used",
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers["x-api-key"], key);
      return fakeResponse({ data: [{ ...variant("fixture-model-medium", .5), name: key }] });
    } });
  assert.equal(live.status, "live");
  assert.ok(!JSON.stringify(live).includes(key));
  assert.ok(!(await readFile(harnessHomePaths(homeDir).modelIntelligencePath, "utf8")).includes(key));
  const failHome = await tempHome();
  let result;
  await assert.doesNotReject(async () => { result = await readArtificialAnalysisModels({ homeDir: failHome, fetchImpl: async () => { throw new Error("request " + key); } }); });
  assert.ok(!JSON.stringify(result).includes(key));
  assert.ok(!(await readFile(harnessHomePaths(failHome).modelIntelligencePath, "utf8")).includes(key));
});

test("S30 normalizes median end-to-end response time from the documented endpoint, never inventing it", async () => {
  const timed = seconds => ({ ...variant("fixture-model-medium", .5), performance: { median_end_to_end_response_time_seconds: seconds } });
  assert.equal(bySlug(await documentedResult([timed(12.5)]), "fixture-model").endToEndSeconds, 12.5);
  for (const bad of [undefined, null, -1, "fast", Number.NaN]) {
    assert.equal(bySlug(await documentedResult([timed(bad)]), "fixture-model").endToEndSeconds, null, String(bad));
  }
  assert.equal(bySlug(await documentedResult([variant("fixture-model-medium", .5)]), "fixture-model").endToEndSeconds, null);
});

test("R1 the reader never requests the removed data/llms/models path and reads the documented endpoint", async () => {
  const calls = [];
  await documentedResult([variant("m", 1)], { fetchImpl: async url => { calls.push(url); return fakeResponse({ data: [variant("m", 1)] }); } });
  assert.equal(calls.length, 1);
  assert.ok(calls.every(url => !url.includes("/api/v2/data/llms/models")));
  assert.ok(calls[0].startsWith("https://artificialanalysis.ai/api/v2/language/models/free"));
});

test("R2 one model per documented entry keyed by its raw slug; creator from slug else null; absent fields null", async () => {
  const rows = [
    { slug: "with-slug", name: "A", model_creator: { id: "1", name: "Maker", slug: "maker" } },
    { slug: "no-slug", name: "B", model_creator: { id: "2", name: "Other" } },
    { slug: "bare-low", name: "C" }
  ];
  const result = await documentedResult(rows);
  assert.equal(result.models.filter(model => model.slug === "with-slug").length, 1);
  assert.equal(bySlug(result, "with-slug").creator, "maker");
  assert.equal(bySlug(result, "no-slug").creator, null);
  assert.equal(bySlug(result, "bare-low").creator, null);
  const model = bySlug(result, "with-slug");
  for (const field of ["intelligenceIndex", "codingIndex", "agenticIndex", "gpqa", "hle", "costPerTask", "endToEndSeconds", "outputTokensPerSecond", "priceInputPerMTok"]) {
    assert.equal(model[field], null, field);
  }
});

test("R3 output speed is the median when numeric, else the v3 mean, else null", async () => {
  const rows = [
    { slug: "median", performance: { median_output_tokens_per_second: 80 }, performance_v3: { mean_output_tokens_per_second: 70 } },
    { slug: "v3", performance: { median_output_tokens_per_second: null }, performance_v3: { mean_output_tokens_per_second: 70 } },
    { slug: "v3-only", performance_v3: { mean_output_tokens_per_second: 65 } },
    { slug: "none", performance: { median_output_tokens_per_second: null }, performance_v3: null }
  ];
  const result = await documentedResult(rows);
  assert.equal(bySlug(result, "median").outputTokensPerSecond, 80);
  assert.equal(bySlug(result, "v3").outputTokensPerSecond, 70);
  assert.equal(bySlug(result, "v3-only").outputTokensPerSecond, 65);
  assert.equal(bySlug(result, "none").outputTokensPerSecond, null);
});

test("R4 a snapshot fetched less than 6 hours ago is returned with no request", async () => {
  assert.equal(SNAPSHOT_FRESH_MS, 6 * 3_600_000);
  const homeDir = await tempHome();
  const fetchedAt = hoursAgo(5);
  await seedCache(homeDir, { fetchedAt, models: [{ slug: "kept" }] });
  const result = await readArtificialAnalysisModels({ homeDir, fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(result.status, "cached");
  assert.equal(result.fetchedAt, fetchedAt);
  assert.equal(result.age, "5h");
  assert.equal(result.error, null);
  assert.equal(result.models[0].slug, "kept");
  // A snapshot older than the window is refreshed.
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "kept" }] });
  const refreshed = await readArtificialAnalysisModels({ homeDir, fetchImpl: async () => fakeResponse({ data: [variant("fresh", 1)] }) });
  assert.equal(refreshed.status, "live");
});

test("R5 a failed fetch records the attempt, keeps the snapshot and pauses requests for 1 hour", async () => {
  assert.equal(FAILED_ATTEMPT_PAUSE_MS, 3_600_000);
  const key = process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  const homeDir = await tempHome();
  const fetchedAt = hoursAgo(7);
  await seedCache(homeDir, { fetchedAt, models: [{ slug: "kept" }] });
  let calls = 0;
  const failing = status => async () => { calls++; return fakeResponse({ error: key }, false, status); };
  const first = await readArtificialAnalysisModels({ homeDir, fetchImpl: failing(429) });
  assert.equal(first.status, "cached");
  assert.match(first.error, /429/);
  const file = await readCacheFile(homeDir);
  assert.equal(file.fetchedAt, fetchedAt);
  assert.equal(file.models[0].slug, "kept");
  assert.ok(Number.isFinite(Date.parse(file.lastAttemptAt)));
  assert.ok(!JSON.stringify(file).includes(key));
  const second = await readArtificialAnalysisModels({ homeDir, fetchImpl: failing(429) });
  assert.equal(calls, 1);
  assert.equal(second.status, "cached");
  assert.equal(second.error, first.error);
  assert.equal(second.models[0].slug, "kept");
  // After the pause the reader asks again.
  await seedCache(homeDir, { ...file, lastAttemptAt: hoursAgo(1.1) });
  await readArtificialAnalysisModels({ homeDir, fetchImpl: failing(429) });
  assert.equal(calls, 2);
});

test("R5 a failed first fetch with no snapshot writes only the attempt time and pauses with unknown", async () => {
  const homeDir = await tempHome();
  let calls = 0;
  const failing = async () => { calls++; return fakeResponse({}, false, 410); };
  const first = await readArtificialAnalysisModels({ homeDir, fetchImpl: failing });
  assert.equal(first.status, "unknown");
  assert.match(first.error, /410/);
  const file = await readCacheFile(homeDir);
  assert.deepEqual(Object.keys(file).filter(name => name !== "lastError"), ["lastAttemptAt"]);
  const second = await readArtificialAnalysisModels({ homeDir, fetchImpl: failing });
  assert.equal(calls, 1);
  assert.equal(second.status, "unknown");
  assert.equal(second.error, first.error);
});

test("R5 the no-write dependencies still work after a failure", async () => {
  const homeDir = await tempHome();
  const noWrite = { mkdir: async () => {}, writeAtomicJson: async () => {} };
  const result = await readArtificialAnalysisModels({ homeDir, ...noWrite, fetchImpl: async () => fakeResponse({}, false, 403) });
  assert.equal(result.status, "unknown");
  assert.match(result.error, /403/);
});

test("R7 a live fetch names the documented endpoint as its source", async () => {
  const result = await documentedResult([variant("m", 1)]);
  assert.equal(result.status, "live");
  assert.match(result.source, /language\/models\/free/);
  assert.ok(!/data\/llms/.test(result.source));
});

test("regression: with no key nothing is requested and a stale snapshot is still returned as cached", async () => {
  const homeDir = await tempHome();
  delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  await seedCache(homeDir, { fetchedAt: hoursAgo(30), models: [{ slug: "kept" }] });
  const result = await readArtificialAnalysisModels({ homeDir, env: {}, fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(result.status, "cached");
  assert.match(result.error, /no API key/);
  assert.equal(result.models[0].slug, "kept");
});

const pages = n => async url => {
  const page = Number(new URL(url).searchParams.get("page") ?? 1);
  return fakeResponse({ data: [variant("m-" + page, page)], pagination: { page, total_pages: n, has_more: page < n } });
};
const lockPath = homeDir => `${harnessHomePaths(homeDir).modelIntelligencePath}.lock`;

test("B2-R5 twelve concurrent callers on an expired cache issue exactly 4 requests and all get a usable answer", async () => {
  const homeDir = await tempHome();
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "old" }] });
  let requests = 0;
  const fetchImpl = async (...args) => { requests++; await new Promise(resolve => setTimeout(resolve, 5)); return pages(4)(...args); };
  const results = await Promise.all(Array.from({ length: 12 }, () => readArtificialAnalysisModels({ homeDir, fetchImpl })));
  assert.equal(requests, 4);
  assert.ok(results.every(result => ["live", "cached"].includes(result.status) && result.models.length > 0));
  assert.equal(results.filter(result => result.status === "live").length, 1);
  await assert.rejects(readFile(lockPath(homeDir)), { code: "ENOENT" });
});

test("B2-R1 a caller that does not get the lock makes no request and says a refresh is in progress", async () => {
  const homeDir = await tempHome();
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "old" }] });
  await writeFile(lockPath(homeDir), JSON.stringify({ token: "other", at: new Date().toISOString() }));
  const result = await readArtificialAnalysisModels({ homeDir, fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(result.status, "cached");
  assert.match(result.error, /already in progress/);
  assert.equal(result.models[0].slug, "old");
  const none = await readArtificialAnalysisModels({ homeDir: await tempHome(), fetchImpl: pages(1) });
  assert.equal(none.status, "live");
});

test("B2-R1 a stale lock is taken over and the lock is released on success, failure and timeout", async () => {
  const homeDir = await tempHome();
  await mkdir(dirname(lockPath(homeDir)), { recursive: true });
  await writeFile(lockPath(homeDir), "{}");
  const old = new Date(Date.now() - 10 * 60_000);
  await utimes(lockPath(homeDir), old, old);
  assert.equal((await readArtificialAnalysisModels({ homeDir, fetchImpl: pages(1) })).status, "live");
  await assert.rejects(readFile(lockPath(homeDir)), { code: "ENOENT" });
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "old" }] });
  await readArtificialAnalysisModels({ homeDir, fetchImpl: async () => fakeResponse({}, false, 500) });
  await assert.rejects(readFile(lockPath(homeDir)), { code: "ENOENT" });
  const slow = await tempHome();
  const timedOut = await readArtificialAnalysisModels({ homeDir: slow, timeoutMs: 20,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  assert.equal(timedOut.status, "unknown");
  await assert.rejects(readFile(lockPath(slow)), { code: "ENOENT" });
});

test("B2-R2 state published while a caller waited is returned without a request", async () => {
  const homeDir = await tempHome();
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "old" }] });
  const fresh = hoursAgo(0.1);
  let requests = 0;
  const result = await readArtificialAnalysisModels({ homeDir, fetchImpl: async () => { requests++; return pages(1)("https://x/"); },
    // Another process publishes between this caller's first read and its lock.
    mkdir: async (...args) => { await mkdir(...args); await seedCache(homeDir, { fetchedAt: fresh, models: [{ slug: "published" }] }); } });
  assert.equal(requests, 0);
  assert.equal(result.status, "cached");
  assert.equal(result.fetchedAt, fresh);
  assert.equal(result.models[0].slug, "published");
});

test("B2-R3 a slow failing caller never overwrites a newer snapshot published by a fast succeeding one", async () => {
  const homeDir = await tempHome();
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "old" }] });
  let failSlow;
  const slowStarted = new Promise(resolve => {
    globalThis.__slowStarted = resolve;
  });
  const slow = readArtificialAnalysisModels({ homeDir, fetchImpl: () => new Promise((_resolve, reject) => { globalThis.__slowStarted(); failSlow = () => reject(new Error("slow failure")); }) });
  await slowStarted;
  // The slow caller's lock ages past the bound; the fast caller takes it over and succeeds.
  const aged = new Date(Date.now() - 10 * 60_000);
  await utimes(lockPath(homeDir), aged, aged);
  const fast = await readArtificialAnalysisModels({ homeDir, fetchImpl: pages(1) });
  assert.equal(fast.status, "live");
  failSlow();
  const slowResult = await slow;
  const file = await readCacheFile(homeDir);
  assert.equal(file.fetchedAt, fast.fetchedAt);
  assert.equal(file.models[0].slug, "m-1");
  assert.match(file.lastError, /slow failure/);
  assert.equal(slowResult.fetchedAt, fast.fetchedAt);
});

test("B3-R4 cacheOnly never requests or writes and reports the cache whatever its age", async () => {
  const homeDir = await tempHome();
  const writes = [];
  const deps = { mkdir: async () => writes.push("mkdir"), writeAtomicJson: async () => writes.push("write"), fetchImpl: async () => { throw new Error("must not fetch"); } };
  const empty = await readArtificialAnalysisModels({ homeDir, cacheOnly: true, ...deps });
  assert.equal(empty.status, "unknown");
  assert.deepEqual(empty.models, []);
  assert.match(empty.error, /no request was made.*cache-only/);
  const fetchedAt = hoursAgo(100);
  await seedCache(homeDir, { fetchedAt, models: [{ slug: "old" }] });
  const old = await readArtificialAnalysisModels({ homeDir, cacheOnly: true, ...deps });
  assert.equal(old.status, "cached");
  assert.equal(old.fetchedAt, fetchedAt);
  assert.equal(old.age, "4d");
  assert.match(old.error, /no request was made/);
  assert.deepEqual(writes, []);
  assert.deepEqual(await readCacheFile(homeDir), { fetchedAt, models: [{ slug: "old" }] });
  await assert.rejects(readFile(lockPath(homeDir)), { code: "ENOENT" });
  // Stubbed writers alone do not switch the mode on: an expired cache is still refreshed.
  let requests = 0;
  const refreshed = await readArtificialAnalysisModels({ homeDir, mkdir: async () => {}, writeAtomicJson: async () => {}, fetchImpl: async (...a) => { requests++; return pages(1)(...a); } });
  assert.equal(requests, 1);
  assert.equal(refreshed.status, "live");
});

test("B2-R6 valid cache, no data, query error, in-progress and cache-only stay distinct", async () => {
  const noKeyHome = await tempHome();
  delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  const noData = await readArtificialAnalysisModels({ homeDir: noKeyHome, env: {} });
  process.env.ARTIFICIAL_ANALYSIS_API_KEY = "aa_fixture_secret";
  const homeDir = await tempHome();
  const queryError = await readArtificialAnalysisModels({ homeDir, fetchImpl: async () => fakeResponse({}, false, 410) });
  assert.equal(queryError.status, "unknown");
  assert.match(queryError.error, /returned 410/);
  assert.doesNotMatch(queryError.error, /rejected|invalid key|401/i);
  const cacheOnly = await readArtificialAnalysisModels({ homeDir, cacheOnly: true });
  await seedCache(homeDir, { fetchedAt: hoursAgo(7), models: [{ slug: "old" }] });
  await writeFile(lockPath(homeDir), JSON.stringify({ token: "other" }));
  const inProgress = await readArtificialAnalysisModels({ homeDir });
  const texts = [noData.error, queryError.error, cacheOnly.error, inProgress.error];
  assert.equal(new Set(texts).size, 4);
  const valid = await readArtificialAnalysisModels({ homeDir: await seedHome(hoursAgo(1)) });
  assert.equal(valid.error, null);
  assert.equal(valid.status, "cached");
  assert.equal(inProgress.status, "cached");
  assert.equal(noData.status, "unknown");
});
async function seedHome(fetchedAt) { const homeDir = await tempHome(); await seedCache(homeDir, { fetchedAt, models: [{ slug: "v" }] }); return homeDir; }

test("B2-R7 corrupt cache, a previous-version cache and future timestamps give a defined result and never block", async () => {
  const corrupt = await tempHome();
  await mkdir(dirname(harnessHomePaths(corrupt).modelIntelligencePath), { recursive: true });
  await writeFile(harnessHomePaths(corrupt).modelIntelligencePath, "{not json");
  assert.equal((await readArtificialAnalysisModels({ homeDir: corrupt, fetchImpl: pages(1) })).status, "live");
  const failing = await tempHome();
  await mkdir(dirname(harnessHomePaths(failing).modelIntelligencePath), { recursive: true });
  await writeFile(harnessHomePaths(failing).modelIntelligencePath, "[1,2");
  const failed = await readArtificialAnalysisModels({ homeDir: failing, fetchImpl: async () => fakeResponse({}, false, 500) });
  assert.equal(failed.status, "unknown");
  assert.ok((await readCacheFile(failing)).lastAttemptAt);
  // Written by the previous version: a stale snapshot with no attempt fields is refreshed.
  const previous = await seedHome(hoursAgo(9));
  assert.equal((await readArtificialAnalysisModels({ homeDir: previous, fetchImpl: pages(1) })).status, "live");
  // Future snapshot: not trusted as fresh, kept as fallback, refreshed. Future attempt: does not pause. Future lock: stale.
  const future = await seedHome(new Date(Date.now() + 5 * 3_600_000).toISOString());
  let requests = 0;
  const fallback = await readArtificialAnalysisModels({ homeDir: future, fetchImpl: async () => { requests++; return fakeResponse({}, false, 503); } });
  assert.equal(requests, 1);
  assert.equal(fallback.status, "cached");
  const futureAttempt = await tempHome();
  await seedCache(futureAttempt, { lastAttemptAt: new Date(Date.now() + 3_600_000).toISOString(), lastError: "old" });
  assert.equal((await readArtificialAnalysisModels({ homeDir: futureAttempt, fetchImpl: pages(1) })).status, "live");
  const futureLock = await tempHome();
  await mkdir(dirname(lockPath(futureLock)), { recursive: true });
  await writeFile(lockPath(futureLock), "{}");
  const ahead = new Date(Date.now() + 3_600_000);
  await utimes(lockPath(futureLock), ahead, ahead);
  assert.equal((await readArtificialAnalysisModels({ homeDir: futureLock, fetchImpl: pages(1) })).status, "live");
});
