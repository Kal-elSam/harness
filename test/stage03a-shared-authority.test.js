// Stage 03A launch 2 (odd/tasks/runtime-stage-03.md S23, S24): one approval authority (approval-authority.js) that the project router and the
// official approval both read, and the router's own scorer re-evaluates the approved seat instead of trusting it. Through the router's
// public module API (resolveProjectRoute). Synthetic, deterministic: no provider CLI, no network, no model call, no probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { SUBSTITUTION_RULE, SUBSTITUTION_RULES, POLICY_GAP, decideSubstitution, policyStanding, REFRESH_EVIDENCE } from '../src/global/team/approval-authority.js';

const NOW = Date.parse('2026-11-19T12:00:00Z');
const model = (adapterId, modelId, utility = 1, extra = {}) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic', utility,
  priceInputPerMTok: 1, priceOutputPerMTok: 1, intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8, ...extra
});
// Benchmarks far below the Builder demand floor: the router's scorer does not qualify these rows for Builder.
const WEAK = { intelligenceIndex: 5, codingIndex: 5, gpqa: .05, hle: .01 };
const better = model('claude', 'claude-opus-1-6', 3);
const weakPeer = model('claude', 'claude-haiku-1-4', 2, WEAK);
const strategyOf = (seat, extra = {}) => ({ status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }], ...extra });
test('the shared authority names the four rules and decides them from the policy standing alone', () => {
  assert.deepEqual(SUBSTITUTION_RULES, ['policy_substitution', 'reapproval_proposal', 'responsibility_blocked', 'refresh_evidence']);
  assert.deepEqual(policyStanding({ approvedProviders: ['claude'], provider: 'codex', ownEvidence: true }), { inside: false, gap: POLICY_GAP.NEW_PROVIDER });
  assert.deepEqual(policyStanding({ approvedProviders: ['claude'], provider: 'claude', ownEvidence: false }), { inside: false, gap: POLICY_GAP.EVIDENCE_INSUFFICIENT });
  assert.deepEqual(policyStanding({ approvedProviders: null, provider: 'claude', ownEvidence: true }), { inside: true, gap: null });
  const a = { modelId: 'a' }, b = { modelId: 'b' };
  assert.equal(decideSubstitution({ accessUnknown: true, candidates: [{ model: a, inside: true }] }).rule, SUBSTITUTION_RULE.ACCESS_UNKNOWN);
  assert.deepEqual(decideSubstitution({ candidates: [{ model: b, inside: false, gap: 'evidence_insufficient' }, { model: a, inside: true }] }),
    { rule: 'policy_substitution', reapprovalRequired: false, alternative: a, proposal: null, gap: null });
  assert.deepEqual(decideSubstitution({ candidates: [{ model: b, inside: false, gap: 'new_provider' }] }),
    { rule: 'reapproval_proposal', reapprovalRequired: true, alternative: null, proposal: b, gap: 'new_provider' });
  assert.deepEqual(decideSubstitution({ candidates: [] }), { rule: 'responsibility_blocked', reapprovalRequired: false, alternative: null, proposal: null, gap: 'no_candidate' });
  assert.equal(REFRESH_EVIDENCE.command, 'kairo team verify-access --refresh');
  assert.ok(REFRESH_EVIDENCE.maxAttempts > 0);
});

// --- The scorer re-evaluates the approved seat (S24) -----------------------------------------------------------------------------------------

const weakSeat = model('claude', 'claude-sonnet-1-4', 1, WEAK);
// The approval recorded this seat as qualified (its decision evidence, not provisional): the scorer's evidence now says otherwise.
const RECORDED = { decisionType: 'quality', isProvisional: false, requiredFloor: 0.55, retention: 0.7, confidence: 'medium' };
const recordedStrategy = seat => ({ ...strategyOf(seat), projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended', decisionEvidence: RECORDED }] });
const scorerBase = (over = {}) => ({ role: 'Builder', strategy: recordedStrategy(weakSeat), models: [weakSeat, better], pool: [weakSeat, better], ledger: [], now: NOW,
  eligibility: { claude: { ok: true }, codex: { ok: true } }, providerCapacity: {}, ...over });

test('the scorer re-evaluates an approved seat: a seat its own evidence no longer qualifies yields to a qualified alternative inside the policy, recorded', () => {
  const route = resolveProjectRoute(scorerBase());
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-opus-1-6');
  assert.equal(route.assignmentSource, 'policy-substitution');
  assert.equal(route.substitutionRule, 'policy_substitution');
  assert.equal(route.substitution.cause, 'policy_substitution');
  assert.equal(route.substitution.reasonCode, 'qualification_lost');
  assert.equal(route.qualificationEvidence.evidenceKind, 'indirect');
  const seat = route.rejections.find(row => row.model === 'claude-sonnet-1-4');
  assert.deepEqual([seat.reason, seat.reasonCode], ['unqualified', 'qualification_lost']);
  assert.match(seat.detail, /below the Builder demand floor/);
  assert.match(route.why, /approved claude-sonnet-1-4 no longer qualifies for Builder/);
  assert.deepEqual([route.seatQualification.state, route.seatQualification.code, route.seatQualification.qualifiedAtApproval], ['qualification_lost', 'below_role_floor', true]);
});

test('the scorer re-evaluates an approved seat: with no eligible alternative the responsibility is blocked with its cause and no reapproval', () => {
  const route = resolveProjectRoute(scorerBase({ models: [weakSeat], pool: [weakSeat] }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.model, null);
  assert.equal(route.blockedReason, 'qualification_lost');
  assert.equal(route.substitutionRule, 'responsibility_blocked');
  assert.equal(route.reapprovalRequired, false);
  assert.match(route.why, /no longer qualifies for Builder \(below_role_floor: role fit/);
  assert.match(route.why, /No eligible alternative qualifies for Builder; reapproval would not resolve it/);
});

test('the scorer re-evaluates an approved seat: an alternative without its own evidence is only a reapproval proposal', () => {
  const route = resolveProjectRoute(scorerBase({ models: [weakSeat, weakPeer], pool: [weakSeat, weakPeer] }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.substitutionRule, 'reapproval_proposal');
  assert.equal(route.reapprovalRequired, true);
  assert.equal(route.recommendation.model.modelId, 'claude-haiku-1-4');
  assert.equal(route.blockedReason, 'qualification_lost');
});

test('previous behavior: a seat the scorer qualifies, a seat absent from the evidence and an explicitly assigned seat route as before', () => {
  const qualified = resolveProjectRoute(scorerBase({ strategy: strategyOf(better) }));
  assert.equal(qualified.model.modelId, 'claude-opus-1-6');
  assert.equal(qualified.decisionClass, 'approved_composition');
  // Not in the scorer's evidence at all: unknown, not lost; the route keeps today's answer (its evidence kind stays insufficient).
  const unknown = resolveProjectRoute(scorerBase({ models: [better], pool: [weakSeat, better] }));
  assert.equal(unknown.decision, 'ROUTED');
  assert.equal(unknown.substitutionRule, undefined);
  const override = resolveProjectRoute(scorerBase({ strategy: { ...strategyOf(weakSeat), projectTeam: [{ role: 'Builder', model: weakSeat, assignmentSource: 'override', decisionEvidence: RECORDED }] } }));
  assert.equal(override.decision, 'ROUTED');
  assert.notEqual(override.assignmentSource, 'policy-substitution', 'an explicit owner assignment is not re-scored away');
});

test('a seat approved without recorded qualifying evidence had no qualification to lose: it routes as before and the verdict is reported, never silent', () => {
  for (const strategy of [strategyOf(weakSeat), { ...strategyOf(weakSeat), projectTeam: [{ role: 'Builder', model: weakSeat, assignmentSource: 'recommended', decisionEvidence: { ...RECORDED, isProvisional: true } }] }]) {
    const route = resolveProjectRoute(scorerBase({ strategy }));
    assert.equal(route.decision, 'ROUTED', route.why);
    assert.equal(route.model.modelId, 'claude-sonnet-1-4');
    assert.equal(route.decisionClass, 'approved_composition');
    assert.equal(route.substitutionRule, undefined);
    assert.deepEqual(route.seatQualification, { state: 'not_qualified', code: 'below_role_floor', detail: route.qualificationEvidence.detail, qualifiedAtApproval: false });
    assert.equal(route.qualificationEvidence.evidenceKind, 'insufficient');
  }
});

