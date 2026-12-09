import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { appendLaunchRecord, appendOutcomeRecord } from '../src/global/team/launch-ledger.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { seedClaudeAccess } from './helpers/claude-access.js';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { resolveProjectRoute as resolveRaw } from '../src/global/team/project-router.js';
import { ROUTE_SUBSTITUTION_SCHEMA, ROUTE_SUBSTITUTION_CAUSES, DECISION_CLASS, ROUTE_SUBSTITUTION_REASON_CODES, ROUTE_SUBSTITUTION_POLICY_IDS, sanitizeRouteSubstitution, withRouteSubstitution } from '../src/global/team/route-substitution.js';
import { attachRouteSubstitution } from '../src/global/team/project-router.js';
import { buildRoutingTrace } from '../src/global/team/routing-trace.js';
import { createConversationService } from '../src/global/team/service.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';

// kairo.route-substitution/v1: every per-task replacement of the approved model carries one structured record, and the route
// says which of the three decision classes it is. A per-task replacement never changes the approved team.
const NOW = Date.parse('2026-11-19T12:00:00Z');
const model = (adapterId, modelId, price = 3, score = 100, extra = {}) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic', utility: 1,
  // The benchmark values (gpqa, hle) the scorer needs to qualify the row; the score still sets the indices (03B: an approved seat is not a qualified model).
  ...EVIDENCE.qualified, intelligenceIndex: score, codingIndex: score, agenticIndex: score, priceInputPerMTok: price, priceOutputPerMTok: price, ...extra
});
const strategyOf = (rows, extra = {}) => ({ status: 'active', profileFingerprint: 'fp', projectTeam: rows.map(([role, m, more = {}]) => ({ role, model: m, assignmentSource: 'recommended', ...more })), ...extra });
const key = m => `${m.provider ?? m.adapterId}/${m.modelId}`;

// ---- independent review ----
const codexBuilder = model('codex', 'sol', 3), codexReviewer = model('codex', 'terra', 4);
const claudePeer = model('claude', 'sonnet', 3), claudeOther = model('claude', 'haiku', 1);
const reviewStrategy = strategyOf([['Builder', codexBuilder], ['Reviewer', codexReviewer]]);
const reviewArgs = (over = {}) => ({
  role: 'Reviewer', strategy: reviewStrategy, eligibility: { codex: { ok: true }, claude: { ok: true } }, now: NOW, ledger: [],
  pool: [claudePeer], models: [codexBuilder, codexReviewer, claudePeer], ...over
});

test('exports the schema, the closed cause list and the three decision classes', () => {
  assert.equal(ROUTE_SUBSTITUTION_SCHEMA, 'kairo.route-substitution/v1');
  // Stage 02 S4 adds the two compatible substitutions inside the approved policy: a successor with its own evidence, and a kept current assignment.
  assert.deepEqual([...ROUTE_SUBSTITUTION_CAUSES], ['independent_review', 'tier_band', 'distribution_rotation', 'availability_fallback', 'quota_reroute', 'admission', 'quota_phase', 'manual_pick', 'model_cap',
    'generation_succession', 'assignment_hysteresis', 'policy_substitution']);
  assert.deepEqual({ ...DECISION_CLASS }, { APPROVED: 'approved_composition', TASK_DYNAMIC: 'task_dynamic_selection', STRUCTURAL: 'structural_change_requires_reapproval' });
});

test('independent review: an eligible, qualified peer outside the Builder provider is recorded as a per-task substitution', () => {
  const route = resolveProjectRoute(reviewArgs());
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'claude');
  assert.equal(route.assignmentSource, 'independent-review');
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  const sub = route.substitution;
  assert.equal(sub.schema, 'kairo.route-substitution/v1');
  assert.deepEqual(sub.approvedModel, { provider: 'codex', modelId: 'terra' });
  assert.deepEqual(sub.selectedModel, { provider: 'claude', modelId: 'sonnet' });
  assert.equal(sub.cause, 'independent_review');
  assert.equal(sub.class, 'task_dynamic');
  assert.equal(sub.reasonCode, 'independence_veto');
  assert.equal(sub.enablingPolicy.id, 'independent-review-contract');
  assert.equal(typeof sub.enablingPolicy.summary, 'string');
  assert.deepEqual(sub.scope, { kind: 'this_task', persisted: false });
  assert.ok(Array.isArray(sub.evidence) && sub.evidence.length > 0);
  assert.ok(sub.evidence.some(row => row.kind === 'builder_providers' && row.providers.includes('codex')));
  assert.match(route.why, /sonnet replaces the approved terra for this task/);
  assert.equal(route.reapprovalRequired, undefined, 'a per-task replacement never reopens the approved team');
});

test('independent review: the first eligible peer is used when an earlier pool member is not entitled', () => {
  const route = resolveProjectRoute(reviewArgs({ pool: [claudePeer, claudeOther], models: [codexBuilder, codexReviewer, claudePeer, claudeOther],
    modelEntitlement: { claude: { sonnet: { status: 'denied', reason: 'plan lacks this model' }, haiku: { status: 'allowed' } } } }));
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'haiku');
  assert.equal(route.substitution.cause, 'independent_review');
  assert.equal(key(route.substitution.selectedModel), 'claude/haiku');
});

test('independent review: a peer that is not entitled blocks the review with a remedy and substitutes nothing', () => {
  const route = resolveProjectRoute(reviewArgs({ modelEntitlement: { claude: { sonnet: { status: 'denied', reason: 'plan lacks this model' } } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.model, null);
  assert.equal(route.provider, null);
  assert.equal(route.blockedReason, 'no_independent_reviewer');
  assert.equal(route.reapprovalRequired, false, 'a missing reviewer is not a team change');
  assert.match(route.remedy, /no qualified reviewer outside the Builder provider is eligible/);
  assert.match(route.remedy, /verify access or qualify a reviewer on another provider/);
  assert.match(route.why, /blocked/i);
  assert.equal(route.substitution, undefined);
  assert.equal(route.suggestedAlternative, null);
  assert.equal(route.approvedModel.modelId, 'terra');
});

test('independent review: only Builder-provider models exist, so the review is blocked', () => {
  const route = resolveProjectRoute(reviewArgs({ pool: [codexBuilder, codexReviewer], models: [codexBuilder, codexReviewer] }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.blockedReason, 'no_independent_reviewer');
  assert.equal(route.reapprovalRequired, false);
  assert.match(route.remedy, /review-requiring flow is blocked/);
  assert.equal(route.substitution, undefined);
});

test('independent review: an ineligible peer provider blocks the review rather than using the Builder provider', () => {
  const route = resolveProjectRoute(reviewArgs({ eligibility: { codex: { ok: true }, claude: { ok: false, cause: 'cli_missing', reason: 'no cli' } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.blockedReason, 'no_independent_reviewer');
  assert.notEqual(route.provider, 'codex');
});

test('independent review: a Reviewer already outside the Builder provider keeps the approved model with no substitution', () => {
  const route = resolveProjectRoute(reviewArgs({ strategy: strategyOf([['Builder', codexBuilder], ['Reviewer', claudePeer]]) }));
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'sonnet');
  assert.equal(route.substitution, undefined);
  assert.equal(route.decisionClass, 'approved_composition');
});

// ---- admission-off pool yield (tier-band), admission fallbacks and quota ----
const evidence = { codingIndex: 80, gpqa: 0.8, hle: 0.8 };
const seat = model('claude', 'claude-sonnet-1-5', 1, 50, evidence), better = model('claude', 'claude-opus-1-6', 1, 50, { ...evidence, utility: 3 }), peer = model('codex', 'peer-model', 1, 50, { ...evidence, utility: 2 });
const windows = remaining => [{ kind: '5h', remainingPercent: remaining, resetsAt: NOW + 3600000 }, { kind: 'weekly', remainingPercent: 80, resetsAt: NOW + 5 * 86400000 }];
const base = (over = {}) => ({
  role: 'Builder', strategy: strategyOf([['Builder', seat]]), pool: [better, peer], models: [seat, better, peer], ledger: [], now: NOW,
  eligibility: { claude: { ok: true }, codex: { ok: true } },
  providerCapacity: { claude: { quotaRemainingPercent: 60, quotaWindows: windows(60) }, codex: { quotaRemainingPercent: 60, quotaWindows: windows(60) } },
  samples: [], ...over
});

test('an approved model that stays in use carries no substitution and says approved_composition', () => {
  const route = resolveProjectRoute(base({ pool: [seat, better], providerCapacity: {} }));
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'claude-sonnet-1-5');
  assert.equal(route.substitution, undefined);
  assert.equal(route.decisionClass, 'approved_composition');
});

test('tier-band: the approved model outside the supplied band yields to a pool member with the band policy and price bands recorded', () => {
  const route = resolveProjectRoute(base());
  assert.equal(route.assignmentSource, 'tier-band');
  const sub = route.substitution;
  assert.equal(sub.cause, 'tier_band');
  assert.equal(sub.enablingPolicy.id, 'tier-band-efficiency');
  assert.equal(sub.decisionClass, undefined);
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  assert.equal(sub.approvedModel.modelId, 'claude-sonnet-1-5');
  assert.equal(sub.selectedModel.modelId, route.model.modelId);
  const band = sub.evidence.find(row => row.kind === 'price_band');
  assert.ok(band && 'approved' in band && 'selected' in band, 'the price band of both models is recorded');
  // The router scored this replacement through the qualified set; the quality structure says so (no hard-coded quality_floor row).
  assert.deepEqual(sub.quality, { basis: 'router_scored_qualified', met: true });
  assert.deepEqual(sub.scope, { kind: 'this_task', persisted: false });
});

test('tier-band: a pool member that is not entitled never replaces the approved model', () => {
  const route = resolveProjectRoute(base({ pool: [better], modelEntitlement: { claude: { 'claude-opus-1-6': { status: 'denied' }, 'claude-sonnet-1-5': { status: 'allowed' } } } }));
  assert.equal(route.model.modelId, 'claude-sonnet-1-5');
  assert.equal(route.substitution, undefined);
  assert.equal(route.decisionClass, 'approved_composition');
});

test('availability fallback records the unavailable approved model, the cause and the policy', () => {
  const route = resolveProjectRoute(base({ pool: undefined, eligibility: { claude: { ok: false, cause: 'cli_missing', reason: 'no cli' }, codex: { ok: true } } }));
  assert.equal(route.assignmentSource, 'availability-fallback');
  const sub = route.substitution;
  assert.equal(sub.cause, 'availability_fallback');
  assert.equal(sub.enablingPolicy.id, 'availability-fallback');
  assert.equal(key(sub.approvedModel), 'claude/claude-sonnet-1-5');
  assert.equal(key(sub.selectedModel), `${route.provider}/${route.model.modelId}`);
  assert.ok(sub.evidence.some(row => row.kind === 'approved_unavailable' && /no cli/.test(row.detail)));
  assert.equal(route.decisionClass, 'task_dynamic_selection');
});

test('availability fallback after a temporary entitlement limit carries the retry hint', () => {
  const route = resolveProjectRoute(base({ pool: undefined, modelEntitlement: { claude: { 'claude-sonnet-1-5': { status: 'unverified', limit: 'temporary', retryAfterMs: 60000, reason: 'rate limited' }, 'claude-opus-1-6': { status: 'allowed' } } } }));
  assert.equal(route.assignmentSource, 'availability-fallback');
  assert.equal(route.substitution.cause, 'availability_fallback');
  assert.equal(route.substitution.scope.retryAfterMs, 60000);
  assert.equal(route.substitution.scope.persisted, false);
});

test('quota reroute records the pressured approved provider and the observed windows', () => {
  const route = resolveProjectRoute(base({ pool: undefined, providerCapacity: { claude: { quotaRemainingPercent: 0, quotaWindows: windows(0) }, codex: { quotaRemainingPercent: 60, quotaWindows: windows(60) } } }));
  assert.equal(route.assignmentSource, 'quota-reroute');
  const sub = route.substitution;
  assert.equal(sub.cause, 'quota_reroute');
  assert.equal(sub.enablingPolicy.id, 'quota-reroute');
  assert.equal(key(sub.approvedModel), 'claude/claude-sonnet-1-5');
  const quota = sub.evidence.find(row => row.kind === 'quota_windows');
  assert.ok(quota.providers.claude.quotaWindows.length > 0);
});

const admissionBase = over => base({ samples: [{ provider: 'claude', window: '5h', timestamp: NOW - 1000, remainingPercent: 0, resetsAt: NOW + 3600000 }], ...over });

test('a temporary admission reroute is recorded as a per-task quota substitution, never as a team change', () => {
  const route = resolveProjectRoute(admissionBase({ providerCapacity: { claude: { quotaRemainingPercent: 0, quotaWindows: windows(0) }, codex: { quotaRemainingPercent: 60, quotaWindows: windows(60) } } }));
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.assignmentSource, 'admission');
  assert.equal(route.substitution.cause, 'quota_reroute');
  assert.equal(route.substitution.reasonCode, 'quota_exhausted');
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  assert.equal(route.reapprovalRequired, undefined);
  assert.match(route.why, /replaces the approved claude-sonnet-1-5 for this task/);
});

test('a lasting loss of the approved model is a structural change that requires reapproval and substitutes nothing', () => {
  // Stage 03A rule 2 (odd/tasks/runtime-stage-03.md S25): a lasting loss needs reapproval only when the admitted alternative is outside the approved
  // policy (no evidence of its own for the role: benchmarks far below the Builder floor); one inside it is substituted (rule 1).
  const outsidePolicy = model('claude', 'claude-opus-1-6', 1, 5, { codingIndex: 5, gpqa: .05, hle: .01, utility: 3 });
  const route = resolveProjectRoute(admissionBase({ pool: [outsidePolicy], models: [seat, outsidePolicy], providerCapacity: {}, samples: [{ provider: 'claude', window: '5h', timestamp: NOW - 1000, remainingPercent: 60, resetsAt: NOW + 3600000 }],
    modelEntitlement: { claude: { 'claude-sonnet-1-5': { status: 'denied', reason: 'plan lacks this model' }, 'claude-opus-1-6': { status: 'allowed' } } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.reapprovalRequired, true);
  assert.equal(route.decisionClass, 'structural_change_requires_reapproval');
  assert.equal(route.substitution, undefined);
});

test('routes with no approved seat carry neither a substitution nor a decision class', () => {
  const route = resolveRaw(base({ role: 'Explorer', strategy: strategyOf([['Explorer', null]]) }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.substitution, undefined);
  assert.equal(route.decisionClass, undefined);
});

// ---- distribution rotation ----
const alphaA = model('alpha', 'a-one', 3, 50), alphaB = model('alpha', 'a-two', 3, 50), betaA = model('beta', 'b-one', 3, 50);
const rotation = (over = {}, ledger = []) => resolveRaw({
  role: 'Builder', strategy: strategyOf([['Builder', alphaA]]), pool: [alphaA, alphaB, betaA], models: [alphaA, alphaB, betaA], priceCatalog: [alphaA, alphaB, betaA],
  eligibility: { alpha: { ok: true }, beta: { ok: true } }, providerCapacity: { alpha: { quotaRemainingPercent: 60 }, beta: { quotaRemainingPercent: 60 } },
  teamProviders: ['alpha', 'beta'],
  roleCapabilities: { Builder: { required: ['reasoning'] } }, ledger, now: NOW, ...over
});

test('distribution rotation records capacity rotation, the candidates and the observed quota', () => {
  const ledger = Array.from({ length: 10 }, () => ({ adapterId: 'alpha', modelId: 'a-one', status: 'completed', at: NOW - 1000 }));
  const route = rotation({}, ledger);
  assert.equal(route.assignmentSource, 'distribution');
  assert.notEqual(route.model.modelId, 'a-one');
  const sub = route.substitution;
  assert.equal(sub.cause, 'distribution_rotation');
  assert.equal(sub.enablingPolicy.id, 'capacity-rotation');
  assert.match(sub.enablingPolicy.summary, /capacity rotation/);
  assert.equal(key(sub.approvedModel), 'alpha/a-one');
  assert.equal(key(sub.selectedModel), `${route.provider}/${route.model.modelId}`);
  const candidates = sub.evidence.find(row => row.kind === 'rotation_candidates');
  assert.ok(candidates.candidates.includes('alpha/a-one') && candidates.candidates.includes(key(sub.selectedModel)));
  assert.ok(sub.evidence.find(row => row.kind === 'quota_windows').providers.alpha);
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  assert.match(route.why, /replaces the approved a-one for this task \(distribution\)/);
});

test('distribution rotation that lands on the approved model records no substitution', () => {
  const ledger = Array.from({ length: 10 }, () => ({ adapterId: 'beta', modelId: 'b-one', status: 'completed', at: NOW - 1000 }));
  const route = rotation({}, ledger);
  assert.equal(route.model.modelId, 'a-one');
  assert.equal(route.substitution, undefined);
  assert.equal(route.decisionClass, 'approved_composition');
});

test('distribution never rotates to an ineligible, unentitled or exhausted candidate', () => {
  const ledger = Array.from({ length: 30 }, () => ({ adapterId: 'alpha', modelId: 'a-one', status: 'completed', at: NOW - 1000 }));
  const picks = new Set();
  for (const over of [
    { eligibility: { alpha: { ok: true }, beta: { ok: false, cause: 'cli_missing', reason: 'no cli' } } },
    { eligibility: { alpha: { ok: true }, beta: { ok: false, cause: 'quota_exhausted', reason: 'limit' } } },
  ]) {
    const route = rotation(over, ledger);
    assert.notEqual(route.provider, 'beta', JSON.stringify(over));
    picks.add(key(route.substitution?.selectedModel ?? { provider: route.provider, modelId: route.model.modelId }));
  }
  assert.ok([...picks].every(row => row.startsWith('alpha/')));
});

// ---- owner decision follow-ups: truthful quality, redaction, independence, isolation, phase/manual, unavailable reviewer, wiring ----
const assertQuality = (sub, expected) => {
  assert.ok(['caller_pool_qualified', 'router_scored_qualified', 'not_checked'].includes(sub.quality?.basis), JSON.stringify(sub.quality));
  assert.ok(sub.quality.met === true || sub.quality.met === null, 'met is true only where the router scored it, otherwise unknown (null)');
  assert.equal(sub.quality.met === true, sub.quality.basis === 'router_scored_qualified', 'met true requires the router to have scored the replacement');
  assert.equal(sub.evidence.some(row => row.kind === 'quality_floor'), false, 'no hard-coded quality_floor evidence row remains');
  if (expected) assert.deepEqual(sub.quality, expected);
};

test('quality: a pool member the router never scored is caller_pool_qualified with met null, never a claimed pass', () => {
  const weak = model('claude', 'claude-haiku-1-7', 1, 1, { codingIndex: 1, gpqa: 0.01, hle: 0.01 });
  const route = resolveProjectRoute(base({ pool: [weak], models: [seat, weak], providerCapacity: {} }));
  assert.equal(route.model.modelId, 'claude-haiku-1-7');
  assert.equal(route.assignmentSource, 'tier-band');
  assertQuality(route.substitution, { basis: 'caller_pool_qualified', met: null });
});

test('quality: a replacement the router scored through the qualified set is router_scored_qualified with met true', () => {
  const route = resolveProjectRoute(base());
  assert.equal(route.substitution.cause, 'tier_band');
  assertQuality(route.substitution, { basis: 'router_scored_qualified', met: true });
  assert.doesNotMatch(route.substitution.enablingPolicy.summary, /quality floor stays met/);
});

test('quality: every cause carries a truthful quality structure', () => {
  const subs = [
    resolveProjectRoute(reviewArgs()).substitution,
    resolveProjectRoute(base({ pool: undefined, eligibility: { claude: { ok: false, cause: 'cli_missing', reason: 'no cli' }, codex: { ok: true } } })).substitution,
    resolveProjectRoute(base({ pool: undefined, providerCapacity: { claude: { quotaRemainingPercent: 0, quotaWindows: windows(0) }, codex: { quotaRemainingPercent: 60, quotaWindows: windows(60) } } })).substitution,
  ];
  for (const sub of subs) { assert.ok(sub, 'a substitution was recorded'); assertQuality(sub); }
});

// ---- sanitizer: enumerations, shapes, redaction, identity ----
const SECRET = 'Bearer sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const BARE_KEY = 'sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const record = (over = {}) => ({
  schema: ROUTE_SUBSTITUTION_SCHEMA, approvedModel: { provider: 'codex', modelId: 'terra' }, selectedModel: { provider: 'claude', modelId: 'claude-sonnet-5-5' },
  cause: 'independent_review', class: 'task_dynamic', enablingPolicy: { id: 'independent-review-contract', summary: 'x' }, scope: { kind: 'this_task', persisted: false },
  reasonCode: 'independence_veto', ...over
});

test('sanitizer: an unknown reasonCode or policy id is replaced by the fixed unrecognized marker, never persisted verbatim', () => {
  const clean = sanitizeRouteSubstitution(record({ reasonCode: SECRET, enablingPolicy: { id: SECRET } }));
  assert.equal(clean.reasonCode, 'unrecognized');
  assert.equal(clean.enablingPolicy.id, 'unrecognized');
  assert.doesNotMatch(JSON.stringify(clean), /sk-ant|Bearer/);
  for (const code of ROUTE_SUBSTITUTION_REASON_CODES) assert.equal(sanitizeRouteSubstitution(record({ reasonCode: code })).reasonCode, code);
  for (const id of ROUTE_SUBSTITUTION_POLICY_IDS) assert.equal(sanitizeRouteSubstitution(record({ enablingPolicy: { id } })).enablingPolicy.id, id);
  assert.equal(sanitizeRouteSubstitution(record({ reasonCode: undefined })).reasonCode, null);
});

test('sanitizer: a provider or model id that is not a plain identifier drops the whole record', () => {
  const bad = [
    { selectedModel: { provider: SECRET, modelId: 'claude-sonnet-5-5' } },
    { selectedModel: { provider: BARE_KEY, modelId: 'claude-sonnet-5-5' } },
    { selectedModel: { provider: 'claude', modelId: SECRET } },
    { selectedModel: { provider: 'claude', modelId: BARE_KEY } },
    { approvedModel: { provider: 'codex', modelId: `${'a'.repeat(129)}` } },
    { approvedModel: { provider: 'Codex!', modelId: 'terra' } },
    { approvedModel: { provider: 'codex', modelId: 'te rra' } },
  ];
  for (const over of bad) assert.equal(sanitizeRouteSubstitution(record(over)), null, JSON.stringify(over));
  const ok = sanitizeRouteSubstitution(record({ selectedModel: { provider: 'opencode-go', modelId: 'opencode-go/glm-4.6:free' } }));
  assert.deepEqual(ok.selectedModel, { provider: 'opencode-go', modelId: 'opencode-go/glm-4.6:free' });
});

test('sanitizer: a trace row never carries a secret-like substitution payload', () => {
  const row = buildRoutingTrace({ source: 'hook', routingDecision: { kind: 'valid' }, selectedProvider: 'claude', selectedModel: 'claude-sonnet-5-5',
    effectiveLaunch: { provider: 'claude', model: 'claude-sonnet-5-5', evidence: 'requested' }, routeSubstitution: record({ reasonCode: SECRET, enablingPolicy: { id: SECRET } }) }, NOW);
  assert.equal(row.routeSubstitution.reasonCode, 'unrecognized');
  assert.doesNotMatch(JSON.stringify(row), /sk-ant|Bearer/);
  const dropped = buildRoutingTrace({ source: 'hook', routingDecision: { kind: 'valid' }, selectedProvider: 'claude', selectedModel: 'claude-sonnet-5-5',
    effectiveLaunch: { provider: 'claude', model: 'claude-sonnet-5-5', evidence: 'requested' }, routeSubstitution: record({ selectedModel: { provider: 'claude', modelId: BARE_KEY } }) }, NOW);
  assert.equal('routeSubstitution' in dropped, false);
});

test('sanitizer: a substitution whose approved model equals the selected model is not a substitution and is dropped whole', () => {
  const same = { provider: 'claude', modelId: 'claude-sonnet-5-5' };
  assert.equal(sanitizeRouteSubstitution(record({ approvedModel: same, selectedModel: { ...same } })), null);
  assert.notEqual(sanitizeRouteSubstitution(record({ approvedModel: { provider: 'codex', modelId: 'claude-sonnet-5-5' }, selectedModel: same })), null, 'the same model id on another provider is a different model');
});

// ---- independent review: label and truthfulness ----
const taskReviewArgs = (over = {}) => ({
  role: 'Reviewer', strategy: strategyOf([['Builder', codexBuilder], ['Reviewer', claudePeer]]), eligibility: { codex: { ok: true }, claude: { ok: true } }, now: NOW, ledger: [],
  pool: [codexReviewer], models: [codexBuilder, codexReviewer, claudePeer], excludedProviders: ['claude'], admissionActive: true, ...over
});
const reviewContract = sub => sub.evidence.find(row => row.kind === 'review_contract');

test('independent review: a task-exclusion replacement is labelled independent-review, not tier-band', () => {
  const route = resolveProjectRoute(taskReviewArgs());
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.assignmentSource, 'independent-review');
  assert.equal(route.substitution.cause, 'independent_review');
  assert.match(route.why, /replaces the approved sonnet for this task \(independent-review\)/);
  assert.doesNotMatch(route.why, /\(tier-band\)/);
});

test('independent review: a reviewer on a Builder provider that did not write for the task is task-independent but not team-independent (allowed, never conflated)', () => {
  const route = resolveProjectRoute(taskReviewArgs());
  assert.equal(route.provider, 'codex', 'the task exclusion alone moved the reviewer off claude, onto the team Builder provider that did not write for the task');
  const contract = reviewContract(route.substitution);
  assert.deepEqual([contract.taskIndependent, contract.teamIndependent, contract.independenceStatus, contract.independenceBasis], [true, false, 'verified', 'task_authors_recorded']);
  assert.equal(contract.independent, false, 'legacy field: independent === certified; authorship is verified but aptitude and identity are unevaluated, so nothing is certified');
  assert.deepEqual(contract.certification, { certified: false, certificationBasis: 'aptitude_unevaluated' });
  assert.equal(contract.independentOfTaskAuthors, true);
  assert.equal(contract.outsideBuilderProviders, false, 'legacy alias of teamIndependent');
  assert.equal('qualified' in contract, false, 'no hard-coded qualified flag');
  assert.match(contract.note, /not team-independent/);
  assert.equal(route.substitution.evidence.find(row => row.kind === 'builder_providers').mode, 'task_exclusion');
  assert.equal(route.independence, undefined, 'the route-level label is never set under the active contract');
  assert.doesNotMatch(route.substitution.enablingPolicy.summary, /outside every Builder provider\.?$/);
});

test('independent review: a replacement outside every Builder provider and every task author is recorded as independent', () => {
  const gem = model('gemini', 'gem-one', 3);
  const route = resolveProjectRoute(taskReviewArgs({ teamProviders: ['codex', 'claude', 'gemini'], pool: [codexReviewer, gem], models: [codexBuilder, codexReviewer, claudePeer, gem], eligibility: { codex: { ok: true }, claude: { ok: true }, gemini: { ok: true } } }));
  assert.equal(route.provider, 'gemini');
  assert.equal(route.assignmentSource, 'independent-review');
  const contract = reviewContract(route.substitution);
  assert.deepEqual([contract.independent, contract.independentOfTaskAuthors, contract.outsideBuilderProviders], [false, true, true], 'independent is certification: unevaluated aptitude and identity keep it false');
});

test('independent review: the veto path is team-independent only; with no recorded task authors it certifies no independent review', () => {
  const route = resolveProjectRoute(reviewArgs());
  const contract = reviewContract(route.substitution);
  assert.deepEqual([contract.teamIndependent, contract.outsideBuilderProviders], [true, true]);
  assert.deepEqual([contract.taskIndependent, contract.independenceStatus, contract.independenceBasis, contract.independent], [null, 'unverified', 'task_authors_unknown', false]);
  assert.equal(route.independence, 'independent', 'legacy team-level label of the contract-inactive Builder-provider veto: it states team independence only');
});

test('independent review: a tier-band yield that also applied is recorded next to the independence cause', () => {
  const route = withRouteSubstitution({ decision: 'ROUTED', role: 'Reviewer', provider: 'codex', model: codexBuilder, assignmentSource: 'tier-band', why: 'x' },
    { approvedModel: claudePeer, trace: { substitutionCause: 'independent_review', bandYield: true, independenceEvidence: { mode: 'task_exclusion', builderProviders: ['claude'], excludedProviders: ['claude'] } } });
  assert.equal(route.substitution.cause, 'independent_review');
  assert.ok(route.substitution.evidence.some(row => row.kind === 'also_applied' && row.causes.includes('tier_band')));
});

// ---- failure isolation ----
test('a failure while building the substitution record leaves the route unchanged and says why', () => {
  const route = { decision: 'ROUTED', role: 'Builder', provider: 'claude', model: seat, assignmentSource: 'tier-band', why: 'keep' };
  const out = attachRouteSubstitution(route, { approvedModel: better, trace: {} }, () => { throw new Error('boom'); });
  assert.equal(out.substitution, undefined);
  assert.equal(out.decisionClass, undefined);
  assert.deepEqual(out.substitutionUnavailable, { code: 'substitution_record_failed' });
  assert.equal(out.model, seat);
  assert.equal(out.why, 'keep');
  const fine = attachRouteSubstitution(route, { approvedModel: better, trace: {} });
  assert.equal(fine.substitutionUnavailable, undefined);
});

// ---- phase and manual labelling ----
const phasePlan = (ideal, planned) => ({ idealTeam: [{ role: 'Builder', model: ideal }],
  phases: [{ startsAt: new Date(NOW - 3600000).toISOString(), endsAt: new Date(NOW + 3600000).toISOString(), team: [{ role: 'Builder', model: planned }] }] });

test('a phase route that differs from the approved seat records a quota_phase substitution', () => {
  const route = resolveProjectRoute(base({ pool: [seat, better], strategy: strategyOf([['Builder', seat]], { phasePlan: phasePlan(seat, better) }) }));
  assert.equal(route.assignmentSource, 'phase');
  assert.equal(route.model.modelId, 'claude-opus-1-6');
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  const sub = route.substitution;
  assert.equal(sub.cause, 'quota_phase');
  assert.equal(sub.reasonCode, 'quota_phase');
  assert.equal(sub.enablingPolicy.id, 'quota-phase-plan');
  assert.deepEqual(sub.scope, { kind: 'this_task', persisted: false });
  assert.deepEqual([key(sub.approvedModel), key(sub.selectedModel)], ['claude/claude-sonnet-1-5', 'claude/claude-opus-1-6']);
  assertQuality(sub);
});

test('a phase route equal to the approved seat stays approved_composition without a record', () => {
  const route = resolveProjectRoute(base({ pool: [seat, better], strategy: strategyOf([['Builder', seat]], { phasePlan: phasePlan(better, seat) }) }));
  assert.equal(route.assignmentSource, 'phase');
  assert.equal(route.model.modelId, 'claude-sonnet-1-5');
  assert.equal(route.decisionClass, 'approved_composition');
  assert.equal(route.substitution, undefined);
});

test('a manual pick that differs from the approved model records a manual_pick substitution for this task', () => {
  const route = resolveProjectRoute(base({ pool: [seat, better], manualPick: { adapterId: 'claude', model: 'claude-opus-1-6' } }));
  assert.equal(route.assignmentSource, 'manual');
  assert.equal(route.model.modelId, 'claude-opus-1-6');
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  const sub = route.substitution;
  assert.equal(sub.cause, 'manual_pick');
  assert.equal(sub.reasonCode, 'manual_pick');
  assert.equal(sub.enablingPolicy.id, 'manual-pick');
  assert.deepEqual(sub.scope, { kind: 'this_task', persisted: false });
  assert.deepEqual([key(sub.approvedModel), key(sub.selectedModel)], ['claude/claude-sonnet-1-5', 'claude/claude-opus-1-6']);
  assertQuality(sub);
});

test('a manual pick equal to the approved model is approved_composition without a record', () => {
  const route = resolveProjectRoute(base({ pool: [seat, better], manualPick: { adapterId: 'claude', model: 'claude-sonnet-1-5' } }));
  assert.equal(route.assignmentSource, 'manual');
  assert.equal(route.model.modelId, 'claude-sonnet-1-5');
  assert.equal(route.decisionClass, 'approved_composition');
  assert.equal(route.substitution, undefined);
});

// ---- an independent reviewer that exists but is unavailable now ----
test('independent review: a qualified outside reviewer exhausted by quota blocks with an explicit unavailable-now reason, still a legacy WAIT', () => {
  const route = resolveProjectRoute(reviewArgs({ providerCapacity: { claude: { quotaRemainingPercent: 0, quotaWindows: windows(0) }, codex: { quotaRemainingPercent: 60 } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.model, null);
  assert.equal(route.blockedReason, 'independent_reviewer_unavailable_now');
  assert.equal(route.reapprovalRequired, false);
  assert.match(route.remedy, /wait until the quota window or limit resets/i);
  assert.match(route.remedy, /qualify a reviewer on another provider/);
  assert.equal(route.retryAt, new Date(NOW + 3600000).toISOString(), 'the known quota reset is reported as an absolute time, so the route stays deterministic');
  assert.equal(route.retryAfterMs, undefined);
  assert.equal(route.substitution, undefined);
  assert.equal(route.decisionClass, undefined);
});

test('independent review: a temporary entitlement limit on the only outside reviewer reports unavailable-now with the retry hint', () => {
  const route = resolveProjectRoute(reviewArgs({ modelEntitlement: { claude: { sonnet: { status: 'unverified', limit: 'temporary', retryAfterMs: 60000, reason: 'rate limited' } } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.blockedReason, 'independent_reviewer_unavailable_now');
  assert.equal(route.retryAfterMs, 60000);
  assert.equal(route.reapprovalRequired, false);
});

test('independent review: an absent (not merely unavailable) reviewer keeps the no_independent_reviewer reason', () => {
  const route = resolveProjectRoute(reviewArgs({ modelEntitlement: { claude: { sonnet: { status: 'denied', reason: 'plan lacks this model' } } } }));
  assert.equal(route.blockedReason, 'no_independent_reviewer');
});

// ---- the core launch path passes the route's record to the trace ----
test('plan execution passes the routed substitution to the routing trace as routeSubstitution', async () => {
  const routed = resolveProjectRoute(reviewArgs());
  assert.ok(routed.substitution);
  const captured = [];
  const mk = route => {
    const service = createConversationService({
      homeDir: '/nowhere', resolveRoot: async () => '/nowhere', readPlan: async () => ({ status: { taskId: 'task-1', state: 'approved' }, planMarkdown: '# Plan' }),
      verifyExecution: async () => ({ status: { taskId: 'task-1', state: 'approved' }, planMarkdown: '# Plan' }), readExecution: async () => null,
      writeExecution: async () => {}, updateExecution: async () => {}, reserveExecution: async () => {}, createRunId: () => 'run_task_12345678',
      startRun: async () => ({ metadata: { state: 'running', startedAt: 'now', updatedAt: 'now' } }),
      transitionStore: { readTransitions: async () => [], appendTransition: async () => {} },
      appendRoutingTrace: async (_home, _root, input) => { captured.push(input); },
    });
    service.routeProjectExecution = async () => route;
    return service;
  };
  const target = { role: 'Reviewer', selection: 'assigned', candidateKey: routed.model.candidateKey, strategyFingerprint: 'fp' };
  await mk({ ...routed, strategyFingerprint: 'fp' }).executePlan({ cwd: '/nowhere', taskId: 'task-1', confirmationTarget: target });
  assert.deepEqual(captured[0].routeSubstitution, routed.substitution);
  const row = buildRoutingTrace(captured[0], NOW);
  assert.equal(row.routeSubstitution.cause, 'independent_review');
  assert.equal(row.launchRecord.requested.reassignment.provenance, 'route_declared');
  const plain = { decision: 'ROUTED', strategyFingerprint: 'fp', model: routed.model };
  await mk(plain).executePlan({ cwd: '/nowhere', taskId: 'task-1', confirmationTarget: target });
  assert.equal('routeSubstitution' in captured[1], false);
});

test('independent review: a Reviewer whose only outside candidate has manual access blocks instead of handing off to an unqualified model', () => {
  const manual = model('cursor', 'cur-one', 3, 100, { accessMode: 'manual' });
  const route = resolveProjectRoute(reviewArgs({ pool: [manual], models: [codexBuilder, codexReviewer, manual], teamProviders: ['codex', 'cursor'], eligibility: { codex: { ok: true }, cursor: { ok: true } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.blockedReason, 'no_independent_reviewer');
  assert.equal(route.model, null);
});

test('independent review: a rotation or admission after a task-exclusion replacement still records independence as the cause and the mechanism next to it', () => {
  const peerTwo = model('codex', 'terra-two', 3);
  const ledger = Array.from({ length: 10 }, () => ({ adapterId: 'codex', modelId: 'terra', status: 'completed', at: NOW - 1000 }));
  const capacity = { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } };
  const rotated = resolveProjectRoute(taskReviewArgs({ pool: [codexReviewer, peerTwo], models: [codexBuilder, codexReviewer, peerTwo, claudePeer], ledger, providerCapacity: capacity }));
  assert.equal(rotated.assignmentSource, 'distribution');
  assert.equal(rotated.substitution.cause, 'independent_review', 'the approved Reviewer left its provider because that provider wrote for the task');
  assert.equal(rotated.substitution.reasonCode, 'independence_excluded');
  assert.ok(rotated.substitution.evidence.some(row => row.kind === 'also_applied' && row.causes.includes('distribution_rotation')));
  const admitted = resolveProjectRoute(taskReviewArgs({ pool: [codexReviewer, peerTwo], models: [codexBuilder, codexReviewer, peerTwo, claudePeer], ledger, providerCapacity: capacity,
    samples: [{ provider: 'codex', window: '5h', timestamp: NOW - 1000, remainingPercent: 60, resetsAt: NOW + 3600000 }] }));
  assert.equal(admitted.substitution.cause, 'independent_review');
  assert.ok(admitted.substitution.evidence.some(row => row.kind === 'also_applied'));
  // Without an independence cause the rotation keeps its own cause and carries no also_applied row.
  const plain = resolveRaw({ role: 'Builder', strategy: strategyOf([['Builder', alphaA]]), pool: [alphaA, alphaB, betaA], models: [alphaA, alphaB, betaA], priceCatalog: [alphaA, alphaB, betaA],
    eligibility: { alpha: { ok: true }, beta: { ok: true } }, providerCapacity: { alpha: { quotaRemainingPercent: 60 }, beta: { quotaRemainingPercent: 60 } },
    teamProviders: ['alpha', 'beta'],
    roleCapabilities: { Builder: { required: ['reasoning'] } }, ledger: Array.from({ length: 10 }, () => ({ adapterId: 'alpha', modelId: 'a-one', status: 'completed', at: NOW - 1000 })), now: NOW });
  assert.equal(plain.substitution.cause, 'distribution_rotation');
  assert.equal(plain.substitution.evidence.some(row => row.kind === 'also_applied'), false);
});

// ---- task-level independence: taskIndependent / teamIndependent / independenceBasis / independenceStatus ----
// The Reviewer is independent of the providers that actually wrote the task it reviews, not of the team Builder as such. Authorship
// comes from the recorded task authors (`excludedProviders`); unknown authors never certify an independent review.
const gem = model('gemini', 'gem-one', 3);
const threeProviders = (over = {}) => taskReviewArgs({ teamProviders: ['codex', 'claude', 'gemini'], pool: [codexReviewer, gem], models: [codexBuilder, codexReviewer, claudePeer, gem],
  eligibility: { codex: { ok: true }, claude: { ok: true }, gemini: { ok: true } }, ...over });
const independenceOf = sub => ({ taskIndependent: sub.independence.taskIndependent, teamIndependent: sub.independence.teamIndependent, independenceBasis: sub.independence.independenceBasis, independenceStatus: sub.independence.independenceStatus });

test('task independence: a fully independent Reviewer is verified on both axes and the legacy field agrees', () => {
  const route = resolveProjectRoute(threeProviders());
  assert.equal(route.provider, 'gemini');
  assert.deepEqual(independenceOf(route.substitution), { taskIndependent: true, teamIndependent: true, independenceBasis: 'task_authors_recorded', independenceStatus: 'verified' });
  const contract = reviewContract(route.substitution);
  assert.deepEqual([contract.taskIndependent, contract.teamIndependent, contract.independenceBasis, contract.independenceStatus, contract.independent],
    [true, true, 'task_authors_recorded', 'verified', false]);
  assert.deepEqual(contract.certification, { certified: false, certificationBasis: 'aptitude_unevaluated' });
  assert.deepEqual(contract.qualification, { basis: 'router_scored_qualified', aptitude: 'none', identity: 'unevaluated' }, 'identity is confirmed at launch, never by the route');
  assert.equal(route.substitution.enablingPolicy.id, 'independent-review-contract');
});

test('task independence: several effective authors exclude every one of their providers', () => {
  const route = resolveProjectRoute(threeProviders({ excludedProviders: ['claude', 'codex'] }));
  assert.equal(route.provider, 'gemini');
  const row = route.substitution.evidence.find(entry => entry.kind === 'builder_providers');
  assert.deepEqual([...row.excludedProviders].sort(), ['claude', 'codex']);
  assert.equal(independenceOf(route.substitution).independenceStatus, 'verified');
  // With only the two author providers available there is no candidate: the mandatory independent review blocks with its remedy.
  const blocked = resolveProjectRoute(taskReviewArgs({ excludedProviders: ['claude', 'codex'], pool: [codexReviewer], models: [codexBuilder, codexReviewer, claudePeer] }));
  assert.equal(blocked.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(blocked.blockedReason, 'no_independent_reviewer');
  assert.equal(blocked.model, null);
  assert.equal(blocked.substitution, undefined);
});

test('task independence: a Reviewer on the provider of an effective author is never selected; another qualified candidate is used', () => {
  const route = resolveProjectRoute(threeProviders({ excludedProviders: ['codex'], strategy: strategyOf([['Builder', codexBuilder], ['Reviewer', codexReviewer]]) }));
  assert.notEqual(route.provider, 'codex');
  assert.ok(['claude', 'gemini'].includes(route.provider));
  assert.equal(independenceOf(route.substitution).taskIndependent, true);
  const only = resolveProjectRoute(taskReviewArgs({ excludedProviders: ['codex'], strategy: strategyOf([['Builder', codexBuilder], ['Reviewer', codexReviewer]]), pool: [codexReviewer], models: [codexBuilder, codexReviewer] }));
  assert.equal(only.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(only.blockedReason, 'no_independent_reviewer');
});

test('task independence: unknown task authors never certify an independent review (active contract, no recorded author)', () => {
  const route = resolveProjectRoute(reviewArgs({ admissionActive: true }));
  assert.equal(route.provider, 'claude', 'the soft team preference still prefers a provider outside the Builder providers');
  assert.equal(route.assignmentSource, 'independent-review');
  assert.deepEqual(independenceOf(route.substitution), { taskIndependent: null, teamIndependent: true, independenceBasis: 'task_authors_unknown', independenceStatus: 'unverified' });
  const contract = reviewContract(route.substitution);
  assert.equal(contract.independent, false, 'legacy field is true only when the review is certified');
  assert.equal(contract.independentOfTaskAuthors, null);
  assert.match(contract.note, /not recorded/);
  assert.equal(route.independence, undefined, 'no independence label without verified authorship');
});

test('task independence: authors that are only partly identified are incomplete evidence, not independence', () => {
  const route = resolveProjectRoute(taskReviewArgs({ unknownAuthorWriters: 1 }));
  assert.equal(route.provider, 'codex', 'a recorded author (claude) is still excluded');
  assert.deepEqual(independenceOf(route.substitution), { taskIndependent: null, teamIndependent: false, independenceBasis: 'task_authors_incomplete', independenceStatus: 'unverified' });
  assert.equal(reviewContract(route.substitution).independent, false);
  const none = resolveProjectRoute(taskReviewArgs());
  assert.equal(independenceOf(none.substitution).independenceStatus, 'verified', 'an unknown-writer count of zero leaves the verified case unchanged');
});

test('task independence: an overlap with a recorded author is violated, never independent (defense in depth for a direct record)', () => {
  const rec = (selected, seen, extra = {}) => withRouteSubstitution({ decision: 'ROUTED', role: 'Reviewer', provider: selected.adapterId, model: selected, assignmentSource: 'independent-review', why: 'x', ...extra },
    { approvedModel: claudePeer, trace: { substitutionCause: 'independent_review', independenceEvidence: seen, routerQualified: new Set([`${selected.adapterId}/${selected.modelId}`]) } }).substitution;
  const violated = rec(codexReviewer, { mode: 'task_exclusion', builderProviders: ['codex'], excludedProviders: ['codex'] });
  assert.deepEqual(independenceOf(violated), { taskIndependent: false, teamIndependent: false, independenceBasis: 'task_authors_recorded', independenceStatus: 'violated' });
  const contract = reviewContract(violated);
  assert.deepEqual([contract.independent, contract.independentOfTaskAuthors], [false, false]);
  assert.match(contract.note, /wrote for this task/);
  const noInput = rec(codexReviewer, undefined);
  assert.deepEqual(independenceOf(noInput), { taskIndependent: null, teamIndependent: null, independenceBasis: 'no_independence_input', independenceStatus: 'unverified' });
  const noBuilder = rec(gem, { mode: 'task_exclusion', builderProviders: [], excludedProviders: ['claude'] });
  assert.equal(independenceOf(noBuilder).teamIndependent, null, 'no Builder provider is known: team independence is not asserted');
});

test('task independence: a Reviewer that is PENDING qualification, not qualified or without identity evidence is never certified', () => {
  const selected = gem, id = `${selected.adapterId}/${selected.modelId}`;
  const rec = eligibility => withRouteSubstitution({ decision: 'ROUTED', role: 'Reviewer', provider: 'gemini', model: selected, assignmentSource: 'independent-review', why: 'x', ...(eligibility ? { eligibility } : {}) },
    { approvedModel: claudePeer, trace: { substitutionCause: 'independent_review', independenceEvidence: { mode: 'task_exclusion', builderProviders: ['codex'], excludedProviders: ['claude'] }, routerQualified: new Set([id]) } }).substitution;
  const view = (aptitude, identity = null) => ({ aptitudeQualified: { state: aptitude }, executionEligible: { gates: { identity: { ok: identity } } } });
  for (const state of ['PENDING', 'NOT_QUALIFIED']) {
    const sub = rec(view(state));
    assert.deepEqual(independenceOf(sub), { taskIndependent: true, teamIndependent: true, independenceBasis: 'reviewer_not_qualified', independenceStatus: 'unverified' }, state);
    assert.equal(reviewContract(sub).independent, false, `${state}: the legacy field never claims independence for an unqualified Reviewer`);
    assert.equal(reviewContract(sub).qualification.aptitude, state);
  }
  const noIdentity = rec(view('none', false));
  assert.equal(independenceOf(noIdentity).independenceStatus, 'unverified');
  assert.equal(reviewContract(noIdentity).qualification.identity, 'failed');
  assert.equal(independenceOf(rec(view('QUALIFIED'))).independenceStatus, 'verified');
  const unchecked = withRouteSubstitution({ decision: 'ROUTED', role: 'Reviewer', provider: 'gemini', model: selected, assignmentSource: 'independent-review', why: 'x' },
    { approvedModel: claudePeer, trace: { substitutionCause: 'independent_review', independenceEvidence: { mode: 'task_exclusion', builderProviders: ['codex'], excludedProviders: ['claude'] } } }).substitution;
  assert.equal(independenceOf(unchecked).independenceStatus, 'unverified', 'a model the router neither scored nor received from the caller carries no qualification evidence');
});

test('task independence: a candidate without capability or qualification evidence is never selected or certified for the independent review', () => {
  const unscored = model('gemini', 'mystery', 1, 100, { evidenceStatus: 'unscored', intelligenceIndex: undefined, codingIndex: undefined, agenticIndex: undefined });
  const weak = model('gemini', 'gem-weak', 1, 5);
  const args = (extra = {}) => taskReviewArgs({ teamProviders: ['codex', 'claude', 'gemini'], models: [codexBuilder, codexReviewer, claudePeer, unscored, weak], pool: [unscored],
    eligibility: { codex: { ok: true }, claude: { ok: true }, gemini: { ok: true } }, ...extra });
  // Every author provider is excluded and the only other candidate lacks capability evidence: the mandatory independent review blocks.
  const blocked = resolveProjectRoute(args({ excludedProviders: ['claude', 'codex'] }));
  assert.equal(blocked.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(blocked.blockedReason, 'no_independent_reviewer');
  assert.equal(blocked.substitution, undefined, 'nothing is substituted and nothing is certified');
  assert.ok(blocked.rejections.some(row => row.model === 'mystery' && row.reasonCode === 'capability_unverified'));
  // With a qualified candidate available, the unqualified one is still skipped.
  const route = resolveProjectRoute(args({ pool: [unscored, codexReviewer] }));
  assert.equal(route.provider, 'codex');
  assert.equal(independenceOf(route.substitution).independenceStatus, 'verified');
  // A caller-supplied pool member the router's own scorer did not qualify still routes (the caller owns its pool); the record keeps saying so.
  const trusted = resolveProjectRoute(args({ pool: [weak], excludedProviders: ['claude', 'codex'] }));
  assert.equal(trusted.model.modelId, 'gem-weak');
  assert.deepEqual([trusted.substitution.quality.basis, trusted.substitution.quality.met], ['caller_pool_qualified', null]);
  assert.equal(reviewContract(trusted.substitution).qualification.basis, 'caller_pool_qualified');
});

test('task independence: a stricter policy can add the Builder providers to the exclusions and is never weakened by the task minimum', () => {
  // The existing exclusion input carries the stricter policy: Builder providers listed next to the task authors are excluded as well.
  const strict = resolveProjectRoute(threeProviders({ excludedProviders: ['claude', 'codex'] }));
  assert.equal(strict.provider, 'gemini');
  assert.deepEqual([independenceOf(strict.substitution).teamIndependent, independenceOf(strict.substitution).taskIndependent], [true, true]);
  const blocked = resolveProjectRoute(taskReviewArgs({ excludedProviders: ['claude', 'codex'] }));
  assert.equal(blocked.blockedReason, 'no_independent_reviewer', 'a Reviewer on the team Builder provider is blocked when the policy lists it, even though it wrote nothing');
  // The contract-inactive team-wide veto and the per-task exclusion apply together: neither weakens the other.
  const both = resolveProjectRoute(reviewArgs({ excludedProviders: ['claude'] }));
  assert.equal(both.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(both.blockedReason, 'no_independent_reviewer');
  // Exclusion list empty and veto inactive: the team preference alone keeps the legacy team route.
  assert.equal(resolveProjectRoute(reviewArgs()).provider, 'claude');
});

test('task independence: with several eligible task-independent candidates the team-independent one is preferred', () => {
  const route = resolveProjectRoute(threeProviders({ pool: [codexReviewer, gem, claudeOther], models: [codexBuilder, codexReviewer, claudePeer, claudeOther, gem], excludedProviders: ['claude'] }));
  assert.equal(route.provider, 'gemini', 'gemini is outside the Builder provider; codex (the Builder provider) is allowed but not preferred');
  assert.deepEqual([independenceOf(route.substitution).teamIndependent, independenceOf(route.substitution).taskIndependent], [true, true]);
});

test('task independence: the legacy independent field is exactly the certification of the review, never authorship alone', () => {
  const routes = [resolveProjectRoute(threeProviders()), resolveProjectRoute(taskReviewArgs()), resolveProjectRoute(reviewArgs()), resolveProjectRoute(reviewArgs({ admissionActive: true })), resolveProjectRoute(taskReviewArgs({ unknownAuthorWriters: 2 }))];
  for (const route of routes) {
    const contract = reviewContract(route.substitution);
    assert.equal(contract.independent, contract.certification.certified);
    assert.equal(contract.independent, route.substitution.independence.certification.certified);
    assert.equal(contract.independent && contract.independenceStatus === 'verified', contract.independent, 'a certified review is always a verified one');
    assert.equal(contract.independentOfTaskAuthors, contract.taskIndependent);
    assert.equal(contract.outsideBuilderProviders, contract.teamIndependent);
  }
  assert.deepEqual(routes.map(route => reviewContract(route.substitution).independent), [false, false, false, false, false], 'no production-shaped route is certified: aptitude persistence is not wired to the pools and identity is unevaluated at route time');
});

test('task independence: a non-review cause carries no independence block', () => {
  const route = resolveProjectRoute(base({ pool: [seat, better], strategy: strategyOf([['Builder', seat]], { phasePlan: phasePlan(seat, better) }) }));
  assert.equal(route.substitution.independence, undefined);
});

test('task independence sanitizer: accepts only the strict four-field block and drops anything else', () => {
  const block = (over = {}) => ({ taskIndependent: true, teamIndependent: false, independenceBasis: 'task_authors_recorded', independenceStatus: 'verified', ...over });
  const withBlock = (b, over = {}) => sanitizeRouteSubstitution(record({ cause: 'independent_review', independence: b, ...over }));
  assert.deepEqual(withBlock(block()).independence, block());
  assert.deepEqual(withBlock({ ...block(), extra: 'x', note: 'free text', prompt: 'PRIVATE' }).independence, block(), 'unknown keys are dropped');
  assert.deepEqual(withBlock(block({ taskIndependent: null, independenceStatus: 'unverified', independenceBasis: 'task_authors_unknown' })).independence,
    block({ taskIndependent: null, independenceStatus: 'unverified', independenceBasis: 'task_authors_unknown' }));
  assert.deepEqual(withBlock(block({ taskIndependent: false, independenceStatus: 'violated' })).independence, block({ taskIndependent: false, independenceStatus: 'violated' }));
  for (const bad of [block({ taskIndependent: 'yes' }), block({ teamIndependent: 1 }), block({ independenceBasis: 'trust_me' }), block({ independenceStatus: 'certified' }),
    block({ independenceStatus: 'verified', taskIndependent: null }), block({ independenceStatus: 'violated', taskIndependent: true }), 'verified', [], null]) {
    const out = withBlock(bad);
    assert.notEqual(out, null, 'the record itself survives');
    assert.equal('independence' in out, false, JSON.stringify(bad));
  }
  assert.equal('independence' in sanitizeRouteSubstitution(record({ cause: 'tier_band', independence: block() })), false, 'only an independent_review record carries the block');
  assert.equal('independence' in sanitizeRouteSubstitution(record({ cause: 'independent_review' })), false);
});

test('task independence: the routing trace row keeps the validated block and drops a forged one', () => {
  const routed = resolveProjectRoute(threeProviders());
  const input = routeSubstitution => ({ source: 'hook', routingDecision: { kind: 'valid' }, selectedProvider: 'gemini', selectedModel: 'gem-one',
    effectiveLaunch: { provider: 'gemini', model: 'gem-one', evidence: 'requested' }, routeSubstitution });
  const row = buildRoutingTrace(input(routed.substitution), NOW);
  assert.deepEqual(row.routeSubstitution.independence, routed.substitution.independence);
  const forged = buildRoutingTrace(input({ ...routed.substitution, independence: { ...routed.substitution.independence, independenceStatus: 'certified' } }), NOW);
  assert.equal('independence' in forged.routeSubstitution, false);
  assert.ok(forged.routeSubstitution.cause);
});

// ---- the conversation service threads the unidentified-writer count of the real authorship gate into the route ----
const SERVICE_CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0', activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };
async function serviceWorld(t, { writer = 'codex', evaluateReviewAdmission } = {}) {
  const svcModel = (adapterId, modelId, price) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: 40, codingIndex: 90, agenticIndex: 90, priceInputPerMTok: price, priceOutputPerMTok: price, utility: 1 });
  const sol = svcModel('codex', 'sol', 3), sonnet = svcModel('claude', 'sonnet', 3), haiku = svcModel('claude', 'haiku', 1);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-ti-svc-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home); execFileSync('git', ['init', '-q', root]);
  const dir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const path = admissionContractPath(home, root); await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(SERVICE_CONTRACT));
  const at = Date.now() - 1800000;
  const rec = { role: 'Builder', agent: 'Builder', adapterId: writer, modelId: 'm', taskId: 'task-1', executionId: 'exec-0000-0001' };
  await appendLaunchRecord(home, root, rec, { now: () => at });
  await appendOutcomeRecord(home, root, { ...rec, status: 'completed' }, { now: () => at + 500 });
  const strategy = { status: 'active', approvedAt: '2026-10-22T10:00:00Z', profileFingerprint: 'fp', projectTeam: [
    { role: 'Builder', model: sonnet, assignmentSource: 'recommended' }, { role: 'Reviewer', model: sol, assignmentSource: 'recommended' }] };
  await writeProjectStrategy(home, root, { ...strategy, projectTeam: [{ role: 'Reviewer', model: sol, assignmentSource: 'recommended' }] });
  const access = await seedClaudeAccess(home, [haiku.modelId, sonnet.modelId]);
  const cachePath = routingInputCachePath(home, root);
  await mkdir(dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: Date.now(), approvedAt: strategy.approvedAt, models: [sol, haiku, sonnet],
    roles: { Reviewer: { pool: [sol, sonnet] } }, eligibility: { codex: { ok: false }, claude: { ok: true } }, modelEntitlement: access, providerCapacity: {} }));
  const service = createConversationService({ homeDir: home, resolveRoot: async () => root, readProjectStrategy: async () => strategy, listRunRecords: async () => [],
    readUsageSamples: async () => [], now: () => Date.now(), teamProviders: ['codex', 'claude'], ...(evaluateReviewAdmission ? { evaluateReviewAdmission } : {}),
    readPlan: async () => ({ taskId: 'task-1', state: 'approved', planMarkdown: '# plan' }), verifyExecution: async () => ({ taskId: 'task-1', state: 'approved', planMarkdown: '# plan' }),
    startRun: async args => ({ runId: args.runId, metadata: {}, completion: null }) });
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: [sol, haiku, sonnet], eligibility: { codex: { ok: false, reason: 'temporarily unavailable' }, claude: { ok: true } }, providerCapacity: {}, modelEntitlement: access } });
  return { service, root, home };
}

test('task independence (service): recorded authors verify the review; an unidentified writer makes it unverified; no recorded author certifies nothing', async t => {
  const recorded = await serviceWorld(t);
  const verified = await recorded.service.routeProjectExecution('Reviewer', recorded.root, { taskId: 'task-1' });
  assert.equal(verified.provider, 'claude', JSON.stringify([verified.decision, verified.why]));
  assert.equal(verified.substitution.independence.independenceStatus, 'verified');
  assert.equal(verified.substitution.independence.taskIndependent, true);
  const partial = await serviceWorld(t, { evaluateReviewAdmission: async () => ({ applicable: true, excludedProviders: ['codex'], unknownProviderWriters: 1 }) });
  const incomplete = await partial.service.routeProjectExecution('Reviewer', partial.root, { taskId: 'task-1' });
  assert.equal(incomplete.provider, 'claude');
  assert.deepEqual([incomplete.substitution.independence.taskIndependent, incomplete.substitution.independence.independenceStatus, incomplete.substitution.independence.independenceBasis], [null, 'unverified', 'task_authors_incomplete']);
});

test('model cap (service): the roles of the task that hold a model keep a third role off it, by the occupancy of the task own ledger rows', async t => {
  const w = await serviceWorld(t);
  const ask = context => w.service.routeProjectExecution('Reviewer', w.root, { legacyCandidate: true, ...context });
  const free = await ask({ taskId: 'task-1' });
  assert.deepEqual([free.decision, free.model.modelId], ['ROUTED', 'haiku']);
  const hold = (role, n, taskId = 'task-1') => appendLaunchRecord(w.home, w.root, { role, agent: role, adapterId: 'claude', modelId: 'haiku', taskId, executionId: `exec-cap-000${n}` });
  await hold('Quality Lead', 1);
  await hold('Security Reviewer', 2);
  const capped = await ask({ taskId: 'task-1' });
  assert.deepEqual([capped.decision, capped.model.modelId], ['ROUTED', 'sonnet']);
  assert.deepEqual(capped.rejections.filter(row => row.model === 'haiku').map(row => row.reasonCode), ['model_cap']);
  assert.equal(capped.modelCap.skipped[0].modelId, 'haiku');
  // A task without those launches, and a route without a task, see no occupancy.
  assert.equal((await ask({ taskId: 'task-2' })).model.modelId, 'haiku');
  assert.equal((await ask({})).model.modelId, 'haiku');
});

// ---- certification: authorship, team independence and certification are three separate layers ----
const certRec = (eligibility, over = {}) => withRouteSubstitution({ decision: 'ROUTED', role: 'Reviewer', provider: 'gemini', model: gem, assignmentSource: 'independent-review', why: 'x', ...(eligibility ? { eligibility } : {}) },
  { approvedModel: claudePeer, trace: { substitutionCause: 'independent_review', independenceEvidence: { mode: 'task_exclusion', builderProviders: ['codex'], excludedProviders: ['claude'], ...over }, routerQualified: new Set(['gemini/gem-one']) } }).substitution;
const eligView = (aptitude, identity) => ({ aptitudeQualified: { state: aptitude }, executionEligible: { gates: { identity: { ok: identity } } } });

test('certification: a review is certified only with verified authorship, a QUALIFIED aptitude and a confirmed identity', () => {
  const ok = certRec(eligView('QUALIFIED', true));
  assert.deepEqual(ok.independence.certification, { certified: true, certificationBasis: 'authorship_aptitude_identity_verified' });
  assert.equal(reviewContract(ok).independent, true, 'legacy independent === certified');
  assert.deepEqual(reviewContract(ok).qualification, { basis: 'router_scored_qualified', aptitude: 'QUALIFIED', identity: 'confirmed' });
  const cases = [
    [eligView('QUALIFIED', null), 'identity_unevaluated'], [eligView('none', true), 'aptitude_unevaluated'], [undefined, 'aptitude_unevaluated'],
    [eligView('QUALIFIED', false), 'identity_failed'], [eligView('PENDING', true), 'aptitude_pending'], [eligView('NOT_QUALIFIED', true), 'aptitude_not_qualified']
  ];
  for (const [view, basis] of cases) {
    const sub = certRec(view);
    assert.deepEqual(sub.independence.certification, { certified: false, certificationBasis: basis }, basis);
    assert.equal(reviewContract(sub).independent, false, `${basis}: the legacy field never claims more than it proves`);
  }
  // Authorship that is not verified is reported first, whatever the aptitude and identity say.
  const unknown = certRec(eligView('QUALIFIED', true), { excludedProviders: [] });
  assert.deepEqual(unknown.independence.certification, { certified: false, certificationBasis: 'authorship_not_verified' });
  assert.equal(reviewContract(unknown).independent, false);
  const violated = certRec(eligView('QUALIFIED', true), { excludedProviders: ['gemini'] });
  assert.deepEqual([violated.independence.independenceStatus, violated.independence.certification.certified], ['violated', false]);
  // Team independence is a separate layer: certification does not need it.
  const sameAsBuilder = certRec(eligView('QUALIFIED', true), { builderProviders: ['gemini'] });
  assert.deepEqual([sameAsBuilder.independence.teamIndependent, sameAsBuilder.independence.certification.certified], [false, true]);
});

test('certification: a production-shaped route is never certified (aptitude is not wired to the pools and identity is unevaluated at route time)', () => {
  for (const route of [resolveProjectRoute(threeProviders()), resolveProjectRoute(taskReviewArgs()), resolveProjectRoute(reviewArgs())]) {
    assert.equal(route.substitution.independence.certification.certified, false);
    assert.equal(reviewContract(route.substitution).independent, false);
  }
});

test('independence authors: empty and non-string entries are not authors; a non-numeric unknown-writer count never certifies', () => {
  for (const authors of [[null, ''], [undefined, 0, {}, '  '], [null]]) {
    const sub = certRec(eligView('QUALIFIED', true), { excludedProviders: authors });
    assert.deepEqual([sub.independence.taskIndependent, sub.independence.independenceStatus, sub.independence.independenceBasis], [null, 'unverified', 'task_authors_unknown'], JSON.stringify(authors));
  }
  const mixed = certRec(eligView('QUALIFIED', true), { excludedProviders: [null, 'claude', ''] });
  assert.equal(mixed.independence.independenceStatus, 'verified', 'a real author next to junk entries still counts');
  const overlap = certRec(eligView('QUALIFIED', true), { excludedProviders: ['', 'gemini'] });
  assert.equal(overlap.independence.independenceStatus, 'violated');
  // The unknown-writer count: a finite number or a numeric string counts; anything else is ignored exactly as the callers ignore it.
  for (const count of [1, 2, '1', ' 3 ']) assert.equal(certRec(eligView('QUALIFIED', true), { unknownAuthorWriters: count }).independence.independenceStatus, 'unverified', `count ${JSON.stringify(count)}`);
  for (const count of [0, '0', 'many', NaN, null, undefined, {}]) assert.equal(certRec(eligView('QUALIFIED', true), { unknownAuthorWriters: count }).independence.independenceStatus, 'verified', `count ${JSON.stringify(count)}`);
  const routed = resolveProjectRoute(taskReviewArgs({ unknownAuthorWriters: '2' }));
  assert.equal(routed.substitution.independence.independenceStatus, 'unverified', 'the router coerces a numeric string the same way');
});

test('independence sanitizer: verified must agree with its basis and certified with verified; forged combinations drop the block', () => {
  const block = (over = {}) => ({ taskIndependent: true, teamIndependent: false, independenceBasis: 'task_authors_recorded', independenceStatus: 'verified', ...over });
  const cert = (certified, certificationBasis) => ({ certified, certificationBasis });
  const withBlock = b => sanitizeRouteSubstitution(record({ cause: 'independent_review', independence: b }));
  const dropped = b => { const out = withBlock(b); assert.notEqual(out, null); assert.equal('independence' in out, false, JSON.stringify(b)); };
  // The block the router emits is kept, certification included.
  assert.deepEqual(withBlock(block({ certification: cert(false, 'aptitude_unevaluated') })).independence, block({ certification: cert(false, 'aptitude_unevaluated') }));
  assert.deepEqual(withBlock(block({ certification: cert(true, 'authorship_aptitude_identity_verified') })).independence.certification, cert(true, 'authorship_aptitude_identity_verified'));
  assert.deepEqual(withBlock(block({ taskIndependent: true, independenceStatus: 'unverified', independenceBasis: 'reviewer_not_qualified', certification: cert(false, 'aptitude_pending') })).independence.independenceBasis, 'reviewer_not_qualified');
  // verified only with the recorded-authors basis.
  for (const independenceBasis of ['task_authors_unknown', 'task_authors_incomplete', 'reviewer_not_qualified', 'no_independence_input']) dropped(block({ independenceBasis }));
  // violated needs the recorded-authors basis and a false taskIndependent; unverified never claims the recorded-authors basis.
  dropped(block({ independenceStatus: 'violated', taskIndependent: false, independenceBasis: 'task_authors_unknown' }));
  dropped(block({ independenceStatus: 'unverified', taskIndependent: null, independenceBasis: 'task_authors_recorded' }));
  dropped(block({ independenceStatus: 'unverified', taskIndependent: true, independenceBasis: 'task_authors_unknown' }));
  dropped(block({ independenceStatus: 'unverified', taskIndependent: true, independenceBasis: 'no_independence_input', teamIndependent: null }));
  // certified true requires verified; certification fields are strict.
  dropped(block({ independenceStatus: 'unverified', independenceBasis: 'reviewer_not_qualified', certification: cert(true, 'authorship_aptitude_identity_verified') }));
  dropped(block({ independenceStatus: 'violated', taskIndependent: false, certification: cert(true, 'authorship_aptitude_identity_verified') }));
  dropped(block({ certification: cert(true, 'aptitude_unevaluated') }));
  dropped(block({ certification: cert(false, 'authorship_aptitude_identity_verified') }));
  dropped(block({ certification: cert('yes', 'aptitude_unevaluated') }));
  dropped(block({ certification: cert(false, 'trust_me') }));
  dropped(block({ certification: cert(false, 'authorship_not_verified') }));
  dropped(block({ certification: 'certified' }));
  const extra = withBlock(block({ certification: { ...cert(false, 'aptitude_unevaluated'), note: 'free text' } }));
  assert.deepEqual(extra.independence.certification, cert(false, 'aptitude_unevaluated'), 'unknown certification keys are dropped');
});
