// 03A launch 4, unit 2 (S30, S31, S34): the router passes the role and the completeness of the authorship to the independence decision, and with
// no information the authorship is NOT complete. A cross-provider risk (the caller's or the implicit risk of the role, which the caller cannot lower)
// closes the route when the authors are unknown, lost or incomplete. Fixture tests in isolated homes with injected readers: they do not prove the
// operational guarantees of MA59 and MA60 (the fail-open of authorization checks on timeout and the surviving processes after bounded()), and no
// guarantee here that depends on the branches those findings affect (the hook paths of integrations/claude-code/kairo-router/hooks/register.ts)
// is declared accredited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { reviewIndependenceDecision } from '../src/global/team/route-substitution.js';
import { base, sonnet, codexS, cacheWorld, linkedAuthorship, activeGate } from './l4-world.test.js';

// The cached rows of the shared world carry no benchmark evidence, so the seats of this world are standard seats (an existing continuity policy, 03B: an approved
// seat is not a qualified model): the cache-backed route keeps routing them, and the subject of the test stays the authorship, not the qualification.
const STANDARD = { version: 'kairo.standard-team/v1', generatedAt: '2026-10-22T10:00:00Z' };
const STANDARD_TEAM = [{ role: 'Builder', model: codexS, assignmentSource: 'recommended', standard: STANDARD }, { role: 'Reviewer', model: sonnet, assignmentSource: 'recommended', standard: STANDARD },
  { role: 'Security Reviewer', model: sonnet, assignmentSource: 'recommended', standard: STANDARD }];

const writer = { provider: 'codex', requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, executionId: 'exec-1', provenance: { source: ['ledger'], servedIdentity: 'unconfirmed' } };
const lost = { authors: [writer], complete: false, gaps: ['unknown_provider_writer'] };
const whole = { authors: [writer], complete: true, gaps: [] };

test('with no information the authorship is not complete: a cross-provider review is not certified by default', () => {
  const decision = reviewIndependenceDecision({ reviewer: { provider: 'claude', modelId: 'claude-sonnet-5-5' }, authors: [{ provider: 'codex', modelId: 'codex-s' }], risks: ['security'] });
  assert.deepEqual([decision.accepted, decision.reasonCode], [false, 'authors_incomplete']);
});

test('a cross-provider risk closes the review route when the authorship is incomplete', () => {
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', reviewRisks: ['security'], effectiveAuthors: lost });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.model, null);
  assert.equal(route.blockedReason, 'no_independent_reviewer');
  assert.match(route.why, /every author of the work to be identified/);
  assert.equal(route.rejections.find(entry => entry.model === 'claude-sonnet-5-5').reasonCode, 'authors_incomplete');
  assert.deepEqual(route.authorship, { complete: false, gaps: ['unknown_provider_writer'], authors: [writer] });
});

test('the Security Reviewer carries its implicit risk: incomplete or empty authorship closes it, a caller stating no risk cannot lower it', () => {
  for (const effectiveAuthors of [lost, { authors: [], complete: false, gaps: ['no_writers'] }]) {
    const route = resolveProjectRoute({ ...base(), role: 'Security Reviewer', reviewRisks: [], effectiveAuthors });
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
    assert.equal(route.blockedReason, 'no_independent_reviewer');
  }
  const complete = resolveProjectRoute({ ...base(), role: 'Security Reviewer', reviewRisks: [], effectiveAuthors: whole });
  assert.equal(complete.decision, 'ROUTED', complete.why);
  assert.equal(complete.model.modelId, 'claude-sonnet-5-5');
  assert.deepEqual(complete.authorship, { complete: true, gaps: [], authors: [writer] });
});

test('team route closes the Security Reviewer when the authorship of the linked task is lost, and routes it when the authorship is whole', async t => {
  const route = await cacheWorld(t, { team: STANDARD_TEAM });
  const lostAuthorship = linkedAuthorship({ coverage: 'truncated' });
  const closed = await route({ role: 'Security Reviewer', taskId: 'task-1', admissionContract: 1 }, { evaluateReviewAdmission: activeGate(lostAuthorship), readTaskAuthorship: async () => lostAuthorship });
  assert.equal(closed.model, null, closed.why);
  assert.match(closed.decision, /^WAIT_FOR_/);
  assert.match(closed.why, /recorded authorship of the task is incomplete \(coverage_truncated\)/);
  const whole = linkedAuthorship();
  const open = await route({ role: 'Security Reviewer', taskId: 'task-1', admissionContract: 1 }, { evaluateReviewAdmission: activeGate(whole), readTaskAuthorship: async () => whole });
  assert.equal(open.decision, 'ROUTED', open.why);
  const unreadable = await route({ role: 'Security Reviewer', taskId: 'task-1', admissionContract: 1 }, { evaluateReviewAdmission: activeGate(whole), readTaskAuthorship: async () => { throw new Error('lost'); } });
  assert.equal(unreadable.model, null, 'an unreadable authorship is incomplete, never "no author"');
  assert.match(unreadable.why, /authorship_unreadable/);
});

test('previous behavior: without a cross-provider risk an incomplete authorship does not change the review route', () => {
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', effectiveAuthors: lost });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-sonnet-5-5');
});

test('previous behavior: the presumed Builder seats and the recorded provider authors keep their composition answer for a cross-provider risk', () => {
  const presumed = resolveProjectRoute({ ...base(), role: 'Reviewer', reviewRisks: ['security'] });
  assert.equal(presumed.decision, 'ROUTED', presumed.why);
  assert.equal(presumed.reviewIndependence.level, 'preferred');
  const recorded = resolveProjectRoute({ ...base(), role: 'Reviewer', reviewRisks: ['security'], excludedProviders: ['codex'], unknownAuthorWriters: 0 });
  assert.equal(recorded.decision, 'ROUTED', recorded.why);
  const unidentified = resolveProjectRoute({ ...base(), role: 'Reviewer', reviewRisks: ['security'], excludedProviders: ['codex'], unknownAuthorWriters: 1 });
  assert.equal(unidentified.decision, 'WAIT_FOR_PROJECT_TEAM', 'a recorded provider with an unidentified writer is an incomplete authorship');
});

test('previous behavior: a route asked with no task describes the composition: the Security Reviewer with no Builder seat and no authorship still routes', () => {
  const rows = [{ role: 'Security Reviewer', model: sonnet, assignmentSource: 'recommended' }];
  const route = resolveProjectRoute({ ...base(), strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: rows }, role: 'Security Reviewer' });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-sonnet-5-5');
  const identified = resolveProjectRoute({ ...base(), strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: rows }, role: 'Security Reviewer',
    effectiveAuthors: { authors: [], complete: false, gaps: ['no_writers'] } });
  assert.equal(identified.decision, 'WAIT_FOR_PROJECT_TEAM', 'a change that is identified and has no recorded author closes the route (author_required)');
});
