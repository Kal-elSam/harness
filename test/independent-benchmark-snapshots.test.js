import test from "node:test";
import assert from "node:assert/strict";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { OFFICIAL_BENCHMARK_SNAPSHOTS, ingestOfficialSnapshotEvidence } from "../src/global/intelligence/official-benchmark-snapshots.js";
import { INDEPENDENT_BENCHMARK_SNAPSHOTS, ingestIndependentBenchmarkEvidence, validateIndependentSnapshots } from "../src/global/intelligence/independent-benchmark-snapshots.js";
import { computeCapabilityGapValue, computeCapabilityPercentile, countModelBenchmarks, hasCapabilityEvidence } from "../src/global/intelligence/capability-scoring.js";

const EIGHT = [
  ["claude", "claude-opus-5-5", 65.8], ["claude", "claude-sonnet-5-5", 63.9], ["claude", "claude-haiku-5-5", 40.0],
  ["codex", "gpt-6.1-sol", 60.9], ["codex", "gpt-6.1-terra", 53.3], ["codex", "gpt-6-luna", 15.2],
  ["codex", "gpt-6-astra", 60.3], ["claude", "claude-fable-5-1", 57.6]
];

test("each of the eight leaderboard models gets verified terminalExecution evidence from the independent rows", () => {
  const registry = createCapabilityRegistry();
  ingestIndependentBenchmarkEvidence(registry);
  for (const [adapterId, modelId, value] of EIGHT) {
    assert.equal(hasCapabilityEvidence(registry, { adapterId, modelId }, "terminalExecution"), true, modelId);
    const entry = registry.getEvidence(`${adapterId}:${modelId}`, "terminal-bench")[0];
    assert.equal(entry.value, value);
    assert.equal(entry.verified, true);
    assert.equal(entry.vendorReported, false);
    assert.equal(entry.benchmarkVersion, "4.1");
    assert.equal(entry.scale, "hundred");
    assert.match(entry.modelConfig, /Claude Code|Codex/);
  }
});

test("independent rows are verified while vendor rows stay unverified, even for the same model", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  ingestIndependentBenchmarkEvidence(registry);
  const entries = registry.getEvidence("claude:claude-haiku-5-5", "terminal-bench");
  assert.deepEqual(entries.map((e) => [e.benchmarkVersion, e.verified]).sort(), [["4.0", false], ["4.1", true]]);
});

test("Haiku 4.5 holds low vendor terminalExecution evidence under both registry ids", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  for (const modelId of ["claude-haiku-4-5-20251001", "claude-haiku-4-5"]) {
    const entry = registry.getEvidence(`claude:${modelId}`, "terminal-bench")[0];
    assert.equal(entry.value, 0.0);
    assert.equal(entry.verified, false);
    assert.equal(entry.source, "anthropic-official");
    assert.equal(hasCapabilityEvidence(registry, { adapterId: "claude", modelId }, "terminalExecution"), true);
  }
});

test("the vendor-only rule holds: no independent row lives in the official snapshots", () => {
  for (const snapshot of OFFICIAL_BENCHMARK_SNAPSHOTS) assert.doesNotMatch(snapshot.url, /tbench\.ai/);
});

test("validateIndependentSnapshots rejects missing url, retrieved date, version, agent or effort", () => {
  const row = INDEPENDENT_BENCHMARK_SNAPSHOTS[0];
  assert.doesNotThrow(() => validateIndependentSnapshots(INDEPENDENT_BENCHMARK_SNAPSHOTS));
  for (const [field, value] of [["url", "tbench.ai"], ["retrieved", "Nov 2026"], ["benchmarkVersion", undefined]]) {
    assert.throws(() => validateIndependentSnapshots([{ ...row, [field]: value }]));
  }
  for (const field of ["agent", "effort"]) {
    assert.throws(() => validateIndependentSnapshots([{ ...row, scores: row.scores.map((s) => ({ ...s, [field]: undefined })) }]), new RegExp(field));
  }
});

test("validateIndependentSnapshots rejects a duplicate model row", () => {
  const row = INDEPENDENT_BENCHMARK_SNAPSHOTS[0];
  assert.throws(() => validateIndependentSnapshots([{ ...row, scores: [row.scores[0], row.scores[0]] }]), /duplicate/);
});

const terminalModels = [...EIGHT.map(([adapterId, modelId]) => ({ adapterId, modelId })), { adapterId: "claude", modelId: "claude-haiku-4-5" }];
const terminalKey = model => `${model.adapterId}::${model.modelId}`;

test("overlapping shipped sources use independent family evidence without blending vendor versions", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  ingestIndependentBenchmarkEvidence(registry);
  const magnitudes = computeCapabilityGapValue(registry, terminalModels, "terminalExecution");
  assert.ok(magnitudes.get("claude::claude-opus-5-5") > magnitudes.get("claude::claude-sonnet-5-5"));
  for (const [adapterId, modelId, value] of EIGHT) {
    assert.equal(magnitudes.get(`${adapterId}::${modelId}`), value / 100, modelId);
  }
});

test("shipped vendor and independent ingestion order leaves magnitudes and percentiles identical", () => {
  const results = [];
  for (const ingest of [[ingestOfficialSnapshotEvidence, ingestIndependentBenchmarkEvidence], [ingestIndependentBenchmarkEvidence, ingestOfficialSnapshotEvidence]]) {
    const registry = createCapabilityRegistry();
    for (const source of ingest) source(registry);
    results.push({ magnitudes: computeCapabilityGapValue(registry, terminalModels, "terminalExecution"), percentiles: computeCapabilityPercentile(registry, terminalModels, "terminalExecution") });
  }
  assert.deepEqual(results[0], results[1]);
  for (const score of results[0].percentiles.values()) assert.equal(score.benchmarkCount, 1);
  assert.deepEqual(results[0].percentiles.get("claude::claude-sonnet-5-5"), { percentile: 6 / 7, benchmarkCount: 1, verifiedCount: 1 });
});

test("vendor-only zero remains present with one family and no verified count", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  const model = terminalModels.at(-1);
  assert.equal(hasCapabilityEvidence(registry, model, "terminalExecution"), true);
  assert.equal(countModelBenchmarks(registry, model, "terminalExecution"), 1);
  assert.equal(computeCapabilityGapValue(registry, terminalModels, "terminalExecution").get(terminalKey(model)), 0);
  assert.deepEqual(computeCapabilityPercentile(registry, terminalModels, "terminalExecution").get(terminalKey(model)), { percentile: 0, benchmarkCount: 1, verifiedCount: 0 });
});

test("vendor-only family retains its previous magnitude", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  const model = { adapterId: "claude", modelId: "claude-sonnet-5-5" };
  assert.equal(computeCapabilityGapValue(registry, [model], "terminalExecution").get(terminalKey(model)), 70.6 / 100);
});
