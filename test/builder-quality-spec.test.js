import test from "node:test";
import assert from "node:assert/strict";
import { ROLE_TRADEOFF_WEIGHTS, ROLE_DEMAND_FLOORS, roleDemandFloor, roleTradeoffWeights } from "../src/global/intelligence/role-demand.js";
import { bestTradeoffCandidates } from "../src/global/intelligence/model-cost.js";
import { HEALTHY, NEARLY_EXHAUSTED_CLAUDE, builderWorld, builderEntry, evaluatedOf, row } from "./helpers/builder-quality-spec-world.js";

// S25 (evidence-standard-team, T28): specification of the Builder quality and efficiency policy.
// Part A pins what the selector does today (characterization, must pass).
// Part B states the desired behavior as todo cases; the selector is NOT changed in phase 1.

test("S25 today: base weights per class are demanding .90/.10, standard .50/.50, light .10/.90", () => {
  assert.deepEqual({ ...ROLE_TRADEOFF_WEIGHTS.demanding }, { capability: .90, cost: .10 });
  assert.deepEqual({ ...ROLE_TRADEOFF_WEIGHTS.standard }, { capability: .50, cost: .50 });
  assert.deepEqual({ ...ROLE_TRADEOFF_WEIGHTS.light }, { capability: .10, cost: .90 });
});

test("S25 today: Builder cost share rises with role volume and with quota pressure", () => {
  assert.deepEqual(roleTradeoffWeights("Builder", null, 0), { capability: .1, cost: .9 });
  assert.deepEqual(roleTradeoffWeights("Builder", null, .5), { capability: .05, cost: .95 });
  assert.deepEqual(roleTradeoffWeights("Builder", null, .92), { capability: .008, cost: .992 });
  assert.deepEqual(roleTradeoffWeights("Builder", null, 1), { capability: 0, cost: 1 });
  assert.ok(roleTradeoffWeights("Builder").cost > ROLE_TRADEOFF_WEIGHTS.standard.cost);
});

test("S25 today: a nearly exhausted provider shifts that provider's Builder candidates to 0.005/0.995", () => {
  const healthy = builderEntry(builderWorld(), HEALTHY);
  const pressed = builderEntry(builderWorld(), NEARLY_EXHAUSTED_CLAUDE);
  assert.deepEqual(evaluatedOf(healthy, "strong").tradeoffWeights, { capability: .1, cost: .9 });
  assert.equal(evaluatedOf(healthy, "strong").pressureShift, 0);
  assert.deepEqual(evaluatedOf(pressed, "strong").tradeoffWeights, { capability: .005, cost: .995 });
  assert.equal(evaluatedOf(pressed, "strong").pressureShift, .95);
  assert.deepEqual(evaluatedOf(pressed, "other").tradeoffWeights, { capability: .1, cost: .9 });
});

test("S25 today: the standard floor is 0.55 and applies to the Builder", () => {
  assert.equal(ROLE_DEMAND_FLOORS.standard, .55);
  assert.equal(roleDemandFloor("Builder"), .55);
});

test("S25 today: a pass verdict is treated as capability 1.0", () => {
  const weights = { capability: 1, cost: 0 };
  const proven = { id: "proven", ownedEvidence: { verdict: "pass" }, gapValue: .5, quotaCostWeight: 1 };
  const stronger = { id: "stronger", gapValue: .9, quotaCostWeight: 1 };
  assert.deepEqual(bestTradeoffCandidates([stronger, proven], weights).map(item => item.id), ["proven"]);
});

test("S25 desired: healthy vs nearly exhausted quota changes route or availability, not the intrinsic capability evaluation", { todo: true }, () => {
  const healthy = builderEntry(builderWorld(), HEALTHY);
  const pressed = builderEntry(builderWorld(), NEARLY_EXHAUSTED_CLAUDE);
  for (const modelId of ["strong", "mid", "other"]) {
    assert.equal(evaluatedOf(pressed, modelId).gapValue, evaluatedOf(healthy, modelId).gapValue);
    assert.deepEqual(evaluatedOf(pressed, modelId).tradeoffWeights, evaluatedOf(healthy, modelId).tradeoffWeights);
  }
});

test("S25 desired: cost never compensates a missing mandatory capability", { todo: true }, () => {
  const rows = [row("claude", "strong", 80, 4, 20), row("claude", "cheap-unqualified", 40, .1, .1)];
  const entry = builderEntry(rows, NEARLY_EXHAUSTED_CLAUDE);
  assert.notEqual(entry.primary.modelId, "cheap-unqualified");
});

test("S25 desired: a pass verdict proves aptitude for one contract and is not capability 1.0", { todo: true }, () => {
  const weights = { capability: 1, cost: 0 };
  const proven = { id: "proven", ownedEvidence: { verdict: "pass" }, gapValue: .5, quotaCostWeight: 1 };
  const stronger = { id: "stronger", gapValue: .9, quotaCostWeight: 1 };
  assert.deepEqual(bestTradeoffCandidates([stronger, proven], weights).map(item => item.id), ["stronger"]);
});

test("S25 desired: the choice explanation names evidence, quality, cost, quota and the discarded alternatives", { todo: true }, () => {
  const entry = builderEntry(builderWorld(), NEARLY_EXHAUSTED_CLAUDE);
  for (const word of [/evidence/i, /quality/i, /cost/i, /quota/i]) assert.match(entry.reason, word);
  for (const discarded of ["strong", "mid"].filter(id => id !== entry.primary.modelId)) assert.match(entry.reason, new RegExp(discarded));
});

test("S25 desired: no age penalty and no automatic generation preference", { todo: true }, () => {
  // Equal metrics: the pick must not depend on input order or on which id is the newer generation.
  const pick = (first, second) => {
    const rows = [row("claude", first, 70, 3, 15), row("claude", second, 70, 3, 15)];
    const forward = builderEntry(rows, HEALTHY);
    const backward = builderEntry([...rows].reverse(), HEALTHY);
    assert.equal(forward.primary.modelId, backward.primary.modelId);
    for (const id of [first, second]) {
      assert.equal(evaluatedOf(forward, id).blockedBy, null);
      assert.deepEqual(evaluatedOf(forward, id).tradeoffWeights, evaluatedOf(forward, first).tradeoffWeights);
    }
    return forward.primary.modelId;
  };
  // The older generation wins one pair and the newer wins the other: no systematic generation preference.
  assert.equal(pick("claude-opus-4-8", "claude-opus-5"), "claude-opus-4-8");
  assert.equal(pick("claude-opus-4-8", "claude-opus-4-10"), "claude-opus-4-10");
});
