// Slice 6 minimum (Official Team Readiness T3): the Artificial Analysis free reader keeps every free field that arrives,
// reports what each field measures, never imputes the coding index the free tier does not provide, and an OpenRouter row
// whose origin is Artificial Analysis counts once. Offline: injected fetch, scratch home, fixture page.
import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArtificialAnalysisModels } from "../src/global/observability/artificial-analysis-models.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import {
  EVIDENCE_SOURCES, ingestArtificialAnalysisEvidence, ingestOpenRouterBenchmarksEvidence
} from "../src/global/intelligence/model-capability-registry-sources.js";
import { classifyRoleEvidence } from "../src/global/team/default-evidence.js";

const originalKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;
beforeEach(() => { process.env.ARTIFICIAL_ANALYSIS_API_KEY = "aa_fixture_secret"; });
after(() => {
  if (originalKey === undefined) delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  else process.env.ARTIFICIAL_ANALYSIS_API_KEY = originalKey;
});

const page = async () => JSON.parse(await readFile(new URL("./fixtures/evidence/aa-free-page.json", import.meta.url), "utf8"));

async function liveRead(t) {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-aa-free-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const body = await page();
  const result = await readArtificialAnalysisModels({ homeDir, fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }) });
  return { homeDir, result };
}

const row = (result, slug) => result.models.find(model => model.slug === slug);

test("T3: the free reader keeps the six domain indices, release date, TTFT, cache prices and the index version", async (t) => {
  const { result } = await liveRead(t);
  assert.equal(result.status, "live");
  const sonnet = row(result, "claude-sonnet-5-5-medium");
  assert.deepEqual(sonnet.domainIndices, {
    financeAndAccounting: 48.1, strategyAndOps: 52.3, legal: 44.7, healthcareAndMedical: 50.9, engineering: 57.4, economics: 46.2
  });
  assert.equal(sonnet.releaseDate, "2026-09-30");
  assert.equal(sonnet.intelligenceIndexVersion, 5);
  assert.equal(sonnet.ttftSeconds, 1.4);
  assert.equal(sonnet.timeToFirstAnswerTokenSeconds, 9.8);
  assert.equal(sonnet.priceCacheHitPerMTok, 0.3);
  assert.equal(sonnet.priceCacheWritePerMTok, 3.75);
  // A field the row does not carry stays null, never a fabricated zero.
  const sol = row(result, "gpt-6-1-sol-xhigh");
  assert.equal(sol.priceCacheHitPerMTok, null);
  assert.equal(sol.timeToFirstAnswerTokenSeconds, null);
});

test("T3: rows keep the raw Artificial Analysis slug (the T7 alias table maps it later); no configuration key is guessed", async (t) => {
  const { result } = await liveRead(t);
  const raw = row(result, "gpt-6-1-sol-xhigh");
  assert.equal(raw.rawSlug, "gpt-6-1-sol-xhigh");
  assert.equal("configurationKey" in raw, false);
  // The synthesized bare row names the raw row it was measured from.
  const bare = row(result, "claude-sonnet-5-5");
  assert.equal(bare.rawSlug, "claude-sonnet-5-5-medium");
});

test("T3: the free coding index is reported as not provided, never imputed from another field", async (t) => {
  const { homeDir, result } = await liveRead(t);
  for (const model of result.models) assert.equal(model.codingIndex, null, model.slug);
  assert.ok(result.provenance.notProvided.includes("codingIndex"));
  assert.deepEqual(result.provenance.coverage.codingIndex, { provided: 0, total: result.models.length, status: "not_provided" });
  assert.equal(result.provenance.coverage.intelligenceIndex.status, "provided");
  // The same report holds on a cache-only read of the stored snapshot.
  const cached = await readArtificialAnalysisModels({ homeDir, cacheOnly: true, fetchImpl: async () => { throw new Error("cache-only must not fetch"); } });
  assert.equal(cached.status, "cached");
  assert.ok(cached.provenance.notProvided.includes("codingIndex"));
});

test("T3: each provenance record says what it measures; engineering is a domain index, not coding; prices are information only", async (t) => {
  const { result } = await liveRead(t);
  const { measures } = result.provenance;
  assert.equal(result.provenance.authority, "external");
  assert.equal(measures.engineering.kind, "domain_index");
  assert.match(measures.engineering.measures, /domain index/i);
  assert.match(measures.engineering.measures, /not a coding measurement/i);
  assert.equal(measures.codingIndex.kind, "capability_index");
  for (const field of ["priceInputPerMTok", "priceOutputPerMTok", "priceCacheHitPerMTok", "priceCacheWritePerMTok"]) {
    assert.equal(measures[field].kind, "api_price", field);
    assert.equal(measures[field].use, "information_only", field);
    assert.match(measures[field].measures, /never .*subscription consumption/i, field);
  }
  const aa = EVIDENCE_SOURCES.find(source => source.id === "artificial-analysis-free");
  assert.equal(aa.measures, measures, "the registry sources declare the same provenance table");
});

test("T3: the registry sources keep every existing source, Terminal-Bench included", () => {
  const ids = EVIDENCE_SOURCES.map(source => source.id);
  for (const id of ["artificial-analysis-free", "openrouter-benchmarks", "huggingface-leaderboard", "tbench-leaderboard", "openai-official", "anthropic-official", "kairo-telemetry"]) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(EVIDENCE_SOURCES.find(source => source.id === "tbench-leaderboard").authority, "independent");
});

const catalogs = [{ adapterId: "codex", models: [{ id: "gpt-6.1-sol" }] }];
const aaRow = { slug: "gpt-6-1-sol", name: "GPT-6.1 Sol", intelligenceIndex: 66.8, codingIndex: 71, agenticIndex: 58 };
const orRow = { source: "artificial-analysis", model_permaslug: "gpt-6.1-sol", coding_index: 71, agentic_index: 58, last_run_timestamp: "2026-11-20T00:00:00Z" };

test("T3 (existing rule, pinned): an OpenRouter row of Artificial Analysis origin stays visible and counts once with the direct value", () => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, catalogs, [aaRow], { fetchedAt: "2026-11-21T00:00:00Z" });
  ingestOpenRouterBenchmarksEvidence(registry, catalogs, [orRow], { fetchedAt: "2026-11-21T00:00:00Z" });
  const rows = registry.getEvidence("codex:gpt-6.1-sol");
  assert.equal(rows.filter(entry => entry.source === "openrouter-benchmarks:artificial-analysis").length, 2, "the relayed copy is never hidden");
  for (const [capability, metric] of [["coding", "codingIndex"], ["agenticExecution", "agenticIndex"]]) {
    const verdict = classifyRoleEvidence({ capabilities: { required: [capability], optional: [] }, rows });
    assert.equal(verdict.independentGroups, 1, `${metric}: the direct value and its OpenRouter relay are one measurement`);
  }
});
