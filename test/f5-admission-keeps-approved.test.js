import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { resolveProjectRoute as resolveRaw } from '../src/global/team/project-router.js';

// F5 (step 1): admission keeps the approved model while it is still admissible and never substitutes it silently. When
// the approved model stops being admissible the route blocks and asks for reapproval; the best alternative is only a
// recommendation (never applied, never in suggestedAlternative, which the cockpit treats as executable).
const NOW = Date.parse('2026-11-19T12:00:00Z');
const model = (adapterId, modelId, utility = 1) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic', utility,
  priceInputPerMTok: 1, priceOutputPerMTok: 1, intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8
});
const approved = model('claude', 'claude-sonnet-1-5', 1);
const better = model('claude', 'claude-opus-1-6', 3);
const peer = model('codex', 'peer-model', 2);
const windows = remaining => [
  { kind: '5h', remainingPercent: remaining, resetsAt: NOW + 3600000 },
  { kind: 'weekly', remainingPercent: 80, resetsAt: NOW + 5 * 86400000 }
];
const base = (over = {}) => ({
  role: 'Builder',
  strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: approved, assignmentSource: 'recommended' }] },
  // The approved seat is deliberately NOT in the pool (the stale/over-cut pool case behind F5).
  pool: [better, peer], models: [approved, better, peer], ledger: [], now: NOW,
  eligibility: { claude: { ok: true }, codex: { ok: true } },
  providerCapacity: { claude: { quotaRemainingPercent: 60, quotaWindows: windows(60) }, codex: { quotaRemainingPercent: 60, quotaWindows: windows(60) } },
  samples: [{ provider: 'claude', window: '5h', timestamp: NOW - 1000, remainingPercent: 60, resetsAt: NOW + 3600000 }],
  ...over
});
// Stage 03A (odd/tasks/runtime-stage-03.md S25): the four substitution rules replace the F5 block. An eligible alternative inside the approved
// policy (its own evidence qualifies it for the role) is substituted automatically and recorded (rule 1, test/stage03a-substitution-rules.test.js);
// these pins keep the reapproval block for the case the rules still send to reapproval: the only admitted alternative is outside the policy
// (rule 2: benchmarks far below the Builder floor, so the router's scorer does not qualify it; the caller's pool alone is no evidence).
const outsidePolicy = { ...model('claude', 'claude-opus-1-6', 3), intelligenceIndex: 5, codingIndex: 5, gpqa: .05, hle: .01 };
const rule2 = over => base({ pool: [outsidePolicy], models: [approved, outsidePolicy], ...over });

test('an admissible approved seat outside the pool is kept, assessed by admission, and described as the approved team', () => {
  // D1 re-pin (2026-12-07, C4): per-task distribution (a separate, designed rotation among admitted peers) now engages even
  // when every quota is unknown. Admission still assesses and admits the approved seat (no reapproval); the task's rotation
  // pick is recorded as a distribution substitution and never described as the approved team.
  const route = resolveProjectRoute(base({ providerCapacity: {} }));
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.assignmentSource, 'distribution');
  assert.equal(route.substitution.cause, 'distribution_rotation');
  assert.ok(route.admission.candidates.some(row => row.modelId === 'claude-sonnet-1-5' && row.admitted), 'admission assessed the approved seat');
  assert.match(route.why, /not part of the approved project team/);
  assert.equal(route.reapprovalRequired, undefined);
});

test('a non-admissible approved seat whose only alternative is outside the policy is not replaced: the route blocks, requires reapproval and only recommends', () => {
  const route = resolveProjectRoute(rule2({ modelEntitlement: { claude: { 'claude-sonnet-1-5': { status: 'denied', reason: 'plan lacks this model' }, 'claude-opus-1-6': { status: 'allowed' } } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.model, null);
  assert.equal(route.provider, null);
  assert.equal(route.assignmentSource, null);
  assert.equal(route.reapprovalRequired, true);
  assert.equal(route.approvedModel.modelId, 'claude-sonnet-1-5');
  assert.equal(route.blockedReason, 'not_entitled');
  assert.equal(route.suggestedAlternative, null, 'suggestedAlternative is executable in the cockpit: a recommendation must not use it');
  assert.ok(route.recommendation, 'the best admitted alternative is reported');
  assert.equal(route.recommendation.applied, false);
  assert.notEqual(route.recommendation.model.modelId, 'claude-sonnet-1-5');
  assert.match(route.why, /reapprov/i);
  assert.match(route.why, /not substituted|no substitute|not applied/i);
});

test('a recommendation is never presented as part of the approved team', () => {
  const route = resolveProjectRoute(rule2({ modelEntitlement: { claude: { 'claude-sonnet-1-5': { status: 'denied' }, 'claude-opus-1-6': { status: 'allowed' } } } }));
  const sentences = route.why.split(/(?<=\.)\s+/).filter(sentence => sentence.includes(route.recommendation.model.modelId) && /per the approved project team/.test(sentence));
  assert.deepEqual(sentences, []);
});

test('a seat that admission cannot fund NOW keeps the designed quota reroute, labelled as a replacement and never as the approved team', () => {
  // Pinned elsewhere (admission quota reroute): a temporary quota shortfall is not a loss of admissibility, so no reapproval.
  // Observed Claude Builder history (stage 02 Unit 2): three isolated runs costing 30 points, so 2% cannot fund the seat now.
  const ledger = [], samples = [...base().samples];
  for (let i = 0; i < 3; i++) {
    const start = NOW - (10 - i) * 3600000, reset = start + 3600000;
    ledger.push({ adapterId: 'claude', modelId: 'claude-sonnet-1-5', role: 'Builder', at: start, endAt: start + 60000, status: 'completed' });
    samples.push({ provider: 'claude', window: '5h', timestamp: start - 1000, remainingPercent: 90, resetsAt: reset },
      { provider: 'claude', window: '5h', timestamp: start + 61000, remainingPercent: 60, resetsAt: reset });
  }
  const args = base({ ledger, samples, providerCapacity: { claude: { quotaRemainingPercent: 2, quotaWindows: windows(2) }, codex: { quotaRemainingPercent: 60, quotaWindows: windows(60) } } });
  const route = resolveProjectRoute(args);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.assignmentSource, 'admission');
  assert.notEqual(route.model.modelId, 'claude-sonnet-1-5');
  assert.equal(route.reapprovalRequired, undefined);
  assert.doesNotMatch(route.why, /per the approved project team/);
  assert.match(route.why, new RegExp(`${route.model.modelId} replaces the approved claude-sonnet-1-5`));
  assert.equal(route.admission.candidates.find(row => row.modelId === 'claude-sonnet-1-5').admitted, false);
});

test('at admission only a lasting entitlement loss, a qualified-set loss or a non-automatic seat blocks; a temporary cause does not', () => {
  // resolveRoute applies the tier-band, independent-review and builder-provider filters to `model` BEFORE admission, so by the
  // time admission runs, outside_band, provider_unity_veto and independence_* can no longer be the reason the seat is
  // missing from the admitted pool: those substitutions happen earlier and are not blocked by this change (see docs).
  const entitled = { claude: { 'claude-opus-1-6': { status: 'allowed' } } };
  const lasting = resolveProjectRoute(rule2({ modelEntitlement: { claude: { ...entitled.claude, 'claude-sonnet-1-5': { status: 'denied' } } } }));
  assert.equal(lasting.blockedReason, 'not_entitled');
  // Stage 03A rule 1: the same lasting loss with an alternative inside the policy is substituted, recorded, without reapproval.
  const substituted = resolveProjectRoute(base({ modelEntitlement: { claude: { ...entitled.claude, 'claude-sonnet-1-5': { status: 'denied' } } } }));
  assert.equal(substituted.decision, 'ROUTED');
  assert.equal(substituted.substitutionRule, 'policy_substitution');
  assert.equal(substituted.reapprovalRequired, undefined);
  const temporary = resolveProjectRoute(base({ eligibility: { claude: { ok: false, cause: 'quota_exhausted', reason: 'week limit' }, codex: { ok: true } } }));
  assert.equal(temporary.reapprovalRequired, undefined);
  assert.equal(temporary.decision, 'ROUTED');
  assert.equal(temporary.provider, 'codex');
});

const seatEntitlement = seatEntry => ({ claude: { 'claude-sonnet-1-5': seatEntry, 'claude-opus-1-6': { status: 'allowed' } } });

test('a temporary 429 limit on the approved seat is a temporary cause: designed per-task reroute, no reapproval, honest text', () => {
  // Shape produced by claude-model-entitlement.js for a 429 without a denial text (status unverified + limit temporary).
  for (const entry of [
    { status: 'unverified', limit: 'temporary', retryAfterMs: 60000, reason: 'rate limited' },
    { status: 'denied', limit: 'temporary', reason: 'usage cap until reset' }
  ]) {
    const route = resolveProjectRoute(base({ modelEntitlement: seatEntitlement(entry) }));
    assert.equal(route.decision, 'ROUTED', JSON.stringify(entry));
    assert.equal(route.reapprovalRequired, undefined);
    assert.equal(route.blockedReason, undefined);
    assert.equal(route.assignmentSource, 'admission');
    assert.notEqual(route.model.modelId, 'claude-sonnet-1-5', 'the seat itself is never routed while limited');
    assert.doesNotMatch(route.why, /per the approved project team/);
    assert.match(route.why, new RegExp(`${route.model.modelId} replaces the approved claude-sonnet-1-5`));
  }
});

test('a stale or never-verified entitlement is not a lasting loss: no reapproval, its own reason code, the re-probe remedy', () => {
  const stale = resolveProjectRoute(base({ modelEntitlement: seatEntitlement({ status: 'unverified', reason: 'probe stale' }) }));
  // Never routable (the seat is not entitled for this launch) and never substituted silently, but not a reapproval either.
  assert.equal(stale.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(stale.model, null);
  assert.equal(stale.reapprovalRequired, undefined);
  assert.equal(stale.blockedReason, 'entitlement_unverified');
  assert.equal(stale.suggestedAlternative, null);
  assert.equal(stale.recommendation.applied, false);
  assert.doesNotMatch(stale.why, /Reapproval is required/);
  assert.match(stale.why, /nothing was substituted/i);
  assert.ok(stale.why.endsWith('Run kairo team verify-access --refresh to re-probe.'), stale.why);
  assert.equal(stale.eligibility.executionEligible.reasons[0].code, 'entitlement_unverified');
  // No entitlement entry at all for a Claude seat is "no access evidence": the same remedy.
  const none = resolveRaw(base({ modelEntitlement: { claude: { 'claude-opus-1-6': { status: 'allowed' } } } }));
  assert.equal(none.blockedReason, 'entitlement_unverified');
  assert.equal(none.reapprovalRequired, undefined);
  assert.ok(none.why.endsWith('Run kairo team verify-access --refresh to re-probe.'), none.why);
});

test('a denied seat is still a lasting loss that requires reapproval (and no re-probe hint)', () => {
  const denied = resolveProjectRoute(rule2({ modelEntitlement: seatEntitlement({ status: 'denied', reason: 'plan lacks this model' }) }));
  assert.equal(denied.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(denied.reapprovalRequired, true);
  assert.equal(denied.blockedReason, 'not_entitled');
  assert.doesNotMatch(denied.why, /verify-access/);
});

test('availability fallback text names the replaced approved model and never claims a fallback that is not persisted', () => {
  const down = { claude: { ok: false, cause: 'cli_missing', reason: 'no cli' }, codex: { ok: true } };
  // Admission off, no persisted fallback on the seat: a pool/allRoutable alternative stands in.
  const noFallback = resolveProjectRoute(base({ samples: [], pool: undefined, eligibility: down }));
  assert.equal(noFallback.decision, 'ROUTED');
  assert.equal(noFallback.assignmentSource, 'availability-fallback');
  assert.doesNotMatch(noFallback.why, /uses its fallback/);
  assert.match(noFallback.why, /claude-sonnet-1-5 is temporarily unavailable \(no cli\)/);
  assert.match(noFallback.why, /no persisted fallback/i);
  assert.match(noFallback.why, new RegExp(`${noFallback.model.modelId}`));
  // A persisted fallback that is the one used keeps the historical wording.
  const withFallback = resolveProjectRoute({ ...base({ samples: [], pool: undefined, eligibility: down }),
    strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: approved, fallback: peer, assignmentSource: 'recommended' }] } });
  assert.equal(withFallback.model.modelId, 'peer-model');
  assert.match(withFallback.why, /uses its fallback peer-model until the team is recovered/);
});

test('unseated role: no approved seat keeps today\'s recommended route (admission may still choose from the pool)', () => {
  const route = resolveProjectRoute(base({ role: 'Explorer', strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Explorer', model: null, assignmentSource: 'recommended' }] } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.reapprovalRequired, undefined);
  assert.equal(route.blockedReason, undefined);
  assert.match(route.why, /No real eligible model was assigned to Explorer/);
});

test('without samples admission is off: the designed tier-band yield to the pool is unchanged, but is no longer called the approved team', () => {
  const route = resolveProjectRoute(base({ samples: [] }));
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.admission, undefined);
  assert.equal(route.assignmentSource, 'tier-band');
  assert.notEqual(route.model.modelId, 'claude-sonnet-1-5');
  assert.doesNotMatch(route.why, /per the approved project team/);
  assert.match(route.why, /replaces the approved claude-sonnet-1-5/);
});
