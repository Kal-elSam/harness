import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { scoredModels } from './helpers/synthetic-evidence.js';

const NOW = Date.parse('2026-10-26T20:00:00Z');
const CODEX_RESET = NOW + 32 * 60000;
const CLAUDE_RESET = NOW + 4.5 * 3600000;
const model = (adapterId, modelId, utility) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId,
  accessMode: 'automatic', utility
});
// Stage 03B: an approved seat with no scorer evidence is qualification_unknown and blocks, so the fixture models carry benchmark evidence.
const [codex, claude] = scoredModels([model('codex', 'gpt-6-astra', 3), model('claude', 'claude-opus-5-5', 2.9)]);
const windows = (remainingPercent, resetsAt) => [
  { kind: '5h', remainingPercent, resetsAt },
  { kind: 'weekly', remainingPercent: 80, resetsAt: NOW + 5 * 86400000 }
];
// Observed Claude Reviewer history (stage 02 Unit 2): three isolated runs costing 40 five-hour points each, in earlier window instances.
// The estimate (40, provider-tier, 3 samples) cannot fit the 25% left, so Claude waits on an observed estimate, not on a constant.
const claudeHistory = () => {
  const ledger = [], samples = [];
  for (let i = 0; i < 3; i++) {
    const start = NOW - (10 - i) * 3600000, reset = start + 3600000;
    ledger.push({ adapterId: 'claude', modelId: 'claude-opus-5-5', role: 'Reviewer', at: start, endAt: start + 60000, status: 'completed' });
    samples.push({ provider: 'claude', window: '5h', timestamp: start - 1000, remainingPercent: 90, resetsAt: reset },
      { provider: 'claude', window: '5h', timestamp: start + 61000, remainingPercent: 50, resetsAt: reset });
  }
  return { ledger, samples };
};
const base = () => ({
  role: 'Reviewer', strategy: { status: 'active', projectTeam: [{ role: 'Reviewer', model: codex, assignmentSource: 'recommended' }] },
  pool: [claude], models: [codex, claude], ledger: claudeHistory().ledger, now: NOW,
  eligibility: { codex: { ok: false, cause: 'quota_exhausted', reason: '5h quota exhausted', limit: { resetsAt: new Date(CODEX_RESET).toISOString() } }, claude: { ok: true } },
  providerCapacity: { codex: { quotaRemainingPercent: 0, quotaWindows: windows(0, CODEX_RESET) }, claude: { quotaRemainingPercent: 25, quotaWindows: windows(25, CLAUDE_RESET) } },
  samples: [...claudeHistory().samples, { provider: 'claude', window: '5h', timestamp: NOW - 1000, remainingPercent: 25, resetsAt: CLAUDE_RESET }]
});

test('exhausted approved provider contributes its earlier reset', () => {
  const route = resolveProjectRoute(base());
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.provider, null);
  assert.equal(route.admission.waitUntil, CODEX_RESET);
  assert.equal(route.admission.candidates.find(row => row.provider === 'codex').admitted, false);
  assert.ok(route.admission.reason.includes(`Wait until ${new Date(CODEX_RESET).toISOString()}`));
  assert.match(route.why, /claude\/claude-opus-5-5: Rejected: 5h 25% left cannot cover 40% task cost \(estimate: provider-tier, 3 samples\)/);
});

test('stage 02 Unit 2: without history Claude is admitted by trusted availability, never refused by a 40% constant', () => {
  const args = { ...base(), ledger: [], samples: [{ provider: 'claude', window: '5h', timestamp: NOW - 1000, remainingPercent: 25, resetsAt: CLAUDE_RESET }] };
  const route = resolveProjectRoute(args);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'claude');
  const row = route.admission.candidates.find(candidate => candidate.provider === 'claude');
  assert.equal(row.admitted, true);
  assert.equal(row.cost.fiveHourPercent, null);
  assert.equal(row.reason, 'Admitted by availability: no task-cost history (unknown amount); 5h 25% and weekly 80% are available.');
  assert.doesNotMatch(route.why, /40%/);
});

test('quota reserve provider is never routed even when affordable', () => {
  const args = base();
  args.eligibility.codex = { ok: false, cause: 'quota_reserve', reason: 'quota reserve', limit: { resetsAt: new Date(CODEX_RESET).toISOString() } };
  args.providerCapacity.codex = { quotaRemainingPercent: 3, quotaWindows: windows(3, CODEX_RESET) };
  args.providerCapacity.claude = { quotaRemainingPercent: 80, quotaWindows: windows(80, CLAUDE_RESET) };
  for (let i = 0; i < 3; i++) {
    const start = NOW - (10 - i * 2) * 60000;
    args.ledger.push({ adapterId: 'codex', role: 'Reviewer', at: start, endAt: start + 10000, status: 'completed' });
    args.samples.push(...[[start - 1000, 5], [start + 11000, 4]].map(([timestamp, remainingPercent]) => ({ provider: 'codex', window: '5h', timestamp, remainingPercent, resetsAt: CODEX_RESET })));
  }
  const route = resolveProjectRoute(args);
  assert.notEqual(route.provider, 'codex');
  const rows = route.admission.candidates.filter(row => row.provider === 'codex');
  assert.equal(rows.length, 1);
  assert.ok(rows.every(row => !row.admitted));
});

test('other ineligibility does not contribute a wait', () => {
  const args = base();
  args.eligibility.codex = { ok: false, cause: 'unavailable_verified', reason: 'unavailable' };
  const route = resolveProjectRoute(args);
  assert.equal(route.admission.waitUntil, CLAUDE_RESET);
  assert.equal(route.admission.candidates.some(row => row.provider === 'codex'), false);
});
