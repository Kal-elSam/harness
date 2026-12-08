// M0: benchmark identity versions in capability scoring.
//   N1: Terminal-Bench Science (0.1) is its own cohort, never pooled with Terminal-Bench 2.0.
//   N2: CursorBench 3.2.0 and 4.0 are separate cohorts.
//   An unknown, null or ambiguous version joins none of these cohorts; the evidence stays in the registry.
import test from "node:test";
import assert from "node:assert/strict";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import {
  activeBenchmarkCountForCapability, computeCapabilityGapValue, computeCapabilityPercentile, countModelBenchmarks, hasCapabilityEvidence
} from "../src/global/intelligence/capability-scoring.js";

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
