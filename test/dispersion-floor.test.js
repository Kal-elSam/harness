import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { computeCapabilityGapValue, weightedAverage } from "../src/global/intelligence/capability-scoring.js";
import { ensureRegistry } from "../src/global/intelligence/model-intelligence.js";
import { currentRegistry } from "../src/global/intelligence/role-registry.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import {
  DISPERSION_FLOOR, DISPERSION_FLOOR_MIN_OBSERVATIONS, IMPUTATION_SPREAD_WEIGHT, INCOMPLETE_EVIDENCE_PENALTY, estimateMissingSignal, medianOf
} from "../src/global/intelligence/role-demand.js";

// Owner decision: with fewer than three observations of a signal in the pool the MAD-based spread is 0 or noise, so an
// imputed missing signal used to equal the pool median with no penalty. A conservative minimum dispersion of 0.10 now
// applies ONLY below three observations; with three or more the legacy MAD arithmetic is unchanged.
const round = value => Math.round(value * 1e6) / 1e6;
// Reference oracle: the pre-floor arithmetic (median minus one MAD, floored at 0).
const legacy = observed => {
  const values = observed.filter(Number.isFinite);
  if (!values.length) return null;
  const poolMedian = medianOf(values);
  const spread = medianOf(values.map(value => Math.abs(value - poolMedian)));
  return { value: round(Math.max(0, poolMedian - IMPUTATION_SPREAD_WEIGHT * spread)), poolMedian: round(poolMedian), spread: round(spread), observations: values.length };
};

test("the floor is a named 0.10 constant that applies below three observations", () => {
  assert.equal(DISPERSION_FLOOR, 0.10);
  assert.equal(DISPERSION_FLOOR_MIN_OBSERVATIONS, 3);
});

test("0 observations: no estimate (unchanged)", () => {
  assert.equal(estimateMissingSignal([]), null);
  assert.equal(estimateMissingSignal(undefined), null);
  assert.equal(estimateMissingSignal([NaN, undefined]), null);
});

test("1 observation: the floor replaces the zero spread (median minus 0.10) and the trace says so", () => {
  assert.deepEqual(estimateMissingSignal([0.8]), { value: 0.7, poolMedian: 0.8, spread: 0.1, observations: 1, floorApplied: true, measuredSpread: 0 });
  assert.equal(estimateMissingSignal([0.05]).value, 0, "floored at zero as before");
});

test("2 observations: spread is the larger of the half range and the floor", () => {
  // Identical values: the MAD is 0, so the floor binds.
  assert.deepEqual(estimateMissingSignal([0.6, 0.6]), { value: 0.5, poolMedian: 0.6, spread: 0.1, observations: 2, floorApplied: true, measuredSpread: 0 });
  // Close values: half range 0.02 < floor.
  assert.deepEqual(estimateMissingSignal([0.58, 0.62]), { value: 0.5, poolMedian: 0.6, spread: 0.1, observations: 2, floorApplied: true, measuredSpread: 0.02 });
  // Half range exactly the floor and far apart values: the measured spread wins (max), never below the old estimate.
  assert.equal(estimateMissingSignal([0.5, 0.7]).value, 0.5);
  assert.equal(estimateMissingSignal([0.9, 0.3]).value, 0.3);
  assert.equal(estimateMissingSignal([0.9, 0.3]).spread, 0.3);
  assert.equal(estimateMissingSignal([0.9, 0.3]).measuredSpread, 0.3);
});

test("with fewer than 3 observations the estimate is never above the legacy one and is strictly below the median", () => {
  for (const observed of [[0.8], [0.3], [0.6, 0.6], [0.58, 0.62], [0.5, 0.7], [0.9, 0.3], [0.2, 0.21]]) {
    const next = estimateMissingSignal(observed);
    assert.ok(next.value <= legacy(observed).value + 1e-12, `[${observed}]`);
    assert.ok(next.value < next.poolMedian || next.poolMedian <= DISPERSION_FLOOR, `[${observed}] strictly below the pool median`);
  }
});

test("exactly 3 observations and more: byte-identical to the legacy arithmetic, no extra field", () => {
  assert.deepEqual(estimateMissingSignal([0.6, 0.6, 0.6]), { value: 0.6, poolMedian: 0.6, spread: 0, observations: 3 });
  assert.deepEqual(estimateMissingSignal([0.7, 0.5, 0.6]), legacy([0.7, 0.5, 0.6]));
  assert.deepEqual(estimateMissingSignal([0.7, 0.5, 0.6, 0.8]), legacy([0.7, 0.5, 0.6, 0.8]));
  let seed = 12345;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 400; i++) {
    const n = 3 + Math.floor(next() * 9);
    const observed = Array.from({ length: n }, () => Math.round(next() * 100) / 100);
    assert.deepEqual(estimateMissingSignal(observed), legacy(observed), `n=${n} [${observed}]`);
    assert.equal("floorApplied" in estimateMissingSignal(observed), false);
  }
});

// ---- end to end through the team builders ----
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, modelId, metrics = {}) => ({ adapterId, modelId, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic", ...metrics });
const evaluated = (entry, modelId) => {
  const found = entry.selection.evaluated.find(candidate => candidate.modelId === modelId);
  return found && { ...found, evidenceCoverage: entry.selection.evidenceCoverage?.[found.candidateKey] };
};
const PROBE = { Architect: { required: ["reasoning", "coding"] } };
const WEIGHTS = currentRegistry().Architect.metricWeights;
const builders = {
  quality: rows => buildAiTeam(rows, eligibility, null, PROBE)[0],
  efficient: rows => buildEfficientTeam(rows, eligibility, null, { roleCapabilities: PROBE })[0]
};

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: a model with a missing signal scores strictly below the same model with the pool-median signal observed (1 and 2 observations)`, () => {
    for (const codingRows of [
      [row("codex", "full-a", { intelligenceIndex: 30, codingIndex: 30 })],
      [row("codex", "full-a", { intelligenceIndex: 30, codingIndex: 30 }), row("codex", "full-b", { intelligenceIndex: 28, codingIndex: 30 })]
    ]) {
      // The partial model is strong on what it has, so the cap on its own score does not bind and the imputation decides.
      const partial = row("claude", "partial", { intelligenceIndex: 100 });
      const entry = build([partial, ...codingRows]);
      const result = evaluated(entry, "partial");
      const coding = result.evidenceCoverage.signals.coding;
      assert.equal(coding.floorApplied, true);
      assert.ok(coding.observations < 3);
      assert.ok(coding.value < coding.poolMedian, "the imputed value sits below the pool median");
      assert.equal(round(coding.poolMedian - coding.value), DISPERSION_FLOOR);
      // Score with the imputation set AT the pool median (the pre-floor behaviour for these pools): strictly higher.
      const registry = ensureRegistry([partial, ...codingRows], createCapabilityRegistry());
      const models = [partial, ...codingRows];
      const reasoningGap = computeCapabilityGapValue(registry, models, "reasoning").get("claude::partial");
      const atMedian = Math.min(reasoningGap, weightedAverage({ reasoning: reasoningGap, coding: coding.poolMedian }, WEIGHTS)) - INCOMPLETE_EVIDENCE_PENALTY / 2;
      const withFloor = Math.min(reasoningGap, weightedAverage({ reasoning: reasoningGap, coding: coding.value }, WEIGHTS)) - INCOMPLETE_EVIDENCE_PENALTY / 2;
      assert.ok(Math.abs(withFloor - result.gapValue) < 1e-6, `gap ${result.gapValue} is the floored completed vector ${withFloor}`);
      assert.ok(result.gapValue < atMedian, `${result.gapValue} < ${atMedian}`);
    }
  });

  test(`${name}: the floor never lifts an imputed candidate above its own present-signal score`, () => {
    // Weak present signal, strong pool: the cap (own score on what it has) binds, the floor cannot raise it.
    const rows = [
      row("claude", "weak-partial", { codingIndex: 52 }),
      row("codex", "full-a", { intelligenceIndex: 88, codingIndex: 60 })
    ];
    const entry = build(rows);
    const weak = evaluated(entry, "weak-partial");
    assert.equal(weak.evidenceCoverage.signals.reasoning.floorApplied, true);
    const registry = ensureRegistry(rows, createCapabilityRegistry());
    const ownGap = computeCapabilityGapValue(registry, rows, "coding").get("claude::weak-partial");
    assert.ok(weak.gapValue <= ownGap - INCOMPLETE_EVIDENCE_PENALTY / 2 + 1e-9, `${weak.gapValue} <= ${ownGap} - penalty`);
  });

  test(`${name}: with at least 3 observations of the missing signal the trace carries no floor marker and the spread is the measured MAD`, () => {
    const rows = [
      row("claude", "partial", { intelligenceIndex: 90 }),
      row("codex", "full-a", { intelligenceIndex: 70, codingIndex: 70 }),
      row("codex", "full-b", { intelligenceIndex: 60, codingIndex: 60 }),
      row("codex", "full-c", { intelligenceIndex: 65, codingIndex: 65 })
    ];
    const coding = evaluated(build(rows), "partial").evidenceCoverage.signals.coding;
    assert.equal(coding.observations, 3);
    assert.equal("floorApplied" in coding, false);
    assert.equal("measuredSpread" in coding, false);
  });
}
