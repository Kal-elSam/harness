import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { INCOMPLETE_EVIDENCE_PENALTY } from "../src/global/intelligence/role-demand.js";
import { computeRoleGapValue } from "../src/global/intelligence/capability-scoring.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { ensureRegistry } from "../src/global/intelligence/model-intelligence.js";
import { currentRegistry } from "../src/global/intelligence/role-registry.js";

// S20: a model missing a required signal competes on the signals it has, with an explicit penalty.
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, modelId, intelligenceIndex, codingIndex, price = 1) => ({ adapterId, modelId, intelligenceIndex, codingIndex, priceInputPerMTok: price, priceOutputPerMTok: price, accessMode: "automatic" });
const roles = { Architect: { required: ["reasoning", "coding"] } };
const builders = {
  quality: rows => buildAiTeam(rows, eligibility, null, roles),
  efficient: rows => buildEfficientTeam(rows, eligibility, null, { roleCapabilities: roles })
};
const evaluated = (entry, modelId) => entry.selection.evaluated.find(candidate => candidate.modelId === modelId);

test("penalty is a positive documented constant", () => {
  assert.ok(INCOMPLETE_EVIDENCE_PENALTY > 0 && INCOMPLETE_EVIDENCE_PENALTY <= .2);
});

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: a model missing one required signal enters the pool with a lower score than an equal fully-evidenced model`, () => {
    const entry = build([row("claude", "partial", 70, null), row("codex", "full", 70, 70), row("codex", "full2", 50, 50)])[0];
    assert.equal(entry.primary.modelId, "full");
    const partial = evaluated(entry, "partial");
    assert.ok(partial, "partial-evidence model competes");
    const full = evaluated(entry, "full");
    assert.ok(partial.gapValue < full.gapValue);
    // F5: the missing signal is imputed (pool median, explicit uncertainty) AND penalised, so the gap is more than the
    // old arithmetic (unmeasured signal ignored, then penalty / 2 = 0.05).
    assert.ok(full.gapValue - partial.gapValue > INCOMPLETE_EVIDENCE_PENALTY / 2 + 1e-9, "old penalty-only arithmetic is no longer used");
    // Expected value from the real scoring functions: the completed vector (coding imputed at .50: the pool median .60 of the
    // two observed values 70 and 50 minus the half range .10 of the two observations) scored like a fully evidenced
    // model, minus the coverage penalty (1 of 2 missing).
    const coverage = entry.selection.evidenceCoverage["claude::partial"];
    assert.equal(coverage.imputed, true);
    assert.ok(Math.abs(coverage.signals.coding.value - 0.5) < 1e-9);
    assert.ok(Math.abs(coverage.signals.coding.poolMedian - 0.6) < 1e-9);
    const completed = [row("claude", "partial", 70, coverage.signals.coding.value * 100), row("codex", "full", 70, 70), row("codex", "full2", 50, 50)];
    const registry = ensureRegistry(completed, createCapabilityRegistry());
    const imputedScore = computeRoleGapValue(registry, completed, roles.Architect.required, currentRegistry().Architect?.metricWeights ?? null).get("claude::partial");
    assert.ok(Math.abs(partial.gapValue - (imputedScore - coverage.penalty)) < 1e-6, "score = imputed completed-vector score minus coverage penalty");
    assert.ok(Math.abs(coverage.penalty - INCOMPLETE_EVIDENCE_PENALTY / 2) < 1e-9);
  });
  test(`${name}: a model with none of the required signals stays excluded`, () => {
    const entry = build([row("claude", "none", null, null), row("codex", "full", 70, 70), row("codex", "full2", 50, 50)])[0];
    assert.equal(evaluated(entry, "none"), undefined);
    assert.equal(entry.primary.modelId, "full");
  });
  test(`${name}: the penalized score is what the floor judges`, () => {
    // 64 reasoning only: .64 - .05 = .59 < .60 floor, so the full-evidence .61 wins.
    const entry = build([row("claude", "partial", 64, null), row("codex", "full", 61, 61, 5), row("codex", "full2", 50, 50)])[0];
    assert.equal(entry.primary.modelId, "full");
  });
  test(`${name}: the reason names the missing signal and the penalty`, () => {
    const entry = build([row("claude", "partial", 70, null), row("codex", "weak", 40, 40), row("codex", "weak2", 30, 30)])[0];
    assert.equal(entry.primary.modelId, "partial");
    // F5: the score includes a provisional pool estimate for the missing signal, and the reason says so (it used to claim
    // the score rested on the present signals only).
    assert.match(entry.reason, /missing coding evidence, scored on reasoning plus a provisional pool-based estimate for coding \(median minus uncertainty\), with -0\.05 coverage penalty/i);
    assert.doesNotMatch(entry.reason, /reasoning only/i);
  });
}
