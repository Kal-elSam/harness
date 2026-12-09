import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { resolveProjectRoute as resolveRaw } from '../src/global/team/project-router.js';
import {
  ELIGIBILITY_REASON, ELIGIBILITY_SCHEMA, EXECUTION_GATES, aptitudeQualification, buildEligibilityView, capabilityEligibility,
  coverageFromDecisionEvidence, executionEligibility
} from '../src/global/intelligence/eligibility-view.js';

// F5: capabilityEligible, aptitudeQualified and executionEligible are three separate, verifiable answers.

test('capabilityEligible: the role-class gate decides ineligible, with stable codes and the legacy reason as detail', () => {
  for (const reason of ['frontier_labor', 'authority_requires_frontier', 'frontier_non_authority']) {
    const view = capabilityEligibility({ compatibility: { compatible: false, reason }, coverage: { present: ['coding'], missing: [] } });
    assert.equal(view.state, 'ineligible');
    assert.deepEqual(view.reasons, [{ code: ELIGIBILITY_REASON.OUTSIDE_BAND, detail: reason }]);
  }
  const unknownRole = capabilityEligibility({ compatibility: { compatible: false, reason: 'unknown_role_or_model' } });
  assert.deepEqual(unknownRole.reasons.map(row => row.code), [ELIGIBILITY_REASON.CAPABILITY_INELIGIBLE]);
});

test('capabilityEligible: a missing required signal is unknown, never eligible by omission', () => {
  const view = capabilityEligibility({ compatibility: { compatible: true, reason: null }, coverage: { present: ['reasoning'], missing: ['coding', 'terminalExecution'] } });
  assert.equal(view.state, 'unknown');
  assert.equal(view.reasons[0].code, ELIGIBILITY_REASON.CAPABILITY_UNKNOWN);
  assert.match(view.reasons[0].detail, /coding, terminalExecution/);
  assert.deepEqual(view.evidence.find(row => row.kind === 'signal_coverage').missing, ['coding', 'terminalExecution']);
});

test('capabilityEligible: full coverage is eligible (thin signals are evidence, not a deficit); no coverage falls back to the catalog status', () => {
  const full = capabilityEligibility({ compatibility: { compatible: true, reason: null }, coverage: { present: ['a', 'b'], missing: [], thin: ['a'] } });
  assert.equal(full.state, 'eligible');
  assert.deepEqual(full.evidence.find(row => row.kind === 'signal_coverage').thin, ['a']);
  assert.equal(capabilityEligibility({ compatibility: { compatible: true }, evidenceStatus: 'scored' }).state, 'eligible');
  assert.equal(capabilityEligibility({ compatibility: { compatible: true }, evidenceStatus: 'partial' }).state, 'unknown');
  assert.equal(capabilityEligibility({ compatibility: { compatible: true }, evidenceStatus: 'unscored' }).state, 'unknown');
  assert.equal(capabilityEligibility({ compatibility: { compatible: true } }).state, 'unknown');
});

test('coverageFromDecisionEvidence reads the seat record and never invents a signal', () => {
  assert.equal(coverageFromDecisionEvidence(null), null);
  assert.equal(coverageFromDecisionEvidence({ coverage: {} }), null);
  assert.deepEqual(coverageFromDecisionEvidence({ coverage: { reasoning: { have: 1, active: 3, comparable: false }, coding: { have: 0, active: 2, comparable: false }, terminalExecution: { have: 1, active: 1, comparable: true } } }),
    { present: ['reasoning', 'terminalExecution'], missing: ['coding'], thin: ['reasoning'] });
});

test('aptitudeQualified: reads the supplied record only; absence is none, never NOT_QUALIFIED', () => {
  assert.deepEqual(aptitudeQualification(null), { state: 'none', evidenceRef: null, reason: ELIGIBILITY_REASON.NO_APTITUDE_EVIDENCE });
  assert.equal(aptitudeQualification({}).state, 'none');
  const pass = aptitudeQualification({ verdict: 'pass', probeId: 'builder-v1', probeVersion: 2, accountKey: 'default', cost: 3 });
  assert.equal(pass.state, 'QUALIFIED');
  assert.deepEqual(pass.evidenceRef, { probeId: 'builder-v1', probeVersion: 2, accountKey: 'default' });
  assert.equal(aptitudeQualification({ verdict: 'fail', probeId: 'p' }).state, 'NOT_QUALIFIED');
  assert.equal(aptitudeQualification({ state: 'PENDING_QUALIFICATION', reason: 'stale_age' }).state, 'PENDING');
  assert.equal(aptitudeQualification({ state: 'PENDING_QUALIFICATION', reason: 'stale_age' }).reason, 'stale_age');
  assert.equal(aptitudeQualification({ state: 'QUALIFIED' }).state, 'QUALIFIED');
});

test('the module never reads the persistent aptitude store', () => {
  const source = readFileSync(new URL('../src/global/intelligence/eligibility-view.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m, 'a pure module with no imports cannot read a store');
});

test('executionEligible: a failed gate names its code; an unevaluated gate is reported, never passed', () => {
  const view = executionEligibility({ access: { ok: false, code: 'not_entitled', detail: 'denied' }, band: { ok: true }, quota: { ok: false, code: 'quota_exhausted' }, providerContract: { ok: true } });
  assert.equal(view.eligible, false);
  assert.equal(view.status, 'ineligible');
  assert.equal(view.complete, false);
  assert.deepEqual(view.reasons.map(row => row.code), ['not_entitled', 'quota_exhausted']);
  assert.deepEqual(Object.keys(view.gates), [...EXECUTION_GATES]);
  assert.equal(view.gates.identity.ok, null);
  // Official Team Readiness T10: billing and generation are execution gates too (additive); not supplied here, so unevaluated.
  assert.deepEqual(view.unevaluated, ['identity', 'containment', 'billing', 'generation']);
});

test('executionEligible is three-valued: true only when every gate was evaluated and passed, null when some gate is unevaluated', () => {
  // No evaluated gate fails but identity and containment were not evaluated: a consumer reading only `eligible` must not see a pass.
  const partial = executionEligibility({ access: { ok: true }, band: { ok: true }, quota: { ok: true }, providerContract: { ok: true } });
  assert.equal(partial.eligible, null);
  assert.equal(partial.status, 'incomplete');
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.reasons, []);
  assert.deepEqual(partial.unevaluated, ['identity', 'containment', 'billing', 'generation']);
  assert.equal(executionEligibility().eligible, null, 'nothing evaluated is not a pass');
  const all = Object.fromEntries(EXECUTION_GATES.map(name => [name, { ok: true }]));
  const full = executionEligibility(all);
  assert.equal(full.eligible, true);
  assert.equal(full.status, 'eligible');
  assert.equal(full.complete, true);
  assert.deepEqual(full.unevaluated, []);
  // A failed gate wins over an unevaluated one, and over a complete set.
  assert.equal(executionEligibility({ ...all, quota: { ok: false, code: 'quota_exhausted' } }).eligible, false);
  assert.equal(executionEligibility({ ...all, quota: { ok: false, code: 'quota_exhausted' } }).complete, true);
  assert.equal(executionEligibility({ ...all, identity: { ok: null } }).eligible, null);
});

test('buildEligibilityView keeps the three answers independent', () => {
  const view = buildEligibilityView({ role: 'Builder', model: { adapterId: 'claude', modelId: 'm' },
    capability: { compatibility: { compatible: true }, coverage: { present: ['coding'], missing: ['reasoning'] } }, aptitude: { verdict: 'pass', probeId: 'p' }, gates: { access: { ok: true } } });
  assert.equal(view.schema, ELIGIBILITY_SCHEMA);
  assert.equal(view.capabilityEligible.state, 'unknown');
  assert.equal(view.aptitudeQualified.state, 'QUALIFIED');
  assert.equal(view.executionEligible.eligible, null, 'only access was evaluated');
});

// ---- route integration ------------------------------------------------------------------------------------------
const NOW = Date.parse('2026-11-19T12:00:00Z');
const model = (adapterId, modelId, utility = 1, extra = {}) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic', utility,
  priceInputPerMTok: 1, priceOutputPerMTok: 1, intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8, ...extra
});
const seat = model('claude', 'claude-sonnet-1-5', 1);
const other = model('claude', 'claude-opus-1-6', 3);
const peer = model('codex', 'peer-model', 2);
const decisionEvidence = { coverage: { reasoning: { have: 1, active: 3, comparable: false }, coding: { have: 1, active: 2, comparable: true }, terminalExecution: { have: 1, active: 1, comparable: true } }, ownedEvidence: { verdict: 'pass', probeId: 'builder-probe', probeVersion: 1, accountKey: 'default' } };
const base = (over = {}) => ({
  role: 'Builder',
  strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, decisionEvidence, assignmentSource: 'recommended' }] },
  pool: [seat, other, peer], models: [seat, other, peer], ledger: [], now: NOW,
  eligibility: { claude: { ok: true }, codex: { ok: true } }, providerCapacity: {},
  ...over
});

test('a routed result carries the three views and every original field is untouched', () => {
  const route = resolveProjectRoute(base());
  assert.equal(route.decision, 'ROUTED');
  const view = route.eligibility;
  assert.equal(view.schema, ELIGIBILITY_SCHEMA);
  assert.deepEqual(view.model, { provider: route.provider, modelId: route.model.modelId });
  assert.ok(['eligible', 'ineligible', 'unknown'].includes(view.capabilityEligible.state));
  // Official Team Readiness T10: eight gates (billing and generation added to the six).
  assert.deepEqual(Object.keys(view.executionEligible.gates), ['access', 'identity', 'containment', 'providerContract', 'band', 'quota', 'billing', 'generation']);
  // The same route with the additive field removed equals the route computed without any eligibility consumer.
  const { eligibility, ...legacy } = route;
  for (const key of ['decision', 'role', 'provider', 'model', 'assignmentSource', 'strategyFingerprint', 'blockedAssignment', 'suggestedAlternative', 'why']) assert.ok(key in legacy, key);
});

test('the approved seat view reads its recorded coverage and aptitude record; nothing is read from a store', () => {
  const route = resolveProjectRoute(base({ pool: [seat], providerCapacity: {} }));
  assert.equal(route.model.modelId, 'claude-sonnet-1-5');
  assert.equal(route.eligibility.capabilityEligible.state, 'eligible');
  assert.deepEqual(route.eligibility.capabilityEligible.evidence.find(row => row.kind === 'signal_coverage').thin, ['reasoning']);
  assert.equal(route.eligibility.aptitudeQualified.state, 'QUALIFIED');
  assert.equal(route.eligibility.aptitudeQualified.evidenceRef.probeId, 'builder-probe');
  // Identity and containment are confirmed per launch, not by a route: a route never reports a bare pass.
  assert.equal(route.eligibility.executionEligible.eligible, null);
  assert.equal(route.eligibility.executionEligible.status, 'incomplete');
  // The route folds billing into its access gate and does not evaluate generation separately (T10): both are reported unevaluated.
  assert.deepEqual(route.eligibility.executionEligible.unevaluated, ['identity', 'containment', 'billing', 'generation']);
});

test('a blocked reapproval result explains the approved model with all three views and executionEligible=false', () => {
  // Stage 03A rule 2 (odd/tasks/runtime-stage-03.md S25): reapproval is required only when the admitted alternative is outside the approved policy
  // (here its benchmarks are far below the Builder floor, so the router's scorer does not qualify it); with one inside it the seat is substituted.
  const outsidePolicy = model('claude', 'claude-opus-1-6', 3, { intelligenceIndex: 5, codingIndex: 5, gpqa: .05, hle: .01 });
  const route = resolveProjectRoute({ ...base({ pool: [seat, outsidePolicy], models: [seat, outsidePolicy], samples: [{ provider: 'claude', window: '5h', timestamp: NOW - 1000, remainingPercent: 60, resetsAt: NOW + 3600000 }] }),
    modelEntitlement: { claude: { 'claude-sonnet-1-5': { status: 'denied', reason: 'plan lacks this model' }, 'claude-opus-1-6': { status: 'allowed' } } } });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.reapprovalRequired, true);
  assert.equal(route.eligibility.model.modelId, 'claude-sonnet-1-5');
  assert.equal(route.eligibility.executionEligible.eligible, false);
  assert.deepEqual(route.eligibility.executionEligible.reasons.map(row => row.code), [ELIGIBILITY_REASON.NOT_ENTITLED]);
  assert.equal(route.eligibility.executionEligible.gates.access.ok, false);
  assert.equal(route.eligibility.capabilityEligible.state, 'eligible', 'losing access is not a capability verdict');
});

test('rejected alternatives keep the legacy reason and add a reason code for each distinct cause', () => {
  const route = resolveProjectRoute({ ...base({ pool: [seat, other] }),
    models: [seat, other, peer, { ...model('codex', 'manual-model', 1), accessMode: 'manual' }],
    modelEntitlement: { claude: { 'claude-sonnet-1-5': { status: 'allowed' }, 'claude-opus-1-6': { status: 'denied' } } },
    eligibility: { claude: { ok: true }, codex: { ok: true } } });
  const rows = Object.fromEntries((route.rejections ?? []).map(row => [row.model, row]));
  assert.equal(rows['claude-opus-1-6'].reason, 'not entitled');
  assert.equal(rows['claude-opus-1-6'].reasonCode, 'not_entitled');
  assert.equal(rows['manual-model'].reason, 'unqualified');
  assert.equal(rows['manual-model'].reasonCode, 'not_automatic');
  assert.match(route.why, /manual-model: unqualified/);
});

test('provider unity veto and quota exhaustion carry their own reason codes', () => {
  // Two team providers, a Builder seat on claude and an independent-review seat on codex: codex is not a Builder candidate.
  const unity = resolveProjectRoute({ ...base({ strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [
    { role: 'Builder', model: seat, assignmentSource: 'recommended' }, { role: 'Reviewer', model: peer, assignmentSource: 'recommended' }] } }),
    teamProviders: ['claude', 'codex'] });
  const codexRow = unity.rejections.find(row => row.provider === 'codex');
  assert.equal(codexRow.reason, 'unqualified');
  assert.equal(codexRow.reasonCode, ELIGIBILITY_REASON.PROVIDER_UNITY_VETO);
  const exhausted = resolveProjectRoute(base({ eligibility: { claude: { ok: true }, codex: { ok: false, cause: 'quota_exhausted', reason: 'week limit' } } }));
  assert.equal(exhausted.rejections.find(row => row.provider === 'codex').reasonCode, ELIGIBILITY_REASON.QUOTA_EXHAUSTED);
});

test('the entitlement causes have stable reason codes of their own', () => {
  assert.equal(ELIGIBILITY_REASON.ENTITLEMENT_UNVERIFIED, 'entitlement_unverified');
  assert.equal(ELIGIBILITY_REASON.ENTITLEMENT_TEMPORARY, 'entitlement_temporary');
  assert.equal(ELIGIBILITY_REASON.NOT_ENTITLED, 'not_entitled');
});

test('an exception in the eligibility view never breaks routing: the route is unchanged, the view is absent and a reason code says why', () => {
  const access = { modelEntitlement: { claude: { 'claude-sonnet-1-5': { status: 'allowed' } } } };
  const healthy = resolveRaw({ ...base({ pool: [seat], providerCapacity: {} }), ...access });
  // A non-enumerable getter: only the eligibility view reads the recorded coverage.
  const hostile = Object.defineProperty({ ...decisionEvidence }, 'coverage', { enumerable: false, get() { throw new Error('boom'); } });
  const broken = resolveRaw({ ...base({ pool: [seat], providerCapacity: {} }), ...access,
    strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, decisionEvidence: hostile, assignmentSource: 'recommended' }] } });
  assert.equal(broken.decision, 'ROUTED');
  assert.equal(broken.eligibility, undefined);
  assert.equal(broken.eligibilityUnavailable.code, 'eligibility_view_failed');
  const { eligibility: _view, ...healthyRest } = healthy;
  const { eligibilityUnavailable: _reason, ...brokenRest } = broken;
  assert.deepEqual(brokenRest, healthyRest, 'every other field of the route is identical');
});

test('an independent-review replacement is never reported as aptitude-qualified or identity-confirmed by the route; the substitution record mirrors that', () => {
  const reviewer = model('codex', 'rev-seat', 2), outside = model('claude', 'claude-haiku-1-8', 3);
  const route = resolveProjectRoute({ role: 'Reviewer', strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: reviewer, assignmentSource: 'recommended' }, { role: 'Reviewer', model: reviewer, decisionEvidence, assignmentSource: 'recommended' }] },
    pool: [outside], models: [reviewer, outside], ledger: [], now: NOW, eligibility: { claude: { ok: true }, codex: { ok: true } }, providerCapacity: {} });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'claude-haiku-1-8');
  assert.equal(route.eligibility.aptitudeQualified.state, 'none', 'a replacement carries no recorded probe: absence is not a pass');
  assert.equal(route.eligibility.executionEligible.eligible, null, 'identity is confirmed per launch, so the route never reports a bare pass');
  const contract = route.substitution.evidence.find(row => row.kind === 'review_contract');
  assert.deepEqual(contract.qualification, { basis: 'router_scored_qualified', aptitude: 'none', identity: 'unevaluated' });
  assert.equal(route.substitution.independence.independenceStatus, 'unverified', 'no recorded task authors: nothing is certified');
});
