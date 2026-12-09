// M0: benchmark identity versions in capability scoring.
//   N1: Terminal-Bench Science (0.1) is its own cohort, never pooled with Terminal-Bench 2.0.
//   N2: CursorBench 3.2.0 and 4.0 are separate cohorts.
//   An unknown, null or ambiguous version joins none of these cohorts; the evidence stays in the registry.
import test from "node:test";
import assert from "node:assert/strict";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import {
  activeBenchmarkCountForCapability, benchmarkMeasurements, computeCapabilityGapValue, computeCapabilityPercentile, computeRoleEvaluations,
  computeRoleGapValue, countModelBenchmarks, hasCapabilityEvidence
} from "../src/global/intelligence/capability-scoring.js";
import * as scoring from "../src/global/intelligence/capability-scoring.js";
import { classifyRoleEvidence, collectRoleEvidence, describeEvidenceRow } from "../src/global/team/default-evidence.js";
import { bestEfficientModelPerRoleGlobal, scoreAvailableModels } from "../src/global/intelligence/model-intelligence.js";

const model = (name) => ({ adapterId: "test", modelId: name });
const keyOf = (m) => `${m.adapterId}::${m.modelId}`;
const [a, b, c, d, e, f] = ["a", "b", "c", "d", "e", "f"].map(model);

function addEvidence(registry, who, metric, value, opts = {}) {
  const id = registry.registerIdentity(who.adapterId, who.modelId, null);
  registry.addEvidence(id, {
    metric, value, source: opts.source ?? "test-source", scale: opts.scale ?? null,
    benchmarkVersion: opts.benchmarkVersion ?? null, date: "2026-01-01", verified: opts.verified ?? false, vendorReported: opts.vendorReported ?? false
  });
}

const percentilesOf = (registry, models, capability) =>
  Object.fromEntries([...computeCapabilityPercentile(registry, models, capability)].map(([key, score]) => [key, score.percentile]));

// ---------------------------------------------------------------- N1: Terminal-Bench Science

test("N1 a terminal-bench-science 0.1 row and a Terminal-Bench 2.0 row rank in different cohorts", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench-science", 60, { benchmarkVersion: "0.1", vendorReported: true });
  addEvidence(registry, b, "terminal-bench-science", 40, { benchmarkVersion: "0.1", vendorReported: true });
  addEvidence(registry, c, "terminalBenchV2", 0.95);
  // a and b rank only against each other; c is alone in the 2.0 cohort, so nothing pools it with the Science rows.
  assert.deepEqual(percentilesOf(registry, [a, b, c], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
});

test("N1 a lone Science row does not rank against a lone Terminal-Bench 2.0 row", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench-science", 60, { benchmarkVersion: "0.1", vendorReported: true });
  addEvidence(registry, b, "terminalBenchV2", 0.5);
  assert.deepEqual(percentilesOf(registry, [a, b], "terminalExecution"), {});
});

test("N1 a terminal-bench-science row without the 0.1 version joins no cohort", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench-science", 60);
  addEvidence(registry, b, "terminal-bench-science", 40, { benchmarkVersion: "9.9" });
  addEvidence(registry, c, "terminalBenchV2", 0.9);
  addEvidence(registry, d, "terminalBenchV2", 0.8);
  assert.deepEqual(percentilesOf(registry, [a, b, c, d], "terminalExecution"), { [keyOf(c)]: 1, [keyOf(d)]: 0 });
});

test("N1 a Terminal-Bench 2.0 row keeps ranking with the AA unit metrics only when the version is 2.0", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminalBenchV2", 0.8);
  addEvidence(registry, b, "terminal-bench", 90, { benchmarkVersion: "2.0" });
  addEvidence(registry, c, "terminalBenchHard", 0.1);
  assert.deepEqual(percentilesOf(registry, [a, b, c], "terminalExecution"), { [keyOf(a)]: 0.5, [keyOf(b)]: 1, [keyOf(c)]: 0 });
});

// ---------------------------------------------------------------- unknown or ambiguous terminal-bench versions

test("a terminal-bench row with a null or unknown version is scored in no cohort but stays in the registry", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 99);
  addEvidence(registry, b, "terminal-bench", 98, { benchmarkVersion: "3.0" });
  addEvidence(registry, c, "terminal-bench", 97, { benchmarkVersion: "" });
  addEvidence(registry, d, "terminalBenchV2", 0.9);
  addEvidence(registry, e, "terminalBenchV2", 0.5);
  assert.deepEqual(percentilesOf(registry, [a, b, c, d, e], "terminalExecution"), { [keyOf(d)]: 1, [keyOf(e)]: 0 });
  for (const unscored of [a, b, c]) {
    assert.equal(countModelBenchmarks(registry, unscored, "terminalExecution"), 0, `${unscored.modelId} covers no terminal family`);
    assert.equal(hasCapabilityEvidence(registry, unscored, "terminalExecution"), false);
    assert.equal(computeCapabilityGapValue(registry, [a, b, c, d, e], "terminalExecution").has(keyOf(unscored)), false);
  }
  const stored = registry.getEvidence(registry.registerIdentity("test", "a", null), "terminal-bench");
  assert.equal(stored.length, 1, "the unscored row is not deleted");
  assert.equal(stored[0].value, 99);
});

// ---------------------------------------------------------------- N2: CursorBench versions

test("N2 CursorBench 3.2.0 and 4.0 rows rank in separate cohorts", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "cursorbench", 80, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, b, "cursorbench", 60, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, c, "cursorbench", 90, { benchmarkVersion: "4.0" });
  addEvidence(registry, d, "cursorbench", 50, { benchmarkVersion: "4.0" });
  // Pooled, c would rank 1 and a 2/3; separate cohorts give each pair its own 1 and 0.
  assert.deepEqual(percentilesOf(registry, [a, b, c, d], "softwareExecution"), {
    [keyOf(a)]: 1, [keyOf(b)]: 0, [keyOf(c)]: 1, [keyOf(d)]: 0
  });
});

test("N2 a lone CursorBench 4.0 row does not rank against 3.2.0 rows", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "cursorbench", 80, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, b, "cursorbench", 60, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, c, "cursorbench", 99, { benchmarkVersion: "4.0" });
  assert.deepEqual(percentilesOf(registry, [a, b, c], "softwareExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
});

test("N2 a CursorBench row with a null, empty or unknown version joins no cohort but stays in the registry", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "cursorbench", 80, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, b, "cursorbench", 60, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, c, "cursorbench", 99);
  addEvidence(registry, d, "cursorbench", 98, { benchmarkVersion: "" });
  addEvidence(registry, e, "cursorbench", 97, { benchmarkVersion: "5.0" });
  addEvidence(registry, f, "cursorbench", 96, { benchmarkVersion: "4.0" });
  const models = [a, b, c, d, e, f];
  assert.deepEqual(percentilesOf(registry, models, "softwareExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  for (const unscored of [c, d, e]) {
    assert.equal(countModelBenchmarks(registry, unscored, "softwareExecution"), 0, `${unscored.modelId} covers no software family`);
    assert.equal(hasCapabilityEvidence(registry, unscored, "softwareExecution"), false);
  }
  assert.equal(registry.getEvidence(registry.registerIdentity("test", "c", null), "cursorbench").length, 1, "the unscored row is not deleted");
});

// ---------------------------------------------------------------- regression: unaffected identities

test("regression: Terminal-Bench 4.0 and 4.1 rows rank exactly as before, each in its own cohort", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 65.8, { benchmarkVersion: "4.1", verified: true });
  addEvidence(registry, b, "terminal-bench", 60.9, { benchmarkVersion: "4.1", verified: true });
  addEvidence(registry, c, "terminal-bench", 70.6, { benchmarkVersion: "4.0", vendorReported: true });
  addEvidence(registry, d, "terminal-bench", 50, { benchmarkVersion: "4.0", vendorReported: true });
  assert.deepEqual(percentilesOf(registry, [a, b, c, d], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0, [keyOf(c)]: 1, [keyOf(d)]: 0 });
  assert.equal(countModelBenchmarks(registry, a, "terminalExecution"), 1);
});

test("regression: terminalBenchV2, terminalBenchHard and terminalBenchV4 still score, each in its own cohort", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminalBenchV2", 0.9);
  addEvidence(registry, b, "terminalBenchHard", 0.4);
  addEvidence(registry, c, "terminalBenchV4", 0.6);
  addEvidence(registry, d, "terminalBenchV4", 0.5);
  assert.deepEqual(percentilesOf(registry, [a, b, c, d], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0, [keyOf(c)]: 1, [keyOf(d)]: 0 });
});

test("regression: CursorBench 3.2.0 rows still score and cover the software family", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "cursorbench", 80, { benchmarkVersion: "3.2.0", vendorReported: true });
  addEvidence(registry, b, "cursorbench", 60, { benchmarkVersion: "3.2.0", vendorReported: true });
  assert.deepEqual(percentilesOf(registry, [a, b], "softwareExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  assert.equal(countModelBenchmarks(registry, a, "softwareExecution"), 1);
  assert.equal(hasCapabilityEvidence(registry, a, "softwareExecution"), true);
  assert.equal(computeCapabilityGapValue(registry, [a, b], "softwareExecution").get(keyOf(a)), 0.8);
});

test("regression: the family counts of every capability are unchanged", () => {
  const expected = {
    reasoning: 3, coding: 2, terminalExecution: 1, softwareExecution: 2, instructionFollowing: 1, agenticExecution: 1, responseTime: 1
  };
  for (const [capability, count] of Object.entries(expected)) {
    assert.equal(activeBenchmarkCountForCapability(capability), count, capability);
  }
});

test("regression: a model with Science 0.1 and Terminal-Bench 4.0 covers one terminal family, counted once", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench-science", 60, { benchmarkVersion: "0.1", vendorReported: true });
  addEvidence(registry, a, "terminal-bench", 50, { benchmarkVersion: "4.0", vendorReported: true });
  assert.equal(countModelBenchmarks(registry, a, "terminalExecution"), 1);
});

// ---------------------------------------------------------------- F1: one shared version matcher

const TERMINAL = { required: ["terminalExecution"], optional: [] };
const SOFTWARE = { required: ["softwareExecution"], optional: [] };
const rowsOf = (registry, who) => registry.getEvidence(registry.registerIdentity(who.adapterId, who.modelId, null));

test("F1 the shared matcher: an explicit versions list rejects null, a name-identified alias accepts null or its own version only", () => {
  assert.equal(typeof scoring.aliasAcceptsVersion, "function", "capability-scoring exports the one version matcher");
  const listed = { metric: "terminal-bench", scale: "hundred", versions: ["2.0"] };
  assert.equal(scoring.aliasAcceptsVersion(listed, "2.0"), true);
  assert.equal(scoring.aliasAcceptsVersion(listed, null), false);
  assert.equal(scoring.aliasAcceptsVersion(listed, undefined), false);
  assert.equal(scoring.aliasAcceptsVersion(listed, "9.9"), false);
  const named = { metric: "terminalBenchV2", scale: "unit", nameVersion: "2.0" };
  assert.equal(scoring.aliasAcceptsVersion(named, null), true);
  assert.equal(scoring.aliasAcceptsVersion(named, "2.0"), true);
  assert.equal(scoring.aliasAcceptsVersion(named, "9.9"), false);
  assert.equal(scoring.aliasAcceptsVersion(named, "4.0"), false);
  assert.equal(scoring.aliasAcceptsVersion({ metric: "gpqa", scale: "unit" }, "anything"), true, "an alias with no version rule accepts every version");
  assert.equal(scoring.aliasAcceptsVersion({ metric: "x", scale: "unit", exceptVersions: ["4.0"] }, "4.0"), false);
  assert.equal(scoring.aliasAcceptsVersion({ metric: "x", scale: "unit", exceptVersions: ["4.0"] }, null), true);
});

test("F1 a terminalBenchV2 or terminalBenchV4 row tagged with another explicit version joins no cohort", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminalBenchV2", 0.99, { benchmarkVersion: "9.9" });
  addEvidence(registry, b, "terminalBenchV2", 0.9);
  addEvidence(registry, c, "terminalBenchV2", 0.5, { benchmarkVersion: "2.0" });
  addEvidence(registry, d, "terminalBenchV4", 0.99, { benchmarkVersion: "2.0" });
  addEvidence(registry, e, "terminalBenchV4", 0.6);
  addEvidence(registry, f, "terminalBenchV4", 0.4, { benchmarkVersion: "4.0" });
  const models = [a, b, c, d, e, f];
  assert.deepEqual(percentilesOf(registry, models, "terminalExecution"), { [keyOf(b)]: 1, [keyOf(c)]: 0, [keyOf(e)]: 1, [keyOf(f)]: 0 });
  const gaps = computeCapabilityGapValue(registry, models, "terminalExecution");
  for (const rejected of [a, d]) {
    assert.equal(countModelBenchmarks(registry, rejected, "terminalExecution"), 0, `${rejected.modelId} counts no family`);
    assert.equal(hasCapabilityEvidence(registry, rejected, "terminalExecution"), false);
    assert.equal(gaps.has(keyOf(rejected)), false);
    assert.equal(benchmarkMeasurements(registry, rejected, "terminalExecution").size, 0);
  }
  for (const accepted of [b, c, e, f]) assert.equal(gaps.has(keyOf(accepted)), true);
});

test("F1 terminalBenchHard keeps its current pooling: no version rule, joins the 2.0 cohort whatever version it carries", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminalBenchHard", 0.9, { benchmarkVersion: "9.9" });
  addEvidence(registry, b, "terminalBenchHard", 0.5);
  assert.deepEqual(percentilesOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
});

test("F1 default-evidence reads the same matcher: a conflicting version describes no evidence row", () => {
  const described = (metric, benchmarkVersion) => describeEvidenceRow({ metric, benchmarkVersion });
  assert.deepEqual(described("terminalBenchV2", null), { capability: "terminalExecution", group: "terminal-bench" });
  assert.deepEqual(described("terminalBenchV2", "2.0"), { capability: "terminalExecution", group: "terminal-bench" });
  assert.equal(described("terminalBenchV2", "9.9"), null);
  assert.equal(described("terminalBenchV4", "2.0"), null);
  assert.equal(described("terminal-bench", null), null);
  assert.equal(described("terminal-bench", "2.0")?.capability, "terminalExecution");
});

// ---------------------------------------------------------------- F2: a lone newer version must not erase an older version's percentile

test("F2 a model whose newer-version row has no cohort keeps its CursorBench 3.2.0 percentile", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "cursorbench", 80, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, b, "cursorbench", 60, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, a, "cursorbench", 95, { benchmarkVersion: "4.0" });
  const scores = computeCapabilityPercentile(registry, [a, b], "softwareExecution");
  assert.deepEqual([...scores].map(([key, score]) => [key, score.percentile, score.benchmarkCount]), [[keyOf(a), 1, 1], [keyOf(b), 0, 1]]);
});

test("F2 the same holds for the terminal-bench family (4.0 cohort kept when a lone 4.1 row has no cohort)", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 60, { benchmarkVersion: "4.0" });
  addEvidence(registry, b, "terminal-bench", 50, { benchmarkVersion: "4.0" });
  addEvidence(registry, a, "terminal-bench", 99, { benchmarkVersion: "4.1" });
  const scores = computeCapabilityPercentile(registry, [a, b], "terminalExecution");
  assert.deepEqual([...scores].map(([key, score]) => [key, score.percentile, score.benchmarkCount]), [[keyOf(a), 1, 1], [keyOf(b), 0, 1]]);
});

test("F2 when both versions form a cohort the newest version still decides (dual-version ranking is pinned)", () => {
  const registry = createCapabilityRegistry();
  // 3.2.0 says a > b; 4.0 says b > a. The newer cohort wins, and each model counts one family.
  addEvidence(registry, a, "cursorbench", 80, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, b, "cursorbench", 60, { benchmarkVersion: "3.2.0" });
  addEvidence(registry, a, "cursorbench", 40, { benchmarkVersion: "4.0" });
  addEvidence(registry, b, "cursorbench", 70, { benchmarkVersion: "4.0" });
  const scores = computeCapabilityPercentile(registry, [a, b], "softwareExecution");
  assert.deepEqual([...scores].map(([key, score]) => [key, score.percentile, score.benchmarkCount]), [[keyOf(a), 0, 1], [keyOf(b), 1, 1]]);
});

// ---------------------------------------------------------------- F4: every public path rejects an unknown version

for (const [metric, capability, required, label] of [
  ["terminal-bench", "terminalExecution", TERMINAL, "terminal-bench"],
  ["terminal-bench-science", "terminalExecution", TERMINAL, "terminal-bench-science"],
  ["cursorbench", "softwareExecution", SOFTWARE, "cursorbench"]
]) {
  test(`F4 an unknown-version ${label} row is absent from gap values, measurements and default-preset role evidence`, () => {
    const supported = { "terminal-bench": "4.1", "terminal-bench-science": "0.1", cursorbench: "3.2.0" }[metric];
    const registry = createCapabilityRegistry();
    addEvidence(registry, a, metric, 90, { benchmarkVersion: "9.9", source: "tbench-leaderboard", verified: true });
    addEvidence(registry, b, metric, 90, { source: "tbench-leaderboard", verified: true });
    addEvidence(registry, c, metric, 70, { benchmarkVersion: supported, source: "tbench-leaderboard", verified: true });
    const models = [a, b, c];
    const gaps = computeCapabilityGapValue(registry, models, capability);
    assert.deepEqual([...gaps.keys()], [keyOf(c)], "only the supported-version row has a gap value");
    for (const unknown of [a, b]) {
      assert.equal(benchmarkMeasurements(registry, unknown, capability).size, 0, `${unknown.modelId} has no generation measurement`);
      const verdict = classifyRoleEvidence({ capabilities: required, rows: rowsOf(registry, unknown) });
      assert.equal(verdict.tier, "provisional");
      assert.deepEqual(verdict.missing, [capability]);
      assert.equal(collectRoleEvidence(rowsOf(registry, unknown), required).coverage.size, 0);
    }
    assert.equal(benchmarkMeasurements(registry, c, capability).size, 1, "the supported row is measured");
    assert.equal(classifyRoleEvidence({ capabilities: required, rows: rowsOf(registry, c) }).tier, "recommended");
  });
}

// ---------------------------------------------------------------- one version choice for rank, gap, coverage and eligibility
// The family version of a model is chosen in ONE place (preferredFamilyBenchmarks). Rank (percentile) and magnitude (gap, which the
// selector's capability floor compares) both read it. Among versions that formed a cohort for the model the existing precedence holds
// (verified first, then newest); a model with no cohort in any version keeps its standalone magnitude.

const ranksOf = (registry, models, capability) =>
  Object.fromEntries([...computeCapabilityPercentile(registry, models, capability)].map(([key, score]) => [key, score.percentile]));
const gapsOf = (registry, models, capability) => Object.fromEntries(computeCapabilityGapValue(registry, models, capability));

// The owner's reproduction: A = 95 and B = 60 on version 4.0, plus one extra row A = 60 on version 4.1.
function loneNewerRow(metric, older, newer) {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, metric, 95, { benchmarkVersion: older, scale: "hundred" });
  addEvidence(registry, b, metric, 60, { benchmarkVersion: older, scale: "hundred" });
  addEvidence(registry, a, metric, 60, { benchmarkVersion: newer, scale: "hundred" });
  return registry;
}

test("coherence: a lone newer Terminal-Bench 4.1 row is not the version of A, which ranks on 4.0: rank, gap, coverage and evidence agree", () => {
  const registry = loneNewerRow("terminal-bench", "4.0", "4.1");
  assert.deepEqual(ranksOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  // At f90290570 this read { a: 0.6, b: 0.6 }: A was ranked first through 4.0 but judged by its 4.1 row.
  assert.deepEqual(gapsOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0.95, [keyOf(b)]: 0.6 });
  assert.equal(countModelBenchmarks(registry, a, "terminalExecution"), 1);
  assert.equal(hasCapabilityEvidence(registry, a, "terminalExecution"), true);
  // benchmarkMeasurements never chooses: each version is reported under its own benchmark id and its consumer (generation competitiveness)
  // compares a benchmark only when both generations list that same id ("a different benchmark is not comparable").
  assert.deepEqual([...benchmarkMeasurements(registry, a, "terminalExecution")].map(([id, byVariant]) => [id, [...byVariant.values()]]),
    [["terminal-bench-v4", [0.95]], ["terminal-bench-v4-1", [0.6]]]);
  assert.deepEqual([...benchmarkMeasurements(registry, b, "terminalExecution")].map(([id]) => id), ["terminal-bench-v4"]);
  const evaluations = computeRoleEvaluations(registry, [a, b], "Test Runner", ["terminalExecution"]);
  assert.equal(evaluations.get(keyOf(a)).capabilityPercentile, 1);
  assert.equal(evaluations.get(keyOf(a)).benchmarkCountsByCapability.terminalExecution, 1);
  assert.deepEqual(Object.fromEntries(computeRoleGapValue(registry, [a, b], ["terminalExecution"])), { [keyOf(a)]: 0.95, [keyOf(b)]: 0.6 });
});

test("coherence: the same lone newer row for CursorBench (3.2.0 cohort, lone 4.0 row)", () => {
  const registry = loneNewerRow("cursorbench", "3.2.0", "4.0");
  assert.deepEqual(ranksOf(registry, [a, b], "softwareExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  assert.deepEqual(gapsOf(registry, [a, b], "softwareExecution"), { [keyOf(a)]: 0.95, [keyOf(b)]: 0.6 });
  assert.equal(countModelBenchmarks(registry, a, "softwareExecution"), 1);
  assert.equal(hasCapabilityEvidence(registry, a, "softwareExecution"), true);
});

test("coherence, reverse singleton: A's verified 4.0 = 10 forms no cohort, so A ranks and is judged on its 4.1 = 95", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 10, { benchmarkVersion: "4.0", scale: "hundred", verified: true });
  addEvidence(registry, a, "terminal-bench", 95, { benchmarkVersion: "4.1", scale: "hundred" });
  addEvidence(registry, b, "terminal-bench", 90, { benchmarkVersion: "4.1", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  // At f90290570 A's gap stayed 0.10 (its verified 4.0 row) while its 4.1 score ranked it above B.
  assert.deepEqual(gapsOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0.95, [keyOf(b)]: 0.9 });
});

test("coherence, reverse singleton for CursorBench (a lone verified 3.2.0 row, a 4.0 cohort)", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "cursorbench", 10, { benchmarkVersion: "3.2.0", scale: "hundred", verified: true });
  addEvidence(registry, a, "cursorbench", 95, { benchmarkVersion: "4.0", scale: "hundred" });
  addEvidence(registry, b, "cursorbench", 90, { benchmarkVersion: "4.0", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b], "softwareExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  assert.deepEqual(gapsOf(registry, [a, b], "softwareExecution"), { [keyOf(a)]: 0.95, [keyOf(b)]: 0.9 });
});

test("selector: the efficient pick at the 80% floor keeps A (gap 0.95) instead of the cheaper B (gap 0.60) once rank and gap agree", () => {
  const aa = [
    { slug: "model-a", name: "Model A", intelligenceIndex: 50, codingIndex: 50, mathIndex: null, priceInputPerMTok: 10, priceOutputPerMTok: 10 },
    { slug: "model-b", name: "Model B", intelligenceIndex: 50, codingIndex: 50, mathIndex: null, priceInputPerMTok: 1, priceOutputPerMTok: 1 }
  ];
  const scored = scoreAvailableModels([{ adapterId: "codex", models: [{ id: "model-a" }] }, { adapterId: "claude", models: [{ id: "model-b" }] }], aa);
  const registry = createCapabilityRegistry();
  const seed = (adapterId, modelId, value, benchmarkVersion) => addEvidence(registry, { adapterId, modelId }, "terminal-bench", value, { benchmarkVersion, scale: "hundred" });
  seed("codex", "model-a", 95, "4.0"); seed("claude", "model-b", 60, "4.0"); seed("codex", "model-a", 60, "4.1");
  const roles = { "Test Runner": { required: ["terminalExecution"], optional: [] } };
  const team = bestEfficientModelPerRoleGlobal(scored, { codex: { ok: true }, claude: { ok: true } }, registry, { capabilityFloor: 0.8, roleCapabilities: roles });
  // fb5c1fb99: claude/model-b (A had no percentile). f90290570: claude/model-b with A as fallback (A ranked first, both gaps 0.60).
  assert.deepEqual(team.map(entry => [entry.role, `${entry.primary.adapterId}/${entry.primary.modelId}`]), [["Test Runner", "codex/model-a"]]);
});

test("insufficient cohorts: a lone row per version gives no percentile, but each model keeps its standalone magnitude", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 80, { benchmarkVersion: "4.0", scale: "hundred" });
  addEvidence(registry, b, "terminal-bench", 70, { benchmarkVersion: "4.1", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b], "terminalExecution"), {});
  assert.deepEqual(gapsOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0.8, [keyOf(b)]: 0.7 });
});

test("insufficient cohorts: a model alone in its pool ranks on the newest of its versions, and its gap reads the same version", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 80, { benchmarkVersion: "4.0", scale: "hundred" });
  addEvidence(registry, a, "terminal-bench", 50, { benchmarkVersion: "4.1", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a], "terminalExecution"), { [keyOf(a)]: 1 });
  assert.deepEqual(gapsOf(registry, [a], "terminalExecution"), { [keyOf(a)]: 0.5 });
});

test("insufficient cohorts: all models tied still form a cohort, and the lone newer row does not change the version", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 60, { benchmarkVersion: "4.0", scale: "hundred" });
  addEvidence(registry, b, "terminal-bench", 60, { benchmarkVersion: "4.0", scale: "hundred" });
  addEvidence(registry, a, "terminal-bench", 99, { benchmarkVersion: "4.1", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0, [keyOf(b)]: 0 });
  assert.deepEqual(gapsOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0.6, [keyOf(b)]: 0.6 });
});

test("conflicting and unknown versions never become the version of a model with a valid cohort", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminalBenchV2", 0.7);
  addEvidence(registry, b, "terminalBenchV2", 0.5);
  addEvidence(registry, a, "terminalBenchV2", 0.99, { benchmarkVersion: "9.9" });
  addEvidence(registry, a, "terminal-bench", 99, { benchmarkVersion: "3.0", scale: "hundred" });
  addEvidence(registry, a, "terminal-bench", 99, { scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  assert.deepEqual(gapsOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0.7, [keyOf(b)]: 0.5 });
});

test("when the newer version also forms a valid cohort, it still decides rank and gap (existing precedence)", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 95, { benchmarkVersion: "4.0", scale: "hundred" });
  addEvidence(registry, b, "terminal-bench", 60, { benchmarkVersion: "4.0", scale: "hundred" });
  addEvidence(registry, a, "terminal-bench", 60, { benchmarkVersion: "4.1", scale: "hundred" });
  addEvidence(registry, b, "terminal-bench", 90, { benchmarkVersion: "4.1", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0, [keyOf(b)]: 1 });
  assert.deepEqual(gapsOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0.6, [keyOf(b)]: 0.9 });
});

test("when both versions form a valid cohort, verified evidence still outranks a newer unverified version", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminal-bench", 95, { benchmarkVersion: "4.0", scale: "hundred", verified: true });
  addEvidence(registry, b, "terminal-bench", 60, { benchmarkVersion: "4.0", scale: "hundred", verified: true });
  addEvidence(registry, a, "terminal-bench", 60, { benchmarkVersion: "4.1", scale: "hundred" });
  addEvidence(registry, b, "terminal-bench", 90, { benchmarkVersion: "4.1", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  assert.deepEqual(gapsOf(registry, [a, b], "terminalExecution"), { [keyOf(a)]: 0.95, [keyOf(b)]: 0.6 });
});

test("regression: involved families keep their results when no model holds two versions (Terminal-Bench 2.0, Science 0.1, CursorBench 3.2.0)", () => {
  const registry = createCapabilityRegistry();
  addEvidence(registry, a, "terminalBenchV2", 0.8);
  addEvidence(registry, b, "terminal-bench", 50, { benchmarkVersion: "2.0", scale: "hundred" });
  addEvidence(registry, c, "terminal-bench-science", 40, { benchmarkVersion: "0.1", scale: "hundred" });
  addEvidence(registry, d, "terminal-bench-science", 30, { benchmarkVersion: "0.1", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b, c, d], "terminalExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0, [keyOf(c)]: 1, [keyOf(d)]: 0 });
  assert.deepEqual(gapsOf(registry, [a, b, c, d], "terminalExecution"), { [keyOf(a)]: 0.8, [keyOf(b)]: 0.5, [keyOf(c)]: 0.4, [keyOf(d)]: 0.3 });
  addEvidence(registry, a, "cursorbench", 80, { benchmarkVersion: "3.2.0", scale: "hundred" });
  addEvidence(registry, b, "cursorbench", 60, { benchmarkVersion: "3.2.0", scale: "hundred" });
  assert.deepEqual(ranksOf(registry, [a, b], "softwareExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  assert.deepEqual(gapsOf(registry, [a, b], "softwareExecution"), { [keyOf(a)]: 0.8, [keyOf(b)]: 0.6 });
});

test("regression: capabilities with no versioned family (reasoning, coding, agentic, instruction following, response time) are unchanged", () => {
  const registry = createCapabilityRegistry();
  const rows = [[a, 0.9, 0.5, 80, 0.7, 5], [b, 0.6, 0.4, 60, 0.5, 20]];
  for (const [who, gpqa, ifbench, agentic, sciCode, seconds] of rows) {
    addEvidence(registry, who, "gpqa", gpqa);
    addEvidence(registry, who, "ifBench", ifbench);
    addEvidence(registry, who, "agenticIndex", agentic, { scale: "hundred" });
    addEvidence(registry, who, "sciCode", sciCode);
    addEvidence(registry, who, "endToEndSeconds", seconds);
  }
  assert.deepEqual(ranksOf(registry, [a, b], "reasoning"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  assert.deepEqual(gapsOf(registry, [a, b], "reasoning"), { [keyOf(a)]: 0.9, [keyOf(b)]: 0.6 });
  assert.deepEqual(gapsOf(registry, [a, b], "coding"), { [keyOf(a)]: 0.7, [keyOf(b)]: 0.5 });
  assert.deepEqual(gapsOf(registry, [a, b], "instructionFollowing"), { [keyOf(a)]: 0.5, [keyOf(b)]: 0.4 });
  assert.deepEqual(ranksOf(registry, [a, b], "agenticExecution"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
  assert.deepEqual(ranksOf(registry, [a, b], "responseTime"), { [keyOf(a)]: 1, [keyOf(b)]: 0 });
});
