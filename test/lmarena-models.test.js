// Slice 12 minimum (Official Team Readiness T4): the LMArena reader of lmarena-ai/leaderboard-dataset (configs
// agent_capability, webdev and the coding category of text). CC-BY attribution, the same cache and failure pause as
// Artificial Analysis, network only on an explicit refresh, raw names kept, its own signal with no numeric weight (D2).
// Offline: injected fetch serving a fixture, scratch home.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LMARENA_ATTRIBUTION, LMARENA_CONFIGS, LMARENA_SNAPSHOT_FRESH_MS, LMARENA_FAILED_ATTEMPT_PAUSE_MS, lmarenaCachePath, readLmarenaLeaderboard
} from "../src/global/intelligence/lmarena-models.js";
import { FAILED_ATTEMPT_PAUSE_MS, SNAPSHOT_FRESH_MS } from "../src/global/observability/artificial-analysis-models.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { EVIDENCE_SOURCES, ingestLmarenaEvidence, resolveLmarenaRows } from "../src/global/intelligence/model-capability-registry-sources.js";
import { BENCHMARK_IDENTITIES } from "../src/global/intelligence/capability-scoring.js";

const fixture = async () => JSON.parse(await readFile(new URL("./fixtures/evidence/lmarena-datasets-server.json", import.meta.url), "utf8"));

async function scratchHome(t) {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-lmarena-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

/** A datasets-server stand-in: answers /rows and /filter for the fixture configs, page by page, and records every URL. */
async function fakeDatasetsServer({ fail = null } = {}) {
  const data = await fixture();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (fail) return { ok: false, status: fail, json: async () => ({}) };
    const parsed = new URL(url);
    const config = parsed.searchParams.get("config");
    const offset = Number(parsed.searchParams.get("offset"));
    const length = Number(parsed.searchParams.get("length"));
    const doc = data[config];
    if (!doc) return { ok: false, status: 404, json: async () => ({ error: "unknown config" }) };
    return { ok: true, status: 200, json: async () => ({ rows: doc.rows.slice(offset, offset + length), num_rows_total: doc.num_rows_total }) };
  };
  return { calls, fetchImpl };
}

test("T4: a default read never reaches the network: no cache gives unknown, nothing is written", async (t) => {
  const homeDir = await scratchHome(t);
  const result = await readLmarenaLeaderboard({ homeDir, fetchImpl: async () => { throw new Error("a default read must not fetch"); } });
  assert.equal(result.status, "unknown");
  assert.deepEqual(result.rows, []);
  await assert.rejects(stat(lmarenaCachePath(homeDir)));
});

test("T4: a refresh reads agent_capability, webdev and only the coding category of text, keeping raw names and the CC-BY attribution", async (t) => {
  const homeDir = await scratchHome(t);
  const server = await fakeDatasetsServer();
  const result = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: server.fetchImpl, pageLength: 2 });
  assert.equal(result.status, "live", result.error);
  assert.deepEqual(LMARENA_CONFIGS.map(entry => entry.signal), ["agent_capability", "webdev", "text:coding"]);
  const bySignal = signal => result.rows.filter(row => row.signal === signal);
  assert.deepEqual(bySignal("agent_capability").map(row => row.modelName), ["Claude Opus 5.5 (Max)", "GPT-6.1 Sol (Medium)", "open-model-x"]);
  assert.deepEqual(bySignal("webdev").map(row => row.modelName), ["claude-opus-5-5-thinking", "gpt-6.1-sol"]);
  assert.deepEqual(bySignal("text:coding").map(row => [row.modelName, row.category]), [["claude-opus-5-5", "coding"], ["gpt-6.1-sol", "coding"]]);
  const opus = bySignal("agent_capability")[0];
  assert.deepEqual({ rating: opus.rating, ratingLower: opus.ratingLower, ratingUpper: opus.ratingUpper, voteCount: opus.voteCount, rank: opus.rank, publishDate: opus.publishDate },
    { rating: 1412.3, ratingLower: 1401.2, ratingUpper: 1423.9, voteCount: 5321, rank: 1, publishDate: "2026-11-20" });
  assert.equal("configurationKey" in opus, false, "no configuration key is guessed before the T7 alias table");
  assert.equal(result.attribution, LMARENA_ATTRIBUTION);
  assert.equal(LMARENA_ATTRIBUTION.license, "CC-BY-4.0");
  assert.equal(LMARENA_ATTRIBUTION.dataset, "lmarena-ai/leaderboard-dataset");
  // Pagination followed (page length 2, three rows), the text config filtered server-side on the coding category.
  assert.equal(server.calls.filter(url => url.includes("config=agent_capability")).length, 2);
  assert.ok(server.calls.filter(url => url.includes("config=text")).every(url => url.includes("/filter?") && decodeURIComponent(url).includes(`"category"='coding'`)));
  const stored = JSON.parse(await readFile(lmarenaCachePath(homeDir), "utf8"));
  assert.equal(stored.rows.length, result.rows.length);
  assert.equal(stored.attribution.license, "CC-BY-4.0");
});

// Live-data corrections (L11): the live agent_capability config publishes index_score, index_score_lower, index_score_upper and
// session_count instead of rating and vote_count; webdev and text keep rating and vote_count.
test("live shape: agent_capability rows with index_score and session_count are kept, each row naming the measure it uses", async (t) => {
  const homeDir = await scratchHome(t);
  const server = await fakeDatasetsServer();
  const result = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: server.fetchImpl });
  assert.equal(result.status, "live", result.error);
  const agent = result.rows.filter(row => row.signal === "agent_capability");
  assert.equal(agent.length, 3, "no agent_capability row is dropped");
  assert.deepEqual(agent.map(row => [row.modelName, row.rating, row.voteCount, row.scoreField, row.countField]), [
    ["Claude Opus 5.5 (Max)", 1412.3, 5321, "index_score", "session_count"],
    ["GPT-6.1 Sol (Medium)", 1398.7, 4875, "index_score", "session_count"],
    ["open-model-x", 1301.0, 2100, "index_score", "session_count"]
  ]);
  assert.deepEqual([agent[0].ratingLower, agent[0].ratingUpper], [1401.2, 1423.9]);
  for (const row of result.rows.filter(entry => entry.signal !== "agent_capability")) {
    assert.deepEqual([row.scoreField, row.countField], ["rating", "vote_count"], row.modelName);
  }
  // Provenance names the measures per signal, and LMArena keeps no numeric weight (D2).
  assert.deepEqual(result.provenance.coverage.agent_capability, { rows: 3, scoreFields: { index_score: 3 }, countFields: { session_count: 3 } });
  assert.deepEqual(result.provenance.coverage.webdev, { rows: 2, scoreFields: { rating: 2 }, countFields: { vote_count: 2 } });
  assert.match(result.provenance.measures.agent_capability, /index_score/);
  assert.equal(result.provenance.weight, null);
});

test("live shape: a row with rating and vote_count in agent_capability still reads; a row with neither score is dropped", async (t) => {
  const homeDir = await scratchHome(t);
  const rows = [
    { row: { model_name: "old-schema", rating: 1200, vote_count: 10, category: "overall" } },
    { row: { model_name: "no-score", session_count: 10, category: "overall" } },
    { row: { model_name: "score-no-count", index_score: 50, category: "overall" } }
  ];
  const fetchImpl = async (url) => {
    const config = new URL(url).searchParams.get("config");
    const payload = config === "agent_capability" ? { rows, num_rows_total: rows.length } : { rows: [], num_rows_total: 0 };
    return { ok: true, status: 200, json: async () => payload };
  };
  const result = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl });
  assert.deepEqual(result.rows.map(row => [row.modelName, row.rating, row.voteCount, row.scoreField, row.countField]), [
    ["old-schema", 1200, 10, "rating", "vote_count"],
    ["score-no-count", 50, null, "index_score", null]
  ]);
});

test("T4: the same cache freshness and failure pause as Artificial Analysis", async (t) => {
  assert.equal(LMARENA_SNAPSHOT_FRESH_MS, SNAPSHOT_FRESH_MS);
  assert.equal(LMARENA_FAILED_ATTEMPT_PAUSE_MS, FAILED_ATTEMPT_PAUSE_MS);
  const homeDir = await scratchHome(t);
  const server = await fakeDatasetsServer();
  await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: server.fetchImpl });
  const made = server.calls.length;
  const again = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: server.fetchImpl });
  assert.equal(server.calls.length, made, "a fresh snapshot is reused without a request");
  assert.equal(again.status, "cached");
  assert.equal(again.error, null);
});

test("T4: a failed refresh keeps the last good snapshot, records the attempt and makes no request during the pause", async (t) => {
  const homeDir = await scratchHome(t);
  const good = await fakeDatasetsServer();
  await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: good.fetchImpl });
  // Age the snapshot past freshness so the next refresh tries the network.
  const doc = JSON.parse(await readFile(lmarenaCachePath(homeDir), "utf8"));
  await writeFile(lmarenaCachePath(homeDir), JSON.stringify({ ...doc, fetchedAt: new Date(Date.now() - LMARENA_SNAPSHOT_FRESH_MS - 60_000).toISOString() }));
  const failing = await fakeDatasetsServer({ fail: 503 });
  const failed = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: failing.fetchImpl });
  assert.equal(failed.status, "cached");
  assert.match(failed.error, /503/);
  assert.equal(failed.rows.length, doc.rows.length, "the last good rows survive");
  const paused = await fakeDatasetsServer();
  const during = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: paused.fetchImpl });
  assert.equal(paused.calls.length, 0, "no request inside the failure pause");
  assert.match(during.error, /503/);
});

test("T4: provenance says what each signal measures; LMArena is its own signal with no numeric weight", async (t) => {
  const homeDir = await scratchHome(t);
  const server = await fakeDatasetsServer();
  const result = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: server.fetchImpl });
  assert.equal(result.provenance.authority, "external");
  assert.equal(result.provenance.weight, null);
  assert.match(result.provenance.measures.agent_capability, /in-the-wild/i);
  assert.match(result.provenance.measures.agent_capability, /not a fixed-task score/i);
  assert.match(result.provenance.measures["text:coding"], /coding/i);
  const source = EVIDENCE_SOURCES.find(entry => entry.id === "lmarena");
  assert.equal(source.weight, null);
  assert.equal(source.measures, result.provenance.measures);
  const ids = EVIDENCE_SOURCES.map(entry => entry.id);
  assert.ok(ids.includes("tbench-leaderboard"), "Terminal-Bench is kept next to LMArena");
  assert.ok(ids.includes("artificial-analysis-free"));
  for (const identity of BENCHMARK_IDENTITIES) {
    for (const alias of identity.metricAliases) assert.ok(!String(alias.metric).startsWith("lmarena"), `${identity.benchmarkId} scores no LMArena metric`);
  }
});

const catalogs = [{ adapterId: "claude", models: [{ id: "claude-opus-5-5" }] }, { adapterId: "codex", models: [{ id: "gpt-6.1-sol" }] }];

test("T4: before the T7 alias table no LMArena row attaches to a model; each is rejected with a reason and its raw name", async (t) => {
  const homeDir = await scratchHome(t);
  const server = await fakeDatasetsServer();
  const { rows, fetchedAt } = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: server.fetchImpl });
  const { matched, rejected } = resolveLmarenaRows(rows, catalogs);
  assert.deepEqual(matched, []);
  assert.equal(rejected.length, rows.length);
  assert.ok(rejected.every(entry => entry.reason === "alias_table_pending"));
  assert.ok(rejected.some(entry => entry.modelName === "GPT-6.1 Sol (Medium)"));
  const registry = createCapabilityRegistry();
  ingestLmarenaEvidence(registry, catalogs, rows, { fetchedAt });
  assert.deepEqual(registry.listIdentities(), []);
});

test("T4: with an alias resolver (the T7 seam) a matched row becomes LMArena evidence keyed by its raw name; others are rejected", async (t) => {
  const homeDir = await scratchHome(t);
  const server = await fakeDatasetsServer();
  const { rows, fetchedAt } = await readLmarenaLeaderboard({ homeDir, refresh: true, fetchImpl: server.fetchImpl });
  const table = { "GPT-6.1 Sol (Medium)": { modelId: "gpt-6.1-sol", effort: "medium" }, "open-model-x": { modelId: "open-model-x", effort: null } };
  const resolveName = name => table[name] ?? null;
  const { matched, rejected } = resolveLmarenaRows(rows, catalogs, resolveName);
  assert.deepEqual(matched.map(entry => [entry.adapterId, entry.modelId, entry.effort, entry.row.modelName]), [["codex", "gpt-6.1-sol", "medium", "GPT-6.1 Sol (Medium)"]]);
  assert.equal(rejected.find(entry => entry.modelName === "open-model-x").reason, "not_in_catalog");
  assert.equal(rejected.find(entry => entry.modelName === "Claude Opus 5.5 (Max)").reason, "unmatched_name");
  const registry = createCapabilityRegistry();
  ingestLmarenaEvidence(registry, catalogs, rows, { resolveName, fetchedAt });
  const evidence = registry.getEvidence("codex:gpt-6.1-sol");
  assert.deepEqual(evidence.map(entry => [entry.metric, entry.value, entry.source, entry.modelConfig, entry.verified]),
    [["lmarena:agent_capability", 1398.7, "lmarena", "GPT-6.1 Sol (Medium)", false]]);
});
