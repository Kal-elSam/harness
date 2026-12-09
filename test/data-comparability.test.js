// Data comparability (owner decision, priority 2): signals are compared only across comparable measurements.
//   1. latency (responseTime) only within one effort-variant class;
//   2. a per-task cost only when every compared model has a measured one for the same variant, else list prices;
//   3. a benchmark value without a defined measurement is unknown, never zero.
import test from "node:test";
import assert from "node:assert/strict";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { ingestArtificialAnalysisEvidence } from "../src/global/intelligence/model-capability-registry-sources.js";
import { scoreAvailableModels } from "../src/global/intelligence/model-intelligence.js";
import { computeCapabilityGapValue, computeCapabilityPercentile, computeRoleEvaluations, hasCapabilityEvidence } from "../src/global/intelligence/capability-scoring.js";
import { roleFitByModel } from "../src/global/intelligence/model-intelligence.js";
import { classifyEffortVariant, chooseComparisonVariant, VARIANT_CLASS_ORDER } from "../src/global/intelligence/benchmark-effort-variant.js";
import { snapshotScoreProvenance, evidenceProvenance } from "../src/global/intelligence/benchmark-provenance.js";
import { OFFICIAL_BENCHMARK_SNAPSHOTS, ingestOfficialSnapshotEvidence, validateSnapshotIntegrity } from "../src/global/intelligence/official-benchmark-snapshots.js";
import { withQuotaCosts } from "../src/global/intelligence/model-cost.js";
import { INCOMPLETE_EVIDENCE_PENALTY } from "../src/global/intelligence/role-demand.js";

// ---------------------------------------------------------------- effort-variant classes

test("classifyEffortVariant reads the labels the Artificial Analysis rows really carry", () => {
  const byName = {
    "Claude Opus 5.5 (Max, Default Fallback)": "max", "Claude Opus 5 (Xhigh)": "xhigh", "Claude Haiku 5.5 (High)": "high",
    "Claude Sonnet 5.5 (Medium, Default Fallback)": "medium", "Claude Opus 5 (Low)": "low", "Gemini 3.5 Flash (Minimal)": "minimal",
    "Claude Opus 4.5 (Non-reasoning)": "non-reasoning", "Claude Opus 4.6 (Non-reasoning, High)": "non-reasoning+high",
    "Claude Sonnet 4.6 (Non-reasoning, Low)": "non-reasoning+low", "Claude Opus 4.5 (Reasoning)": "reasoning",
    "GPT-6 Sol Daybreak (Daybreak Blue, max)": "max", "Some Model (Max, Based on GLM-5.2)": "max",
    // no effort information at all: unknown, never a guessed class
    "Mercury 2": null, "GPT-4o (Dec '24)": null, "Model (Based on GLM-4.5-Air)": null, "Model (Preview)": null
  };
  for (const [name, expected] of Object.entries(byName)) assert.equal(classifyEffortVariant({ name }), expected, name);
});

test("classifyEffortVariant reads slug suffixes and plain labels; a bare slug carries no class", () => {
  assert.equal(classifyEffortVariant({ variant: "claude-sonnet-5-5-medium" }), "medium");
  assert.equal(classifyEffortVariant({ variant: "gpt-6-1-terra-non-reasoning" }), "non-reasoning");
  assert.equal(classifyEffortVariant({ variant: "claude-sonnet-4-6-non-reasoning-low-effort" }), "non-reasoning+low");
  assert.equal(classifyEffortVariant({ variant: "claude-3-7-sonnet-thinking" }), "reasoning");
  assert.equal(classifyEffortVariant({ variant: "high" }), "high");
  assert.equal(classifyEffortVariant({ variant: "claude-opus-5-5" }), null);
  assert.equal(classifyEffortVariant({ variant: "gpt-6-luna" }), null);
  assert.equal(classifyEffortVariant({}), null);
});

test("classifyEffortVariant precedence: an explicit variant names the row, a bare one falls back to the row name", () => {
  assert.equal(classifyEffortVariant({ variant: "x-high", name: "X (Max)" }), "high");
  assert.equal(classifyEffortVariant({ variant: "claude-opus-4-6", name: "Claude Opus 4.6 (Non-reasoning, High)" }), "non-reasoning+high");
  assert.equal(classifyEffortVariant({ name: "Claude Opus 5.5 (Max)", slug: "claude-opus-5-5-low" }), "max");
  assert.equal(classifyEffortVariant({ slug: "claude-opus-5-5-low" }), "low");
});

test("chooseComparisonVariant is one deterministic rule for every model: most represented class, then the fixed order", () => {
  assert.equal(chooseComparisonVariant(["max", "max", "non-reasoning"]), "max");
  assert.equal(chooseComparisonVariant(["non-reasoning", "non-reasoning", "max"]), "non-reasoning");
  // ties fall to the fixed class order, never to input order
  assert.equal(chooseComparisonVariant(["non-reasoning", "max"]), "max");
  assert.equal(chooseComparisonVariant(["max", "non-reasoning"]), "max");
  assert.equal(chooseComparisonVariant(["medium", "high"]), VARIANT_CLASS_ORDER.indexOf("high") < VARIANT_CLASS_ORDER.indexOf("medium") ? "high" : "medium");
  // unlabeled rows never win against a labeled class; with no labeled row they share one class
  assert.equal(chooseComparisonVariant([null, null, "low"]), "low");
  assert.equal(chooseComparisonVariant([null, null]), null);
  assert.equal(chooseComparisonVariant([]), null);
});

// ---------------------------------------------------------------- latency comparability

const model = (adapterId, modelId, name = null) => ({ adapterId, modelId, ...(name ? { name } : {}) });
function latencyRegistry(rows) {
  const registry = createCapabilityRegistry();
  for (const [m, seconds, modelConfig] of rows) {
    const id = registry.registerIdentity(m.adapterId, m.modelId, null);
    registry.addEvidence(id, { metric: "endToEndSeconds", value: seconds, source: "artificial-analysis-free", modelConfig: modelConfig ?? null, date: "2026-01-01", verified: false });
  }
  return registry;
}
const key = m => `${m.adapterId}::${m.modelId}`;

const maxA = model("claude", "max-a", "Max A (Max)");
const maxB = model("claude", "max-b", "Max B (Max, Default Fallback)");
const maxC = model("codex", "max-c", "Max C (Max)");
const old = model("claude", "old-fast", "Old Fast (Non-reasoning)");

test("latency: a model measured on another effort variant is unmeasured-for-comparison, not ranked against the pool", () => {
  const pool = [maxA, maxB, maxC, old];
  const registry = latencyRegistry([[maxA, 300], [maxB, 100], [maxC, 50], [old, 6.3]]);
  const percentiles = computeCapabilityPercentile(registry, pool, "responseTime");
  const gaps = computeCapabilityGapValue(registry, pool, "responseTime");
  assert.equal(percentiles.has(key(old)), false, "the non-reasoning row is not compared with the Max rows");
  assert.equal(gaps.has(key(old)), false);
  assert.equal(percentiles.get(key(maxC)).percentile, 1);
  assert.equal(percentiles.get(key(maxB)).percentile, .5);
  assert.equal(percentiles.get(key(maxA)).percentile, 0);
  assert.ok(gaps.has(key(maxA)) && gaps.has(key(maxB)) && gaps.has(key(maxC)));
});

test("latency: the compared class does not depend on candidate order", () => {
  const rows = [[maxA, 300], [maxB, 100], [maxC, 50], [old, 6.3]];
  const forward = computeCapabilityGapValue(latencyRegistry(rows), [maxA, maxB, maxC, old], "responseTime");
  const backward = computeCapabilityGapValue(latencyRegistry(rows.slice().reverse()), [old, maxC, maxB, maxA], "responseTime");
  assert.deepEqual([...forward].sort(), [...backward].sort());
});

test("latency: a tie between classes compares the first class of the fixed order for every model", () => {
  const registry = latencyRegistry([[maxA, 300], [old, 6.3]]);
  const gaps = computeCapabilityGapValue(registry, [maxA, old], "responseTime");
  assert.deepEqual([...gaps.keys()], [key(maxA)]);
});

test("latency: a row with no variant label is unmatched once the pool has a labeled class", () => {
  const unlabeled = model("codex", "plain");
  const registry = latencyRegistry([[maxA, 300], [maxB, 100], [unlabeled, 5]]);
  const gaps = computeCapabilityGapValue(registry, [maxA, maxB, unlabeled], "responseTime");
  assert.equal(gaps.has(key(unlabeled)), false);
  assert.equal(gaps.has(key(maxA)), true);
});

test("latency: an all-same-class pool is byte-identical to a pool whose rows carry no variant information", () => {
  const rows = [["a", 300], ["b", 100], ["c", 50], ["d", 12]];
  const labeled = rows.map(([id]) => model("claude", id, `${id} (Max)`));
  const plain = rows.map(([id]) => model("claude", id));
  const run = (pool) => {
    const registry = latencyRegistry(rows.map(([, seconds], i) => [pool[i], seconds]));
    return JSON.stringify([[...computeCapabilityPercentile(registry, pool, "responseTime")], [...computeCapabilityGapValue(registry, pool, "responseTime")]]);
  };
  assert.equal(run(labeled), run(plain));
  const mixedNonMax = rows.map(([id]) => model("claude", id, `${id} (Non-reasoning, High)`));
  assert.equal(run(mixedNonMax), run(plain));
});

test("latency: a model with several variant rows is compared on the row of the chosen class, the same rule as every model", () => {
  const multi = model("claude", "multi", "Multi (Max)");
  const registry = latencyRegistry([
    [maxA, 300, "max-a-medium"], [maxB, 100, "max-b-medium"],
    [multi, 400, "multi-xhigh"], [multi, 14, "multi-medium"]
  ]);
  // the unlabeled-config rows of maxA/maxB fall back to the model row name: medium is the class with most rows only through modelConfig
  const gaps = computeCapabilityGapValue(registry, [maxA, maxB, multi], "responseTime");
  const secondsOf = gap => 30 * (1 / gap - 1);
  assert.ok(Math.abs(secondsOf(gaps.get(key(multi))) - 14) < 1e-9, "the medium row decides, not the xhigh one");
  assert.ok(Math.abs(secondsOf(gaps.get(key(maxA))) - 300) < 1e-9);
});

test("latency: the evaluation reports variant_unmatched additively, only for the unmatched model", () => {
  const pool = [maxA, maxB, maxC, old];
  const registry = latencyRegistry([[maxA, 300], [maxB, 100], [maxC, 50], [old, 6.3]]);
  for (const m of pool) {
    const id = registry.registerIdentity(m.adapterId, m.modelId, null);
    registry.addEvidence(id, { metric: "codingIndex", value: 60, source: "artificial-analysis-free", scale: "hundred", date: "2026-01-01" });
  }
  const evaluations = computeRoleEvaluations(registry, pool, "Documenter", ["coding", "responseTime"]);
  assert.deepEqual(evaluations.get(key(old)).variantUnmatched, [{ capability: "responseTime", reason: "variant_unmatched", variant: "non-reasoning", comparedVariant: "max" }]);
  assert.equal(Object.hasOwn(evaluations.get(key(maxA)), "variantUnmatched"), false);
  assert.equal(evaluations.get(key(old)).capabilities.responseTime, undefined);
});

test("latency: the unmatched model flows through the F5 imputation and coverage penalty instead of winning on a faster variant", () => {
  const row = (modelId, name, seconds) => ({ adapterId: modelId === "old-fast" ? "codex" : "claude", modelId, name, codingIndex: 60, endToEndSeconds: seconds,
    priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic" });
  const capabilities = ["coding", "responseTime"];
  const pool = [row("max-a", "A (Max)", 300), row("max-b", "B (Max)", 100), row("max-c", "C (Max)", 50), row("old-fast", "Old (Non-reasoning)", 6.3)];
  const fit = roleFitByModel(pool, null, "Documenter", capabilities);
  const same = roleFitByModel(pool.map(entry => ({ ...entry, name: "Same (Max)" })), null, "Documenter", capabilities);
  assert.ok(same.get("codex::old-fast") > fit.get("codex::old-fast") + INCOMPLETE_EVIDENCE_PENALTY / 2 - 1e-9,
    "on its own non-comparable variant it no longer earns the fast-row latency advantage");
  assert.ok(fit.get("codex::old-fast") <= Math.min(fit.get("claude::max-c"), same.get("codex::old-fast")));
});

// ---------------------------------------------------------------- cost comparability

const priced = (extra = {}, price = 10) => ({ model: { adapterId: "claude", priceInputPerMTok: price / 2, priceOutputPerMTok: price / 2, ...extra } });
const weights = rows => withQuotaCosts(rows, null).map(entry => entry.quotaCostWeight);

test("cost: one model without a measured task cost makes the whole comparison use list prices, never a transformed mix", () => {
  const rows = [priced({ costPerTask: 1 }, 10), priced({ costPerTask: 4 }, 20), priced({ costPerTask: 9 }, 30), priced({}, 20)];
  assert.deepEqual(weights(rows), [10, 20, 30, 20]);
  const result = withQuotaCosts(rows, null);
  assert.deepEqual(result.map(entry => entry.costBasis), Array(4).fill("list_price"));
  assert.deepEqual(result.map(entry => entry.taskCost), Array(4).fill("unknown"));
  assert.deepEqual(withQuotaCosts(rows.slice().reverse(), null).map(entry => entry.quotaCostWeight), weights(rows).reverse());
});

test("cost: list-price order is preserved whatever the measured costs of the models that have one", () => {
  for (const sonnet of [.05, .5, 5, 50]) for (const codex of [.02, .5, 5, 50]) {
    const rows = [priced({}, 30), priced({ costPerTask: sonnet, costPerTaskVariant: "high" }, 12), priced({ costPerTask: codex, costPerTaskVariant: "high" }, 10)];
    const [opus, sonnetWeight, codexWeight] = weights(rows);
    assert.ok(opus > sonnetWeight && sonnetWeight > codexWeight, `list order held with ${sonnet}/${codex}`);
  }
});

test("cost: measured task costs of different effort variants are not compared; the same variant is", () => {
  const different = [priced({ costPerTask: 1, costPerTaskVariant: "x-high" }, 10), priced({ costPerTask: 2, costPerTaskVariant: "y-medium" }, 40)];
  assert.deepEqual(weights(different), [10, 40]);
  assert.equal(withQuotaCosts(different, null)[0].costBasis, "list_price");
  const same = [priced({ costPerTask: 1, costPerTaskVariant: "x-high" }, 10), priced({ costPerTask: 2, costPerTaskVariant: "y-high" }, 40)];
  assert.deepEqual(weights(same), [1, 2]);
  const sameResult = withQuotaCosts(same, null);
  assert.deepEqual(sameResult.map(entry => [entry.costBasis, entry.taskCost, entry.costSource, entry.costScale]), Array(2).fill(["measured_task", "measured", "aa-cost-per-task", "task-equivalent"]));
});

test("cost: a variant label on one side only is not comparable with a labeled one; two unlabeled sides are", () => {
  assert.equal(withQuotaCosts([priced({ costPerTask: 1, costPerTaskVariant: "x-high" }), priced({ costPerTask: 2 })], null)[0].costBasis, "list_price");
  assert.equal(withQuotaCosts([priced({ costPerTask: 1 }), priced({ costPerTask: 2 })], null)[0].costBasis, "measured_task");
});

test("cost: the row name supplies the variant when the variant field is bare", () => {
  const rows = [priced({ costPerTask: 1, costPerTaskVariant: "a", name: "A (Max)" }), priced({ costPerTask: 2, costPerTaskVariant: "b", name: "B (Non-reasoning, High)" })];
  assert.equal(withQuotaCosts(rows, null)[0].costBasis, "list_price");
});

test("cost: price-only pools keep their exact weights and are labeled price_only", () => {
  const rows = [priced({}, 10), priced({}, 20)];
  assert.deepEqual(weights(rows), [10, 20]);
  assert.deepEqual(withQuotaCosts(rows, null).map(entry => [entry.costBasis, entry.taskCost]), Array(2).fill(["price_only", "unknown"]));
});

test("cost: the estimated consumption keeps the pool ratio but is labeled estimated_from_list and never ranks", () => {
  const rows = [priced({ costPerTask: 1 }, 10), priced({ costPerTask: 4 }, 20), priced({ costPerTask: 9 }, 30), priced({}, 20)];
  const result = withQuotaCosts(rows, null);
  assert.deepEqual(result.map(entry => entry.consumptionEstimate), [
    { value: 1, source: "measured" }, { value: 4, source: "measured" }, { value: 9, source: "measured" }, { value: 4, source: "estimated_from_list" }]);
  assert.deepEqual(result.map(entry => entry.quotaCostWeight), [10, 20, 30, 20], "the ranking weight is the list price");
});

test("cost: models with no price at all stay unknown and rank last in either basis", () => {
  const result = withQuotaCosts([priced({ costPerTask: 1 }), { model: { adapterId: "claude" } }], null);
  assert.equal(result[1].quotaCostWeight, Infinity);
  assert.equal(result[1].costSource, "unknown");
});

// ---------------------------------------------------------------- provenance: unknown is never zero

const snapshotWith = (scores, overrides = {}) => ({
  source: "anthropic-official", url: "https://example.com/launch", published: "2026-10-07", benchmark: "terminal-bench", benchmarkVersion: "4.0",
  caveat: "vendor table", scores, ...overrides
});
const ingest = snapshot => { const registry = createCapabilityRegistry(); ingestOfficialSnapshotEvidence(registry, [snapshot]); return registry; };
const entriesOf = (registry, modelId) => registry.getEvidence(`claude:${modelId}`, "terminal-bench");

test("provenance: a zero with no attested measurement is unknown, not a measured zero", () => {
  const registry = ingest(snapshotWith([{ adapterId: "claude", modelId: "m-zero", value: 0 }, { adapterId: "claude", modelId: "m-ok", value: 12.5 }]));
  assert.equal(entriesOf(registry, "m-zero").length, 0);
  assert.equal(entriesOf(registry, "m-ok")[0].value, 12.5);
  assert.equal(snapshotScoreProvenance({ value: 0 }), "unknown");
});

test("provenance: a zero the vendor table attests as a numeric measurement stays zero", () => {
  const registry = ingest(snapshotWith([{ adapterId: "claude", modelId: "m-zero", value: 0, measured: true }]));
  const entry = entriesOf(registry, "m-zero")[0];
  assert.equal(entry.value, 0);
  assert.equal(entry.vendorReported, true);
  assert.equal(snapshotScoreProvenance({ value: 0, measured: true }), "vendor_reported");
  assert.equal(evidenceProvenance(entry), "vendor_reported");
});

test("provenance: blank, missing and non-numeric cells are unknown and accepted, never zero or fatal", () => {
  const blanks = [null, undefined, "", "  ", "n/a", "N/A", "-", "—", "unknown"];
  const scores = blanks.map((value, index) => ({ adapterId: "claude", modelId: `m-${index}`, value }));
  assert.doesNotThrow(() => validateSnapshotIntegrity([snapshotWith(scores)]));
  const registry = ingest(snapshotWith(scores));
  for (let index = 0; index < blanks.length; index++) assert.equal(entriesOf(registry, `m-${index}`).length, 0, `blank ${JSON.stringify(blanks[index])}`);
  for (const value of blanks) assert.equal(snapshotScoreProvenance({ value }), "unknown");
  assert.throws(() => validateSnapshotIntegrity([snapshotWith([{ adapterId: "claude", modelId: "m", value: Number.NaN }])]), /finite/);
});

test("provenance: a non-zero vendor value is vendor_reported and keeps its existing record", () => {
  assert.equal(snapshotScoreProvenance({ value: 39.2 }), "vendor_reported");
  const entry = entriesOf(ingest(snapshotWith([{ adapterId: "claude", modelId: "m", value: 39.2 }])), "m")[0];
  assert.deepEqual([entry.value, entry.verified, entry.vendorReported], [39.2, false, true]);
  assert.equal(evidenceProvenance({ verified: true, vendorReported: false }), "measured");
  assert.equal(evidenceProvenance({ verified: false, vendorReported: false }), "measured");
});

test("provenance: the shipped Haiku 4.5 terminal-bench 0.0 cannot be proven genuine, so it is unknown", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  for (const modelId of ["claude-haiku-4-5-20251001", "claude-haiku-4-5"]) {
    assert.equal(entriesOf(registry, modelId).length, 0, modelId);
    assert.equal(hasCapabilityEvidence(registry, { adapterId: "claude", modelId }, "terminalExecution"), false);
  }
  // the other rows of the same launch table are untouched
  assert.equal(entriesOf(registry, "claude-haiku-5-5").some(entry => entry.value === 39.2), true);
  assert.equal(OFFICIAL_BENCHMARK_SNAPSHOTS.some(snapshot => snapshot.scores.some(score => score.modelId.startsWith("claude-haiku-4-5") && score.value === 0)), false);
});

// ---------------------------------------------------------------- multi-variant ingestion through the scorer

const aaRow = (slug, name, endToEndSeconds, extra = {}) => ({ slug, name, endToEndSeconds, intelligenceIndex: 50, codingIndex: 60, priceInputPerMTok: 1, priceOutputPerMTok: 5, ...extra });
const AA_POOL = [
  aaRow("claude-opus-4-6", "Claude Opus 4.6 (Non-reasoning, High)", 14.25),
  aaRow("claude-opus-4-6-adaptive", "Claude Opus 4.6 (Max)", 34.58),
  aaRow("claude-4-5-haiku", "Claude 4.5 Haiku (Non-reasoning)", 6.32),
  aaRow("claude-4-5-haiku-reasoning", "Claude 4.5 Haiku (Reasoning)", 25.93),
  aaRow("claude-opus-5-5", "Claude Opus 5.5 (Max, Default Fallback)", 758.34),
  aaRow("claude-haiku-5-5", "Claude Haiku 5.5 (Max)", 335.84),
  aaRow("claude-sonnet-5-5", "Claude Sonnet 5.5 (Max, Default Fallback)", 487.33),
  aaRow("gpt-6-sol", "GPT-6 Sol (Max)", 77.33)
];
const poolIds = { claude: ["claude-opus-4-6", "claude-haiku-4-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-sonnet-5-5"], codex: ["gpt-6-sol"] };
function realShapedPool() {
  const catalogs = Object.entries(poolIds).map(([adapterId, ids]) => ({ adapterId, models: ids.map(id => ({ id })) }));
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, catalogs, AA_POOL, { fetchedAt: "2026-11-19" });
  return { registry, models: scoreAvailableModels(catalogs, AA_POOL) };
}
const secondsOfGap = gap => 30 * (1 / gap - 1);

test("multi-variant: opus-4-6 compares on its Max row (34.58 s) and no longer drops out of the Max class", () => {
  const { registry, models } = realShapedPool();
  const gaps = computeCapabilityGapValue(registry, models, "responseTime");
  assert.ok(Math.abs(secondsOfGap(gaps.get("claude::claude-opus-4-6")) - 34.58) < 1e-9);
  assert.ok(Math.abs(secondsOfGap(gaps.get("claude::claude-haiku-5-5")) - 335.84) < 1e-9, "single-row consumers keep their default row");
});

test("multi-variant: haiku-4-5 has no Max row, so it is variant_unmatched, never a measured loss", () => {
  const { registry, models } = realShapedPool();
  assert.equal(computeCapabilityGapValue(registry, models, "responseTime").has("claude::claude-haiku-4-5"), false);
  assert.equal(computeCapabilityPercentile(registry, models, "responseTime").has("claude::claude-haiku-4-5"), false);
  for (const m of models) {
    const id = registry.registerIdentity(m.adapterId, m.modelId, null);
    registry.addEvidence(id, { metric: "codingIndex", value: 60, source: "artificial-analysis-free", scale: "hundred", date: "2026-01-01" });
  }
  const trace = computeRoleEvaluations(registry, models, "Documenter", ["coding", "responseTime"]).get("claude::claude-haiku-4-5").variantUnmatched;
  assert.equal(trace.length, 1);
  assert.equal(trace[0].reason, "variant_unmatched");
  assert.equal(trace[0].comparedVariant, "max");
  assert.equal(computeRoleEvaluations(registry, models, "Documenter", ["coding", "responseTime"]).get("claude::claude-opus-4-6").variantUnmatched, undefined);
});

test("provenance unknown: an evidence record declared unknown never contributes a value", () => {
  const registry = createCapabilityRegistry();
  const a = { adapterId: "claude", modelId: "a" };
  const b = { adapterId: "claude", modelId: "b" };
  for (const [m, value, provenance] of [[a, 0.6, "measured"], [b, 0, "unknown"]]) {
    registry.addEvidence(registry.registerIdentity(m.adapterId, m.modelId, null), { metric: "terminalBenchV2", value, source: "s", scale: "unit", provenance });
  }
  assert.equal(computeCapabilityGapValue(registry, [a, b], "terminalExecution").has("claude::b"), false);
  assert.equal(hasCapabilityEvidence(registry, b, "terminalExecution"), false);
  assert.equal(evidenceProvenance({ provenance: "unknown", vendorReported: true }), "unknown");
});

test("provenance: the shipped sources declare it on their records", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  for (const identity of registry.listIdentities()) for (const entry of registry.getEvidence(identity.id)) assert.equal(entry.provenance, "vendor_reported");
});
