// 03A launch 3, unit 4: the evidence policy by responsibility, risk and effects, and the treatment of a Codex pass whose identity is
// unconfirmed. A pass is read as four separate facts: provenance, observed behavior, identity and aptitude attributable to the model.
// Codex CLI 0.172.0 exposes no served-model field; the only identity evidence is requested_echo, which is never a confirmed served identity.
// Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (still open).
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCodexExecution, describeCodexPass, isClassifiedCodexEvidence } from '../src/global/team/codex-provider-evidence.js';
import { evidencePolicy, identityPermitsApproval, identityAdmitsOperationalProof, buildAttemptIdentity, REVIEW_EXCEPTION_CONDITIONS } from '../src/global/intelligence/role-aptitude-evidence.js';

const linked = { provider: 'codex', status: 'none-detected', rolloutLinked: true, requestedModelId: 'gpt-x', servedModelId: null, modelVerified: false, providerVerified: false, reasons: ['provider-credit-disabled'] };
const untrusted = { ...linked, status: 'untrusted', rolloutLinked: false, reasons: ['config-disallowed'] };
const unconfirmedIdentity = buildAttemptIdentity({ requestedModelId: 'gpt-x', provider: 'codex', probeId: 'p', probeVersion: '1', served: null });
const confirmedIdentity = buildAttemptIdentity({ requestedModelId: 'claude-sonnet-5-5', provider: 'claude', probeId: 'p', probeVersion: '1',
  served: { servedModelId: 'claude-sonnet-5-5', identitySource: 'provider_output' } });
const allConditions = Object.fromEntries(REVIEW_EXCEPTION_CONDITIONS.map(name => [name, true]));

test('a Codex pass is read as provenance, behavior, identity and attributable aptitude, kept apart', () => {
  const pass = describeCodexPass(linked, { behavior: 'passed' });
  assert.deepEqual(pass, {
    provenance: { state: 'rollout_linked', providerVerified: false },
    observedBehavior: 'passed',
    identity: { basis: 'requested_echo', servedModelId: null, confirmed: false },
    aptitude: { attributableToModel: false, reason: 'identity_unconfirmed' },
  });
});

test('an untrusted or unlinked execution has no provenance and no identity basis, whatever the behavior', () => {
  const bad = describeCodexPass(untrusted, { behavior: 'passed' });
  assert.deepEqual([bad.provenance.state, bad.identity.basis, bad.observedBehavior, bad.aptitude.attributableToModel], ['untrusted', 'none', 'passed', false]);
  const unlinked = describeCodexPass({ ...linked, rolloutLinked: false }, { behavior: 'failed' });
  assert.deepEqual([unlinked.provenance.state, unlinked.identity.basis, unlinked.observedBehavior], ['unlinked', 'none', 'failed']);
  assert.equal(describeCodexPass(null).observedBehavior, 'not_observed');
  assert.equal(describeCodexPass(linked, { behavior: 'maybe' }).observedBehavior, 'not_observed');
});

test('a forged served model never confirms a Codex identity', () => {
  const forged = describeCodexPass({ ...linked, servedModelId: 'gpt-x', modelVerified: true }, { behavior: 'passed' });
  assert.equal(forged.identity.confirmed, false);
  assert.equal(forged.identity.servedModelId, null);
  assert.equal(forged.aptitude.attributableToModel, false);
});

test('a classified execution result carries no served model and describes a requested echo at most', async () => {
  const evidence = await classifyCodexExecution({ preflight: {}, requestedModel: 'gpt-x', executionId: 'e', cwd: '/nonexistent', codexHome: '/nonexistent', result: { code: 0, stdout: '' } });
  assert.equal(isClassifiedCodexEvidence(evidence), true);
  const pass = describeCodexPass(evidence, { behavior: 'passed' });
  assert.equal(pass.identity.confirmed, false);
  assert.equal(pass.identity.servedModelId, null);
  assert.equal(pass.aptitude.attributableToModel, false);
  assert.equal(evidence.servedModelId, null);
  assert.equal(evidence.modelVerified, false);
});

// ---- the policy --------------------------------------------------------------------------------------------------------------

test('operational accreditation always needs a confirmed served identity', () => {
  const refused = evidencePolicy({ responsibility: 'operational_accreditation', effects: 'read_only', risk: 'low', identity: unconfirmedIdentity, provenance: 'rollout_linked', conditions: allConditions });
  assert.deepEqual([refused.admitted, refused.use, refused.qualifiesModel], [false, 'none', false]);
  assert.ok(refused.reasons.includes('confirmed_identity_required'));
  const admitted = evidencePolicy({ responsibility: 'operational_accreditation', effects: 'read_only', risk: 'low', identity: confirmedIdentity });
  assert.deepEqual([admitted.admitted, admitted.use, admitted.qualifiesModel, admitted.requiredIdentity], [true, 'aptitude', true, 'confirmed']);
});

test('an unconfirmed pass counts only as read-only evidence of an independent code review, and never qualifies a model', () => {
  const review = evidencePolicy({ responsibility: 'independent_code_review', effects: 'read_only', risk: 'medium', identity: unconfirmedIdentity, provenance: 'rollout_linked', conditions: allConditions });
  assert.deepEqual([review.admitted, review.use, review.qualifiesModel, review.requiredIdentity], [true, 'review_evidence', false, 'unconfirmed_allowed_for_review']);
  assert.deepEqual(review.reasons, []);
});

test('each condition of the exceptional review policy is required', () => {
  assert.deepEqual([...REVIEW_EXCEPTION_CONDITIONS].sort(), ['exactCommit', 'independentContext', 'knownAuthorship', 'readOnlyPermissions', 'reproducibleFindings', 'verifiedProvider']);
  for (const name of REVIEW_EXCEPTION_CONDITIONS) {
    const result = evidencePolicy({ responsibility: 'independent_code_review', effects: 'read_only', risk: 'medium', identity: unconfirmedIdentity, provenance: 'rollout_linked', conditions: { ...allConditions, [name]: false } });
    assert.equal(result.admitted, false, name);
    assert.deepEqual(result.reasons, [`condition_not_met:${name}`], name);
  }
  const noConditions = evidencePolicy({ responsibility: 'independent_code_review', effects: 'read_only', risk: 'medium', identity: unconfirmedIdentity, provenance: 'rollout_linked' });
  assert.equal(noConditions.admitted, false);
});

test('provenance that is not a linked rollout never admits an unconfirmed pass', () => {
  for (const provenance of ['untrusted', 'unlinked', undefined]) {
    const result = evidencePolicy({ responsibility: 'independent_code_review', effects: 'read_only', risk: 'medium', identity: unconfirmedIdentity, provenance, conditions: allConditions });
    assert.equal(result.admitted, false, String(provenance));
    assert.ok(result.reasons.includes('provenance_not_linked'));
  }
});

test('effects beyond read-only and high risk need a confirmed identity', () => {
  const writes = evidencePolicy({ responsibility: 'independent_code_review', effects: 'writes', risk: 'medium', identity: unconfirmedIdentity, provenance: 'rollout_linked', conditions: allConditions });
  assert.equal(writes.admitted, false);
  assert.ok(writes.reasons.includes('effects_not_read_only'));
  const high = evidencePolicy({ responsibility: 'independent_code_review', effects: 'read_only', risk: 'high', identity: unconfirmedIdentity, provenance: 'rollout_linked', conditions: allConditions });
  assert.equal(high.admitted, false);
  assert.ok(high.reasons.includes('risk_requires_confirmed_identity'));
  const confirmedHigh = evidencePolicy({ responsibility: 'independent_code_review', effects: 'writes', risk: 'high', identity: confirmedIdentity });
  assert.deepEqual([confirmedHigh.admitted, confirmedHigh.use], [true, 'aptitude']);
});

test('the caller cannot lower the risk of a role that declares an implicit one', () => {
  const lowered = evidencePolicy({ role: 'Security Reviewer', responsibility: 'independent_code_review', effects: 'read_only', risk: 'low', identity: unconfirmedIdentity, provenance: 'rollout_linked', conditions: allConditions });
  assert.equal(lowered.admitted, false);
  assert.ok(lowered.reasons.includes('risk_requires_confirmed_identity'));
  const plain = evidencePolicy({ role: 'Reviewer', responsibility: 'independent_code_review', effects: 'read_only', risk: 'low', identity: unconfirmedIdentity, provenance: 'rollout_linked', conditions: allConditions });
  assert.equal(plain.admitted, true);
});

test('an unknown responsibility, effect or risk is refused for an unconfirmed identity', () => {
  for (const patch of [{ responsibility: 'anything' }, { effects: 'unknown' }, { risk: undefined }]) {
    const result = evidencePolicy({ responsibility: 'independent_code_review', effects: 'read_only', risk: 'medium', identity: unconfirmedIdentity, provenance: 'rollout_linked', conditions: allConditions, ...patch });
    assert.equal(result.admitted, false, JSON.stringify(patch));
  }
});

test('previous behavior holds: identityPermitsApproval and identityAdmitsOperationalProof are unchanged', () => {
  assert.equal(identityPermitsApproval(null), true);
  assert.equal(identityAdmitsOperationalProof(null), false);
  assert.equal(identityPermitsApproval(unconfirmedIdentity), false);
  assert.equal(identityPermitsApproval(confirmedIdentity), true);
});
