// 03A launch 4, unit 3 (S31, S34): before a critical write is assigned (a cross-provider risk: security, authorization, concurrency), the router calls
// checkReviewerAvailability with every effective author of the change. With no available, independent reviewer the critical policy does not degrade:
// the write is not assigned. A write with no critical risk is routed as before. Fixture tests in isolated homes with injected readers: they do not
// prove the operational guarantees of MA59 and MA60 (the fail-open of authorization checks on timeout and the surviving processes after bounded()),
// and no guarantee here that depends on the branches those findings affect (the hook paths of integrations/claude-code/kairo-router/hooks/register.ts)
// is declared accredited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { checkReviewerAvailability } from '../src/global/team/route-substitution.js';
import { mk, sonnet, codexS, base, cacheWorld, linkedAuthorship } from './l4-world.test.js';

// The cached rows of the shared world carry no benchmark evidence, so the seats of this world are standard seats (an existing continuity policy, 03B: an approved
// seat is not a qualified model): the cache-backed route keeps routing them, and the subject of the test stays the authorship, not the qualification.
const STANDARD = { version: 'kairo.standard-team/v1', generatedAt: '2026-10-22T10:00:00Z' };
const STANDARD_TEAM = [{ role: 'Builder', model: codexS, assignmentSource: 'recommended', standard: STANDARD }, { role: 'Reviewer', model: sonnet, assignmentSource: 'recommended', standard: STANDARD },
  { role: 'Security Reviewer', model: sonnet, assignmentSource: 'recommended', standard: STANDARD }];

const codexS2 = mk('codex', 'codex-s2');
const writer = { provider: 'codex', requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, executionId: 'exec-1', provenance: { source: ['ledger'], servedIdentity: 'unconfirmed' } };
const withTeam = (rows, extra = {}) => ({ ...base(), strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: rows }, ...extra });
const builderOnly = [{ role: 'Builder', model: codexS, assignmentSource: 'recommended' }];

test('RED the router refuses to assign a critical write when no available independent reviewer exists', () => {
  const route = resolveProjectRoute({ ...base(), role: 'Builder', reviewRisks: ['security'], eligibility: { claude: { ok: false, cause: 'cli_missing' }, codex: { ok: true } } });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.model, null);
  assert.equal(route.provider, null);
  assert.equal(route.blockedReason, 'no_independent_reviewer');
  assert.match(route.why, /the write is not assigned/);
  assert.equal(route.reviewAvailability.critical, true);
  assert.deepEqual(route.reviewAvailability.blocked.map(row => [row.provider, row.refusals]), [['codex', ['reviewer_unavailable']]]);
});

test('a team with no review seat does not degrade: a critical write is not assigned', () => {
  const route = resolveProjectRoute({ ...withTeam(builderOnly), role: 'Builder', reviewRisks: ['authorization'] });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.blockedReason, 'no_independent_reviewer');
});

test('a reviewer on the writer provider is not an independent reviewer for a critical write (the alternative level is refused)', () => {
  const rows = [...builderOnly, { role: 'Reviewer', model: codexS2, assignmentSource: 'recommended' }];
  const route = resolveProjectRoute({ ...withTeam(rows, { models: [codexS, codexS2, sonnet] }), role: 'Builder', reviewRisks: ['concurrency'] });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.deepEqual(route.reviewAvailability.blocked[0].refusals, ['independence_required']);
});

test('the write is checked against every effective author of the change: an incomplete authorship closes it even with a reviewer available', () => {
  const open = resolveProjectRoute({ ...base(), role: 'Builder', reviewRisks: ['security'], effectiveAuthors: { authors: [writer], complete: true, gaps: [] } });
  assert.equal(open.decision, 'ROUTED', open.why);
  assert.equal(open.model.modelId, 'codex-s');
  const closed = resolveProjectRoute({ ...base(), role: 'Builder', reviewRisks: ['security'], effectiveAuthors: { authors: [writer], complete: false, gaps: ['coverage_truncated'] } });
  assert.equal(closed.decision, 'WAIT_FOR_PROJECT_TEAM', closed.why);
  assert.deepEqual(closed.reviewAvailability.blocked[0].refusals, ['authors_incomplete']);
});

test('team route closes a critical write on a task whose authorship cannot be read, and routes it when the authorship is whole', async t => {
  const route = await cacheWorld(t, { team: STANDARD_TEAM });
  const whole = linkedAuthorship();
  const open = await route({ role: 'Builder', taskId: 'task-1', reviewRisks: ['security'] }, { readTaskAuthorship: async () => whole });
  assert.equal(open.decision, 'ROUTED', open.why);
  const closed = await route({ role: 'Builder', taskId: 'task-1', reviewRisks: ['security'] }, { readTaskAuthorship: async () => { throw new Error('lost'); } });
  assert.equal(closed.model, null, closed.why);
  assert.equal(closed.blockedReason, 'no_independent_reviewer');
});

test('checkReviewerAvailability judges each candidate against the effective authors it is given, and an unstated completeness is not complete', () => {
  const reviewers = [{ provider: 'claude', modelId: 'claude-sonnet-5-5', available: true }];
  const candidates = [{ provider: 'codex', modelId: 'codex-s' }];
  const known = [{ provider: 'codex', requestedModelId: 'codex-s' }];
  assert.equal(checkReviewerAvailability({ candidates, reviewers, risks: ['security'], authors: known, authorsComplete: true }).ok, true);
  assert.deepEqual(checkReviewerAvailability({ candidates, reviewers, risks: ['security'], authors: known }).writers[0].refusals, ['authors_incomplete']);
  const selfReviewed = checkReviewerAvailability({ candidates: [{ provider: 'claude', modelId: 'claude-opus-5-5' }], reviewers, risks: ['security'],
    authors: [{ provider: 'claude', reportedModelId: 'claude-sonnet-5-5' }], authorsComplete: true });
  assert.deepEqual(selfReviewed.writers[0].refusals, ['self_review'], 'the reviewer is the model the prior author reported');
});

test('previous behavior: a write with no cross-provider risk is routed as before, with or without a review seat', () => {
  for (const args of [{ ...base() }, { ...withTeam(builderOnly) }, { ...base(), reviewRisks: ['performance'] }]) {
    const route = resolveProjectRoute({ ...args, role: 'Builder' });
    assert.equal(route.decision, 'ROUTED', route.why);
    assert.equal(route.model.modelId, 'codex-s');
    assert.equal(route.reviewAvailability, undefined);
  }
});

test('a critical write with an available independent reviewer is routed as before and the check is recorded', () => {
  const route = resolveProjectRoute({ ...base(), role: 'Builder', reviewRisks: ['security'] });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'codex-s');
  assert.equal(route.reviewAvailability.ok, true);
});
