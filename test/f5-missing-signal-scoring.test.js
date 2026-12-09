import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam, buildEfficientTeam, roleFitByModel } from "../src/global/intelligence/model-intelligence.js";
import { computeRoleGapValue } from "../src/global/intelligence/capability-scoring.js";
import { INCOMPLETE_EVIDENCE_PENALTY, IMPUTATION_SPREAD_WEIGHT, estimateMissingSignal } from "../src/global/intelligence/role-demand.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { ensureRegistry } from "../src/global/intelligence/model-intelligence.js";
import { currentRegistry } from "../src/global/intelligence/role-registry.js";

// F5 (step 1): a missing required signal is imputed with the pool median of that signal MINUS an explicit
// uncertainty, so partial evidence is never an automatic advantage over complete evidence. The S20 coverage
// penalty stays on top of it. A signal no candidate reports is not imputed (nobody is advantaged).
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, modelId, metrics = {}) => ({ adapterId, modelId, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic", ...metrics });
const evaluated = (entry, modelId) => {
  const row = entry.selection.evaluated.find(candidate => candidate.modelId === modelId);
  if (!row) return row;
  // The coverage lives in selection.evidenceCoverage (by candidateKey) so the shape of every evaluated row stays pinned.
  return { ...row, evidenceCoverage: entry.selection.evidenceCoverage?.[row.candidateKey] };
};
const THREE = { Architect: { required: ["reasoning", "coding", "terminalExecution"] } };
const TWO = { Architect: { required: ["reasoning", "coding"] } };
const builders = {
  quality: (rows, roles) => buildAiTeam(rows, eligibility, null, roles)[0],
  efficient: (rows, roles) => buildEfficientTeam(rows, eligibility, null, { roleCapabilities: roles })[0]
};

test("estimateMissingSignal: pool median minus one robust spread, floored at 0, null without observations", () => {
  assert.equal(IMPUTATION_SPREAD_WEIGHT, 1);
  assert.deepEqual(estimateMissingSignal([]), null);
  // One observation has no spread to measure: since the dispersion-floor owner decision the 0.10 minimum applies below three
  // observations (see test/dispersion-floor.test.js), so the estimate is the pool median minus 0.10, not the median itself.
  assert.deepEqual(estimateMissingSignal([0.8]), { value: 0.7, poolMedian: 0.8, spread: 0.1, observations: 1, floorApplied: true, measuredSpread: 0 });
  // Two observations: the spread is the half range (here equal to the floor), so the estimate is the lower value.
  assert.deepEqual(estimateMissingSignal([0.7, 0.5]), { value: 0.5, poolMedian: 0.6, spread: 0.1, observations: 2, floorApplied: true, measuredSpread: 0.1 });
  assert.equal(estimateMissingSignal([0.9, 0.3]).value, 0.3, "two far apart observations: the lower one");
  const est = estimateMissingSignal([0.7, 0.5, 0.6, 0.8]);
  assert.equal(est.poolMedian, 0.65);
  assert.ok(Math.abs(est.spread - 0.1) < 1e-9);
  assert.ok(Math.abs(est.value - 0.55) < 1e-9);
  assert.equal(estimateMissingSignal([0.1, 0.9, 0.5, 0.0, 1.0]).value >= 0, true);
  assert.equal(estimateMissingSignal([0.0, 0.0, 1.0]).value, 0, "floored at zero");
});

test("estimateMissingSignal is monotone in the amount of data: a smaller pool never yields a more favourable estimate", () => {
  const medianOfValues = values => { const s = [...values].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const samples = [[0.5], [0.7], [0.5, 0.7], [0.2, 0.9], [0.6, 0.6], [0.1, 0.12], [0.4, 0.8], [0.5, 0.6]];
  for (const observed of samples) {
    const withThird = [...observed, medianOfValues(observed)];
    assert.ok(estimateMissingSignal(observed).value <= estimateMissingSignal(withThird).value + 1e-12,
      `[${observed}] -> ${estimateMissingSignal(observed).value} must not exceed [${withThird}] -> ${estimateMissingSignal(withThird).value}`);
  }
  // The discontinuity the verifier found: two observations used to give the median (0.6), three the lower 0.5.
  assert.ok(estimateMissingSignal([0.5, 0.7]).value <= estimateMissingSignal([0.5, 0.6, 0.7]).value);
  // One observation is never above the same observation repeated (no new information, no more favourable estimate).
  assert.ok(estimateMissingSignal([0.6]).value <= estimateMissingSignal([0.6, 0.6, 0.6]).value);
});

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: a partial model with one high signal does not outrank a comparable fully evidenced model`, () => {
    const rows = [
      row("claude", "partial-high", { intelligenceIndex: 89 }),
      row("codex", "full-a", { intelligenceIndex: 70, codingIndex: 70, terminalBenchHard: 0.7 }),
      row("codex", "full-b", { intelligenceIndex: 60, codingIndex: 60, terminalBenchHard: 0.6 }),
      row("codex", "full-c", { intelligenceIndex: 65, codingIndex: 65, terminalBenchHard: 0.65 })
    ];
    const entry = build(rows, THREE);
    assert.notEqual(entry.primary.modelId, "partial-high", "a fully evidenced model wins");
    const partial = evaluated(entry, "partial-high");
    assert.ok(partial, "the partial model still competes");
    assert.ok(partial.gapValue < evaluated(entry, "full-a").gapValue, "imputed + penalised score is below the full rival");
    // Old arithmetic scored it 0.89 - 0.0667 = 0.823; it must be far below that now.
    assert.ok(partial.gapValue < 0.7);
    assert.deepEqual(partial.evidenceCoverage.present, ["reasoning"]);
    assert.deepEqual(partial.evidenceCoverage.missing, ["coding", "terminalExecution"]);
    assert.equal(partial.evidenceCoverage.imputed, true);
    assert.equal(evaluated(entry, "full-a").evidenceCoverage, undefined, "fully evidenced candidates carry no coverage marker");
  });

  test(`${name}: a truly dominant partial model can still win after imputation and the penalty`, () => {
    const rows = [
      row("claude", "dominant", { intelligenceIndex: 100 }),
      row("codex", "full-a", { intelligenceIndex: 60, codingIndex: 60 }),
      row("codex", "full-b", { intelligenceIndex: 50, codingIndex: 50 })
    ];
    const entry = build(rows, TWO);
    assert.equal(entry.primary.modelId, "dominant");
    const dominant = evaluated(entry, "dominant");
    // 1.00 and imputed coding at the lower of the two observed values (median minus the half range), minus the
    // coverage penalty 0.10 * 1/2: still above the best fully evidenced candidate.
    assert.ok(dominant.gapValue < 0.95, "no longer the unpenalised 0.95");
    assert.ok(dominant.gapValue > evaluated(entry, "full-a").gapValue);
  });
}

test("a thin-evidence full model is no longer cut by an unpenalised partial comparable candidate (Opus 4.7 vs Sonnet 5.5 shape)", () => {
  // Opus-like: comparable reasoning evidence (2 of 3 benchmarks) and nothing else. Sonnet-like: every signal but thin
  // reasoning (1 of 3 benchmarks, so provisional). Two lower, fully evidenced fillers let the coding and terminal cohorts form.
  const filler = id => row("codex", id, { gpqa: 0.5, hle: 0.5, mmluPro: 0.5, liveCodeBench: 0.45, sciCode: 0.45, terminalBenchHard: 0.45 });
  const rows = [
    row("claude", "partial-comparable", { gpqa: 0.895, hle: 0.895 }),
    row("claude", "full-thin", { gpqa: 0.928, liveCodeBench: 0.557, terminalBenchHard: 0.639 }),
    filler("filler-1"), filler("filler-2")
  ];
  const roles = { "Test Designer": { required: ["reasoning", "coding", "terminalExecution"] } };
  const entry = buildAiTeam(rows, eligibility, null, roles)[0];
  // preferComparableCandidates keeps a provisional candidate only when its penalised gap beats the best comparable gap by
  // more than |gap| * band (6%). Old: partial .895 - .067 = .828 beat full-thin (.708) so full-thin was cut. New: coding and
  // terminal are imputed at the pool median (.45) so the partial scores about .53, and full-thin clears the margin.
  assert.equal(entry.primary.modelId, "full-thin");
  const partial = evaluated(entry, "partial-comparable");
  assert.ok(partial && partial.gapValue < 0.6, `partial gap ${partial?.gapValue}`);
  assert.ok(evaluated(entry, "full-thin").gapValue > 0.7);
});

test("the S20 coverage penalty stays visible and applied on top of the imputation", () => {
  const rows = [
    row("claude", "partial", { intelligenceIndex: 70 }),
    row("codex", "full", { intelligenceIndex: 70, codingIndex: 70 }),
    row("codex", "full2", { intelligenceIndex: 50, codingIndex: 50 })
  ];
  const entry = buildAiTeam(rows, eligibility, null, TWO)[0];
  const partial = evaluated(entry, "partial");
  assert.equal(partial.evidenceCoverage.penalty, INCOMPLETE_EVIDENCE_PENALTY / 2);
  assert.ok(partial.evidenceCoverage.signals.coding.value < partial.evidenceCoverage.signals.coding.poolMedian + 1e-9);
  assert.equal(partial.evidenceCoverage.signals.coding.observations, 2);
  assert.ok(partial.gapValue < evaluated(entry, "full").gapValue - INCOMPLETE_EVIDENCE_PENALTY / 2 + 1e-9, "strictly more than the legacy penalty alone");
});

test("a required signal no candidate reports is dropped from the requirement (existing rule): no deficit and no imputation", () => {
  const rows = [
    row("claude", "a", { intelligenceIndex: 70, codingIndex: 70 }),
    row("codex", "b", { intelligenceIndex: 60, codingIndex: 60 })
  ];
  const entry = buildAiTeam(rows, eligibility, null, THREE)[0];
  for (const modelId of ["a", "b"]) assert.equal(evaluated(entry, modelId).evidenceCoverage, undefined);
  assert.equal(evaluated(entry, "a").gapValue, 0.7);
});

test("imputation only lowers a partial candidate: a weak present signal is never lifted by the pool median", () => {
  const rows = [
    row("claude", "weak-partial", { codingIndex: 52 }),
    row("codex", "full-a", { intelligenceIndex: 88, codingIndex: 60, terminalBenchHard: 0.6 }),
    row("codex", "full-b", { intelligenceIndex: 90, codingIndex: 62, terminalBenchHard: 0.62 })
  ];
  const entry = buildAiTeam(rows, eligibility, null, THREE)[0];
  const weak = evaluated(entry, "weak-partial");
  // Legacy arithmetic: .52 minus 0.10 * 2/3 (no imputation may raise it toward the pool's .88 reasoning median).
  assert.ok(weak.gapValue <= 0.52 - INCOMPLETE_EVIDENCE_PENALTY * 2 / 3 + 1e-6);
  assert.equal(weak.evidenceCoverage.imputed, true);
});

test("differential: a pool with no missing signal scores exactly as before and is deterministic", () => {
  const rows = [
    row("claude", "a", { intelligenceIndex: 70, codingIndex: 72, terminalBenchHard: 0.68 }),
    row("codex", "b", { intelligenceIndex: 60, codingIndex: 61, terminalBenchHard: 0.6 }),
    row("codex", "c", { intelligenceIndex: 66, codingIndex: 64, terminalBenchHard: 0.7 })
  ];
  const registry = ensureRegistry(rows, createCapabilityRegistry());
  const direct = computeRoleGapValue(registry, rows, THREE.Architect.required, currentRegistry().Architect?.metricWeights ?? null);
  const fit = roleFitByModel(rows, null, "Architect", THREE.Architect);
  for (const candidate of rows) {
    const key = `${candidate.adapterId}::${candidate.modelId}`;
    assert.ok(fit.get(key) != null);
    assert.equal(fit.get(key), direct.get(key), "no missing signal: the legacy score, bit for bit");
  }
  const first = buildAiTeam(rows, eligibility, null, THREE)[0];
  const second = buildAiTeam([...rows].reverse(), eligibility, null, THREE)[0];
  assert.equal(first.primary.modelId, second.primary.modelId);
  assert.deepEqual(first.selection.evaluated.map(c => [c.modelId, c.gapValue]).sort(), second.selection.evaluated.map(c => [c.modelId, c.gapValue]).sort());
  assert.equal(first.selection.evidenceCoverage, undefined, "no candidate is partial: no coverage map at all");
  for (const candidate of first.selection.evaluated) assert.equal("evidenceCoverage" in candidate, false, "evaluated rows keep their shape");
});
