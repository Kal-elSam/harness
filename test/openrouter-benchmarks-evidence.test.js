import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bestEvidence, createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import * as sources from "../src/global/intelligence/model-capability-registry-sources.js";
import * as scoring from "../src/global/intelligence/capability-scoring.js";

const rows = JSON.parse(readFileSync(new URL("./fixtures/openrouter-benchmarks/sample.json", import.meta.url)));
const sonnet = { adapterId: "claude", modelId: "claude-sonnet-5.5" };
const astra = { adapterId: "codex", modelId: "gpt-6-astra" };
const catalogs = models => models.map(m => ({ adapterId: m.adapterId, models: [{ id: m.modelId }] }));
const key = m => `${m.adapterId}::${m.modelId}`;
const ingest = (r, models, input = rows) => sources.ingestOpenRouterBenchmarksEvidence(r, catalogs(models), input);
const add = (r, m, metric, value, options = {}) => r.addEvidence(r.registerIdentity(m.adapterId, m.modelId), { metric, value, source: "fixture", ...options });
const gap = (r, m, capability) => scoring.computeCapabilityGapValue(r, [m], capability).get(key(m));
const evidence = (r, m) => r.getEvidence(r.registerIdentity(m.adapterId, m.modelId));

test("OpenRouter matches dated, exact-first and reversed names without matching variants or older siblings", () => {
  const r = createCapabilityRegistry();
  const haiku = { adapterId: "claude", modelId: "claude-haiku-4.5" };
  const opus = { adapterId: "claude", modelId: "claude-opus-5-5" };
  const sol = { adapterId: "codex", modelId: "gpt-6.1-sol" };
  ingest(r, [sonnet, astra, haiku, opus, sol], [...rows,
    { ...rows[0], model_permaslug: "anthropic/claude-sonnet-5.5", accuracy: 0.91 },
    { ...rows[0], model_permaslug: "anthropic/claude-opus-5", accuracy: 0.98 }
  ]);
  assert.equal(gap(r, sonnet, "reasoning"), 0.91);
  assert.equal(gap(r, sol, "reasoning"), 0.79);
  assert.equal(gap(r, haiku, "reasoning"), 0.64);
  assert.equal(evidence(r, astra).some(e => e.metric === "gpqa_diamond"), false);
  assert.equal(gap(r, astra, "reasoning"), undefined);
  assert.equal(gap(r, astra, "agenticExecution"), 0.75);
  assert.equal(evidence(r, opus).length, 0);
});

test("Hugging Face matching does not strip trailing dates", () => {
  const entries = [{ modelId: rows[0].model_permaslug }];
  assert.deepEqual(sources.matchHuggingFaceEntries(sonnet.modelId, entries), []);
  assert.deepEqual(sources.matchHuggingFaceEntries("claude-sonnet-5.5-20260928", entries), entries);
});

test("GPQA alias deduplicates with verified, newer and deterministic equal-date precedence", () => {
  for (const [verified, date, expected] of [[true, "2026-09-01", 0.6], [false, "2026-11-01", 0.6], [false, "2026-09-01", 0.82], [false, "2026-10-01T00:00:00Z", 0.6]]) {
    const r = createCapabilityRegistry();
    add(r, sonnet, "gpqa", 0.6, { verified, date });
    ingest(r, [sonnet], [rows[0]]);
    assert.equal(gap(r, sonnet, "reasoning"), expected);
    assert.equal(scoring.countModelBenchmarks(r, sonnet, "reasoning"), 1);
    assert.equal(scoring.computeCapabilityPercentile(r, [sonnet], "reasoning").get(key(sonnet)).benchmarkCount, 1);
    const reversed = createCapabilityRegistry();
    ingest(reversed, [sonnet], [rows[0]]);
    add(reversed, sonnet, "gpqa", 0.6, { verified, date });
    assert.equal(gap(reversed, sonnet, "reasoning"), expected);
  }
});

test("design-arena converts 56.8 to 0.568 exactly once and weighs it 0.5", () => {
  const r = createCapabilityRegistry();
  ingest(r, [sonnet], [rows[5]]);
  assert.equal(gap(r, sonnet, "coding"), 56.8 / 100);
  assert.equal(evidence(r, sonnet)[0].value, 56.8);
  assert.equal(evidence(r, sonnet)[0].scale, "hundred");
  add(r, sonnet, "liveCodeBench", 0.9);
  assert.ok(Math.abs(gap(r, sonnet, "coding") - (0.568 + (0.9 - 0.568) * 2 / 3)) < 1e-12);
});

test("supplementary coding changes scores but not comparable family counts or composite suppression", () => {
  const r = createCapabilityRegistry();
  add(r, astra, "liveCodeBench", 0.9);
  add(r, astra, "codingIndex", 99);
  const before = gap(r, astra, "coding");
  const active = scoring.activeBenchmarkCountForCapability("coding");
  const count = scoring.countModelBenchmarks(r, astra, "coding");
  ingest(r, [astra], [rows[6]]);
  assert.notEqual(gap(r, astra, "coding"), before);
  assert.equal(gap(r, astra, "coding"), 0.79);
  assert.equal(scoring.activeBenchmarkCountForCapability("coding"), active);
  assert.equal(scoring.countModelBenchmarks(r, astra, "coding"), count);
  assert.equal(scoring.isCapabilityComparable("coding", count), true);
  assert.equal(scoring.computeCapabilityPercentile(r, [astra], "coding").get(key(astra)).benchmarkCount, 1);
  const supplementary = createCapabilityRegistry();
  ingest(supplementary, [astra], [rows[6]]);
  assert.equal(gap(supplementary, astra, "coding"), 0.68);
  assert.equal(scoring.countModelBenchmarks(supplementary, astra, "coding"), 0);
  assert.equal(scoring.isCapabilityComparable("coding", 0), false);
});

test("hasCapabilityEvidence recognizes supplementary and canonical evidence but not absent evidence", () => {
  const r = createCapabilityRegistry();
  assert.equal(scoring.hasCapabilityEvidence(r, sonnet, "coding"), false);
  assert.deepEqual(r.listIdentities(), []);
  add(r, sonnet, "unrecognized", 0.9);
  assert.equal(scoring.hasCapabilityEvidence(r, sonnet, "coding"), false);
  ingest(r, [sonnet], [rows[5]]);
  assert.equal(scoring.hasCapabilityEvidence(r, sonnet, "coding"), true);
  add(r, sonnet, "gpqa", 0.7);
  assert.equal(scoring.hasCapabilityEvidence(r, sonnet, "reasoning"), true);
});

test("OpenRouter intelligence_index never replaces direct Artificial Analysis evidence", () => {
  const r = createCapabilityRegistry();
  add(r, astra, "intelligenceIndex", 56.9, { source: "artificial-analysis", date: "2026-11-14T00:00:00Z" });
  const id = r.registerIdentity(astra.adapterId, astra.modelId);
  const direct = bestEvidence(r, id, "intelligenceIndex");
  sources.ingestOpenRouterBenchmarksEvidence(r, catalogs([astra]), [
    { ...rows[6], intelligence_index: 54.8 }
  ], { fetchedAt: "2026-11-14T12:00:00Z" });
  assert.deepEqual(r.getEvidence(id, "intelligenceIndex").filter(e => e.source.startsWith("openrouter-benchmarks:")), []);
  assert.equal(bestEvidence(r, id, "intelligenceIndex"), direct);
  assert.equal(gap(r, astra, "reasoning"), 56.9 / 100);
});

test("supplementary evidence preserves another model's coding composite fallback", () => {
  const r = createCapabilityRegistry();
  const x = { adapterId: "codex", modelId: "x" };
  const y = { adapterId: "codex", modelId: "y" };
  const pool = [x, y];
  add(r, x, "codingIndex", 70);
  add(r, y, "codingIndex", 60);
  const before = scoring.computeCapabilityPercentile(r, pool, "coding").get(key(x));
  sources.ingestOpenRouterBenchmarksEvidence(r, catalogs(pool), [
    { ...rows[5], model_permaslug: "y", win_rate: 55 }
  ]);
  const values = scoring.computeCapabilityGapValue(r, pool, "coding");
  assert.equal(values.get(key(x)), 0.7);
  assert.equal(values.get(key(y)), 0.55);
  const percentiles = scoring.computeCapabilityPercentile(r, pool, "coding");
  assert.deepEqual(percentiles.get(key(x)), before);
  assert.equal(percentiles.has(key(y)), false);
});

test("null or missing values, other categories, other arenas and search benchmarks add nothing", () => {
  const r = createCapabilityRegistry();
  ingest(r, [sonnet], [
    { ...rows[0], accuracy: null }, { ...rows[0], accuracy: undefined },
    { ...rows[5], win_rate: null }, { ...rows[5], category: "other" },
    { ...rows[5], arena: "other" }, { ...rows[0], benchmark_type: "search" },
    { ...rows[6], model_permaslug: rows[0].model_permaslug, intelligence_index: null, coding_index: null, agentic_index: null }
  ]);
  assert.deepEqual(evidence(r, sonnet), []);
});

test("empty ingestion preserves existing fixture scores and counts", () => {
  const r = createCapabilityRegistry();
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/analyst-aa-excerpt.json", import.meta.url)));
  const model = { adapterId: "codex", modelId: fixture.models[0].slug };
  sources.ingestArtificialAnalysisEvidence(r, catalogs([model]), fixture.models, { fetchedAt: fixture.fetchedAt });
  assert.equal(gap(r, model, "reasoning"), (0.941 + 0.495) / 2);
  const snapshot = () => ["reasoning", "coding", "agenticExecution"].map(c => ({
    gap: [...scoring.computeCapabilityGapValue(r, [model], c)],
    percentile: [...scoring.computeCapabilityPercentile(r, [model], c)],
    count: scoring.countModelBenchmarks(r, model, c), active: scoring.activeBenchmarkCountForCapability(c)
  }));
  const before = snapshot();
  ingest(r, [model], []);
  assert.deepEqual(snapshot(), before);
});

test("H1 merges exact and dated measurements with exact, newest and deterministic precedence", () => {
  const base = { model_permaslug: "anthropic/claude-sonnet-5.5-20260928", last_run_timestamp: "2026-10-01" };
  const input = [
    { ...base, source: "design-arena", arena: "models", category: "codecategories", win_rate: 50, model_permaslug: "anthropic/claude-sonnet-5.5" },
    { ...base, source: "openrouter", benchmark_type: "gpqa_diamond", accuracy: 0.8 },
    { ...base, source: "openrouter", benchmark_type: "tau_bench_verified_airline", accuracy: 0.7 },
    { ...base, source: "design-arena", arena: "models", category: "codecategories", win_rate: 90 },
    { ...base, source: "openrouter", benchmark_type: "gpqa_diamond", accuracy: 0.9, last_run_timestamp: "2026-11-01" },
    { ...base, source: "openrouter", benchmark_type: "gpqa_diamond", accuracy: 0.6, last_run_timestamp: "2026-11-01" }
  ];
  const collect = input => { const r = createCapabilityRegistry(); ingest(r, [sonnet], input); return evidence(r, sonnet).slice().sort((a, b) => a.metric.localeCompare(b.metric)); };
  const result = collect(input);
  assert.equal(result.length, 3);
  assert.equal(result.find(e => e.metric === "designArenaCodeWinRate").value, 50);
  assert.equal(result.find(e => e.metric === "gpqa_diamond").date, "2026-11-01");
  assert.deepEqual(collect(input.slice().reverse()), result);
});

test("H2 malformed inputs and rows are ignored without throwing", () => {
  for (const input of [null, {}, "rows", [null, 1, "row", {}, { model_permaslug: 1 }]]) {
    const r = createCapabilityRegistry();
    assert.doesNotThrow(() => ingest(r, [sonnet], input));
    assert.deepEqual(evidence(r, sonnet), []);
  }
});

test("H3 measurements outside each scale are skipped and boundaries accepted", () => {
  for (const [source, field, metric, extra, max] of [
    ["openrouter", "accuracy", "gpqa_diamond", { benchmark_type: "gpqa_diamond" }, 1],
    ["design-arena", "win_rate", "designArenaCodeWinRate", { arena: "models", category: "codecategories" }, 100],
    ["artificial-analysis", "coding_index", "openrouterCodingIndex", {}, 100],
    ["artificial-analysis", "agentic_index", "agenticIndex", {}, 100]
  ]) {
    for (const value of [-1, max + 1, 0, max]) {
      const r = createCapabilityRegistry();
      ingest(r, [sonnet], [{ source, model_permaslug: "anthropic/claude-sonnet-5.5", ...extra, [field]: value }]);
      assert.equal(evidence(r, sonnet).filter(e => e.metric === metric).length, value < 0 || value > max ? 0 : 1);
    }
  }
});
