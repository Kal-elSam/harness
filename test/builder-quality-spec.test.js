import test from "node:test";
import assert from "node:assert/strict";
import { ROLE_TRADEOFF_WEIGHTS, ROLE_DEMAND_FLOORS, roleDemandFloor, roleTradeoffWeights } from "../src/global/intelligence/role-demand.js";
import { buildAiTeam } from "../src/global/intelligence/model-intelligence.js";
import { bestTradeoffCandidates } from "../src/global/intelligence/model-cost.js";
import { HEALTHY, eligibility, NEARLY_EXHAUSTED_CLAUDE, builderWorld, builderEntry, evaluatedOf, row } from "./helpers/builder-quality-spec-world.js";

// S25 (evidence-standard-team, T28 specification, T33 implementation): Builder quality and efficiency policy.
// Part A pins behavior the policy keeps (characterization, must pass).
// Part B states the Builder policy: restrictions, then aptitude, availability, efficiency, composition.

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

// D1 (2026-12-07) replaces the S25 Builder exception: quota pressure moves the Builder weights like every other role's.
test("D1 policy: a nearly exhausted provider reports its pressure shift and moves the Builder weights toward cost", () => {
  const healthy = builderEntry(builderWorld(), HEALTHY);
  const pressed = builderEntry(builderWorld(), NEARLY_EXHAUSTED_CLAUDE);
  assert.equal(evaluatedOf(healthy, "strong").pressureShift, 0);
  assert.equal(evaluatedOf(pressed, "strong").pressureShift, .95);
  assert.deepEqual(evaluatedOf(pressed, "strong").tradeoffWeights, roleTradeoffWeights("Builder", null, .95));
  assert.deepEqual(evaluatedOf(pressed, "other").tradeoffWeights, evaluatedOf(healthy, "other").tradeoffWeights);
});

test("D1 policy: the Builder effective weights at healthy quota are its volume-adjusted weights (capability .10 / cost .90)", () => {
  const healthy = builderEntry(builderWorld(), HEALTHY);
  for (const modelId of ["strong", "mid", "other"]) assert.deepEqual(evaluatedOf(healthy, modelId).tradeoffWeights, { capability: .1, cost: .9 });
});

test("S25 today (unchanged for other roles): a light role keeps the pressure-shifted weights", () => {
  const pick = providerCapacity => buildAiTeam(builderWorld(), eligibility, null, { Explorer: { required: ["reasoning"] } }, { providerCapacity })[0];
  const healthy = pick(HEALTHY);
  const pressed = pick(NEARLY_EXHAUSTED_CLAUDE);
  assert.deepEqual(evaluatedOf(healthy, "strong").tradeoffWeights, roleTradeoffWeights("Explorer", null, 0));
  assert.deepEqual(evaluatedOf(pressed, "strong").tradeoffWeights, roleTradeoffWeights("Explorer", null, .95));
  assert.notDeepEqual(evaluatedOf(pressed, "strong").tradeoffWeights, evaluatedOf(healthy, "strong").tradeoffWeights);
});

test("S25 today: the standard floor is 0.55 and applies to the Builder", () => {
  assert.equal(ROLE_DEMAND_FLOORS.standard, .55);
  assert.equal(roleDemandFloor("Builder"), .55);
});

test("S25 today (unchanged): without owned evidence the capability is the measured gap value", () => {
  const weights = { capability: 1, cost: 0 };
  const high = { id: "high", gapValue: .9, quotaCostWeight: 1 };
  const low = { id: "low", gapValue: .5, quotaCostWeight: 1 };
  assert.deepEqual(bestTradeoffCandidates([low, high], weights).map(item => item.id), ["high"]);
  assert.deepEqual(bestTradeoffCandidates([high, low], weights).map(item => item.id), ["high"]);
});

test("D1 policy: healthy vs nearly exhausted quota never changes the intrinsic capability evaluation; only the pressured provider's weights move", () => {
  const healthy = builderEntry(builderWorld(), HEALTHY);
  const pressed = builderEntry(builderWorld(), NEARLY_EXHAUSTED_CLAUDE);
  for (const modelId of ["strong", "mid", "other"]) {
    assert.equal(evaluatedOf(pressed, modelId).gapValue, evaluatedOf(healthy, modelId).gapValue);
    assert.deepEqual(evaluatedOf(pressed, modelId).tradeoffWeights, roleTradeoffWeights("Builder", null, evaluatedOf(pressed, modelId).pressureShift));
  }
});

test("S25 policy: cost never compensates a missing mandatory capability", () => {
  const rows = [row("claude", "strong", 80, 4, 20), row("claude", "cheap-unqualified", 40, .1, .1)];
  const entry = builderEntry(rows, NEARLY_EXHAUSTED_CLAUDE);
  assert.notEqual(entry.primary.modelId, "cheap-unqualified");
});

test("S25 policy: a pass verdict proves aptitude for one contract and is not capability 1.0", () => {
  const weights = { capability: 1, cost: 0 };
  const proven = { id: "proven", ownedEvidence: { verdict: "pass" }, gapValue: .5, quotaCostWeight: 1 };
  const stronger = { id: "stronger", gapValue: .9, quotaCostWeight: 1 };
  assert.deepEqual(bestTradeoffCandidates([stronger, proven], weights).map(item => item.id), ["stronger"]);
});

test("S25 policy: the choice explanation names evidence, quality, cost, quota and the discarded alternatives", () => {
  const entry = builderEntry(builderWorld(), NEARLY_EXHAUSTED_CLAUDE);
  for (const word of [/evidence/i, /quality/i, /cost/i, /quota/i]) assert.match(entry.reason, word);
  for (const discarded of ["strong", "mid"].filter(id => id !== entry.primary.modelId)) assert.match(entry.reason, new RegExp(discarded));
});

test("S25 policy: no age penalty and no automatic generation preference", () => {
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

test("S25 today (unchanged for other roles): a non-Builder reason carries no Builder choice explanation", () => {
  const entry = buildAiTeam(builderWorld(), eligibility, null, { Explorer: { required: ["reasoning"] } }, { providerCapacity: HEALTHY })[0];
  assert.doesNotMatch(entry.reason, /Builder choice/);
});

test("S25 policy: the pass-verdict change applies to every role, not only the Builder (same candidates, other roles' weights)", () => {
  const proven = { id: "proven", ownedEvidence: { verdict: "pass" }, gapValue: .5, quotaCostWeight: 1 };
  const stronger = { id: "stronger", gapValue: .9, quotaCostWeight: 1 };
  // Old behavior: a pass verdict counted as capability 1.0, so "proven" won under any capability-heavy weights.
  for (const role of ["Explorer", "Debugger (fix)", "Reviewer", "Technical Lead"]) {
    const weights = roleTradeoffWeights(role, null, 0);
    assert.deepEqual(bestTradeoffCandidates([proven, stronger], weights).map(item => item.id), ["stronger"], role);
  }
  // With equal measured fit the pass verdict adds nothing and the order given by the caller decides.
  const equal = { id: "equal", gapValue: .5, quotaCostWeight: 1 };
  assert.deepEqual(bestTradeoffCandidates([equal, proven], { capability: 1, cost: 0 }).map(item => item.id).sort(), ["equal", "proven"]);
});
