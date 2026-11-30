import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTaskCost, admit } from '../src/global/intelligence/task-admission.js';

const now = Date.parse('2026-10-22T12:00:00Z');
const reset = now + 900000;
const capacity = (burst = 18, weekly = 80) => ({ quotaWindows: [
  { kind: '5h', remainingPercent: burst, resetsAtIso: new Date(reset).toISOString() },
  { kind: 'weekly', remainingPercent: weekly, resetsAtIso: new Date(now + 86400000).toISOString() }
] });
const candidate = { adapterId: 'codex' };

test('18% cannot fund a 30% task, but can fund a light task', () => {
  const rejected = admit({ candidate, cost: { fiveHourPercent: 30, weeklyPercentPerBurst: 20 }, capacity: capacity(), now });
  assert.equal(rejected.admitted, false);
  assert.equal(rejected.waitUntil, reset);
  assert.match(rejected.reason, /5h.*18.*30/);
  assert.equal(admit({ candidate, cost: { fiveHourPercent: 10, weeklyPercentPerBurst: 20 }, capacity: capacity(), now }).admitted, true);
});

test('weekly exhaustion cannot be solved by a 5h reset', () => {
  const result = admit({ candidate, cost: { fiveHourPercent: 30, weeklyPercentPerBurst: 20 }, capacity: capacity(80, 5), now });
  assert.equal(result.admitted, false);
  assert.equal(result.waitUntil, now + 86400000);
  assert.match(result.reason, /weekly/);
});

test('U2 rule 4: without an observed weekly/5h ratio the weekly window is checked for availability only, never charged 1:1', () => {
  // Before stage 02 this was refused: 30 five-hour points were charged 1:1 against 20 weekly points.
  const uncharged = admit({ candidate, cost: { fiveHourPercent: 30 }, capacity: capacity(80, 20), now });
  assert.equal(uncharged.admitted, true);
  assert.equal(uncharged.reason, 'Admitted: 5h 80% covers 30%; weekly 20% available (no observed weekly/5h ratio, not charged).');
  const empty = admit({ candidate, cost: { fiveHourPercent: 30 }, capacity: capacity(80, 0), now });
  assert.equal(empty.admitted, false);
  assert.equal(empty.waitUntil, now + 86400000);
  assert.match(empty.reason, /^Rejected: weekly 0% left: no weekly quota available \(no observed weekly\/5h ratio, availability only\); wait until /);
  // An observed ratio charges the converted points: 30 five-hour points at 20 weekly points per burst cost 6 weekly points.
  assert.equal(admit({ candidate, cost: { fiveHourPercent: 30, weeklyPercentPerBurst: 20 }, capacity: capacity(80, 6), now }).admitted, true);
  const short = admit({ candidate, cost: { fiveHourPercent: 30, weeklyPercentPerBurst: 20 }, capacity: capacity(80, 5), now });
  assert.match(short.reason, /weekly 5% left cannot cover 6% task cost/);
  // A reservation without a ratio takes no weekly points either.
  assert.equal(admit({ candidate, cost: { fiveHourPercent: 30 }, capacity: capacity(80, 1), now, reservedCosts: [{ fiveHourPercent: 40 }] }).admitted, true);
});

test('no history returns an unknown amount explicitly marked (stage 02: the 10/30/40 tier constants are gone)', () => {
  for (const [role, tier] of [['Explorer', 'light'], ['Builder', 'standard'], ['Architect', 'demanding'], ['Custom', null]]) {
    const cost = estimateTaskCost({ role, ledger: [], samples: [] });
    assert.equal(cost.defaultCost.fiveHourPercent, null);
    assert.equal(cost.defaultCost.withoutHistory, true);
    assert.deepEqual(cost.defaultCost.provenance, { kind: 'estimate', level: 'none', samples: 0, tier });
  }
});

function history() {
  const ledger = [], samples = [];
  for (let i = 0; i < 3; i++) {
    const start = now - (10 - i * 2) * 60000;
    ledger.push({ adapterId: 'codex', role: 'Builder', at: start, endAt: start + 10000, status: 'completed' });
    for (const [timestamp, remainingPercent] of [[start - 1000, 90], [start + 11000, 60 - i]]) {
      samples.push({ provider: 'codex', window: '5h', timestamp, remainingPercent, resetsAt: reset });
    }
  }
  return { ledger, samples };
}
test('per-provider median joins completed runs and launch-only intervals', () => {
  const { ledger, samples } = history();
  delete ledger[1].endAt;
  const cost = estimateTaskCost({ role: 'Builder', ledger, samples });
  assert.equal(cost.byProvider.codex.fiveHourPercent, 31);
  assert.equal(cost.byProvider.codex.observations, 3);
  assert.equal(cost.byProvider.codex.withoutHistory, false);
  assert.equal(cost.byProvider.claude, undefined);
});
test('reset crossings, overlaps and unrelated roles do not establish cheap history', () => {
  const { ledger, samples } = history();
  samples[1].resetsAt++;
  ledger.push({ ...ledger[1], role: 'Explorer' });
  ledger[2].role = 'Explorer';
  const cost = estimateTaskCost({ role: 'Builder', ledger, samples });
  assert.equal(cost.byProvider.codex.withoutHistory, true);
  assert.equal(cost.byProvider.codex.fiveHourPercent, null);
  assert.equal(cost.byProvider.codex.amount, 'unknown');
});

test('stale or missing capacity cannot authorize a launch or invent a reset', () => {
  assert.equal(admit({ candidate, cost: { fiveHourPercent: 30 }, capacity: {}, now }).admitted, false);
  const stale = capacity();
  stale.quotaWindows[0].resetsAtIso = new Date(now - 1).toISOString();
  const result = admit({ candidate, cost: { fiveHourPercent: 30 }, capacity: stale, now });
  assert.equal(result.admitted, false);
  assert.equal(result.waitUntil, null);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Stage 02 Unit 2 (odd/tasks/runtime-stage-02.md S2, owner decision of 2026-11-30): the per-task estimate comes from observed
// before/after deltas in proximity order (same model and tier, then same family and tier, then provider and tier), always with its
// provenance, never as observed consumption and never as a constant. Without history a launch is admitted by trusted availability only.

const HOUR = 3600000;
/** Isolated launches with a clean before/after 5h pair each: `runs` is [[modelId, role, spentPoints], ...]. */
function priorRuns(runs, provider = 'codex') {
  const ledger = [], samples = [];
  runs.forEach(([modelId, role, spent], i) => {
    // Each run gets its own window instance, so the before/after pairs never chain into each other.
    const start = now - 40 * HOUR + i * 20 * 60000, windowReset = start + HOUR;
    ledger.push({ adapterId: provider, modelId, role, at: start, endAt: start + 60000, status: 'completed' });
    samples.push({ provider, window: '5h', timestamp: start - 1000, remainingPercent: 100, resetsAt: windowReset });
    samples.push({ provider, window: '5h', timestamp: start + 61000, remainingPercent: 100 - spent, resetsAt: windowReset });
  });
  return { ledger, samples };
}

test('U2 rule 1: the estimate follows proximity order, same model and tier first, and names its level and sample count', () => {
  const { ledger, samples } = priorRuns([
    ['gpt-6-astra', 'Builder', 8], ['gpt-6-astra', 'Planner', 10], ['gpt-6-astra', 'Builder', 12],
    ['gpt-6-luna', 'Builder', 50], ['gpt-6-luna', 'Builder', 52], ['gpt-6-luna', 'Refactorer', 54],
  ]);
  const model = estimateTaskCost({ role: 'Builder', model: 'gpt-6-astra', ledger, samples }).byProvider.codex;
  assert.equal(model.fiveHourPercent, 10);
  assert.equal(model.amount, 'estimated');
  assert.deepEqual(model.provenance, { kind: 'estimate', level: 'model-tier', samples: 3, tier: 'standard', model: 'gpt-6-astra' });
  // A newer model of the same family without its own history: the family level, never the other family.
  const family = estimateTaskCost({ role: 'Builder', model: 'gpt-6.2-astra', ledger, samples }).byProvider.codex;
  assert.equal(family.fiveHourPercent, 10);
  assert.deepEqual(family.provenance, { kind: 'estimate', level: 'family-tier', samples: 3, tier: 'standard', family: 'gpt-astra' });
  // A model of a third family: the provider and tier level, labelled as such (a cross-model value is never unlabelled).
  const provider = estimateTaskCost({ role: 'Builder', model: 'gpt-6.1-terra', ledger, samples }).byProvider.codex;
  assert.equal(provider.fiveHourPercent, 31);
  assert.deepEqual(provider.provenance, { kind: 'estimate', level: 'provider-tier', samples: 6, tier: 'standard' });
  // No model named: the provider and tier level.
  assert.equal(estimateTaskCost({ role: 'Builder', ledger, samples }).byProvider.codex.provenance.level, 'provider-tier');
  // Another tier never counts: a light role has no history here.
  const light = estimateTaskCost({ role: 'Explorer', model: 'gpt-6-astra', ledger, samples }).byProvider.codex;
  assert.equal(light.fiveHourPercent, null);
  assert.equal(light.provenance.level, 'none');
});

test('U2 rule 1: the estimate is never labelled as observed consumption and no constant percentage remains', () => {
  const { ledger, samples } = priorRuns([['gpt-6-astra', 'Builder', 8], ['gpt-6-astra', 'Builder', 10], ['gpt-6-astra', 'Builder', 12]]);
  const estimate = estimateTaskCost({ role: 'Builder', model: 'gpt-6-astra', ledger, samples }).byProvider.codex;
  assert.equal(estimate.provenance.kind, 'estimate');
  assert.ok(!Object.values(estimate).includes('observed'));
  for (const role of ['Explorer', 'Builder', 'Architect', 'Reviewer', 'Custom']) {
    const { defaultCost } = estimateTaskCost({ role, ledger: [], samples: [] });
    assert.equal(defaultCost.fiveHourPercent, null, role);
    assert.equal(defaultCost.amount, 'unknown', role);
    assert.equal(defaultCost.provenance.level, 'none', role);
  }
});

test('U2 rule 2: without history a launch is admitted by trusted availability only; unknown quota waits and is never available or exhausted', () => {
  const unknownCost = estimateTaskCost({ role: 'Reviewer', ledger: [], samples: [] }).defaultCost;
  const admitted = admit({ candidate, cost: unknownCost, capacity: capacity(16, 16), now });
  assert.equal(admitted.admitted, true);
  assert.match(admitted.reason, /Admitted by availability: no task-cost history \(unknown amount\); 5h 16% and weekly 16% are available\./);
  assert.doesNotMatch(admitted.reason, /40%/);
  const unknown = admit({ candidate, cost: unknownCost, capacity: {}, now });
  assert.equal(unknown.admitted, false);
  assert.match(unknown.reason, /capacity or task cost is unknown; refresh quota inputs/);
  assert.doesNotMatch(unknown.reason, /exhausted|available/);
  assert.equal(unknown.waitUntil, null);
  const empty = admit({ candidate, cost: unknownCost, capacity: capacity(0, 50), now });
  assert.equal(empty.admitted, false);
  assert.equal(empty.waitUntil, reset);
  assert.match(empty.reason, /5h 0% left: no quota available/);
});

test('U2 rule 3: a second unknown-amount launch on the same provider waits with an explanation; a known estimate is judged on known amounts', () => {
  const unknownCost = estimateTaskCost({ role: 'Builder', ledger: [], samples: [] }).defaultCost;
  const second = admit({ candidate, cost: unknownCost, capacity: capacity(90, 90), now, reservedCosts: [unknownCost] });
  assert.equal(second.admitted, false);
  assert.equal(second.waitUntil, null);
  assert.match(second.reason, /another launch with an unknown task cost is already open on codex; at most one unknown-amount reservation per provider/);
  const known = { fiveHourPercent: 20, weeklyPercentPerBurst: 10, amount: 'estimated', provenance: { kind: 'estimate', level: 'model-tier', samples: 3 } };
  assert.equal(admit({ candidate, cost: known, capacity: capacity(25, 90), now, reservedCosts: [unknownCost] }).admitted, true);
  // An unknown-amount launch next to known reservations: what is left after them must still be available.
  assert.equal(admit({ candidate, cost: unknownCost, capacity: capacity(20, 90), now, reservedCosts: [known] }).admitted, false);
  assert.equal(admit({ candidate, cost: unknownCost, capacity: capacity(21, 90), now, reservedCosts: [known] }).admitted, true);
});

test('U2 rule 1: a refusal reports the estimate with its provenance', () => {
  const cost = { fiveHourPercent: 30, weeklyPercentPerBurst: 20, amount: 'estimated', provenance: { kind: 'estimate', level: 'family-tier', samples: 4 } };
  const result = admit({ candidate, cost, capacity: capacity(18, 80), now });
  assert.equal(result.admitted, false);
  assert.match(result.reason, /5h 18% left cannot cover 30% task cost \(estimate: family-tier, 4 samples\)/);
});
