// 03A launch 4, unit 4 (S32, AM-13): one authority for the evidence policy. The role-aptitude evidencePolicy (what a pass is worth by
// responsibility, risk and effects) is reached through the existing seat policy that default-team-bootstrap.js and default-preset.js already call.
// It states what each role's evidence could be worth (the facts are read from the role registry, never from the caller) and it never changes a tier,
// a seat, a ranking or a route. Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (the fail-open of authorization checks
// on timeout and the surviving processes after bounded()), and no guarantee here that depends on the branches those findings affect (the hook paths
// of integrations/claude-code/kairo-router/hooks/register.ts) is declared accredited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aptitudeEvidenceStatement, withAptitudeEvidence, evidencePolicy } from '../src/global/intelligence/role-aptitude-evidence.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { buildDefaultTeamBootstrap } from '../src/global/team/default-team-bootstrap.js';

test('the statement is the evidence policy read on the facts of the role registry: a read-only reviewer can use an unconfirmed pass only as review evidence', () => {
  const reviewer = aptitudeEvidenceStatement('Reviewer');
  assert.deepEqual(reviewer.facts, { responsibility: 'independent_code_review', risk: 'medium', effects: 'read_only' });
  assert.deepEqual([reviewer.unconfirmedPass.admitted, reviewer.unconfirmedPass.use, reviewer.unconfirmedPass.qualifiesModel], [true, 'review_evidence', false]);
  assert.equal(reviewer.confirmedPass.use, 'aptitude');
});

test('a role with an implicit risk, a writer and a deliverer need the confirmed identity: the caller cannot lower them', () => {
  const security = aptitudeEvidenceStatement('Security Reviewer');
  assert.equal(security.facts.risk, 'high');
  assert.deepEqual(security.unconfirmedPass.reasons, ['risk_requires_confirmed_identity']);
  const builder = aptitudeEvidenceStatement('Builder');
  assert.deepEqual(builder.facts, { responsibility: 'operational_accreditation', risk: 'high', effects: 'writes' });
  assert.deepEqual(builder.unconfirmedPass.reasons, ['confirmed_identity_required', 'risk_requires_confirmed_identity', 'effects_not_read_only']);
  assert.equal(aptitudeEvidenceStatement('Deliverer').unconfirmedPass.admitted, false);
  assert.deepEqual(aptitudeEvidenceStatement('Not A Role').unconfirmedPass.admitted, false, 'an unknown role is never admitted');
});

test('the existing seat policy carries the statement and nothing else changes (one authority, no parallel policy)', () => {
  const seat = { tier: 'recommended', confidence: 'low', sources: [{ id: 's' }], reason: 'r' };
  const wrapped = withAptitudeEvidence(() => seat);
  const verdict = wrapped({ role: 'Reviewer', capabilities: {}, adapterId: 'codex', modelId: 'alpha-1' });
  const { aptitude, ...rest } = verdict;
  assert.deepEqual(rest, seat);
  assert.deepEqual(aptitude, aptitudeEvidenceStatement('Reviewer'));
});

test('buildDefaultTeamBootstrap: the wrapped policy puts the statement on every seat verdict and keeps the same seats, tiers and ranking', () => {
  const roleCatalog = loadProjectRoleCatalog({ projectRoot: null });
  const scored = (adapterId, modelId, score) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: score, codingIndex: score + 30, gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1 });
  const models = [scored('codex', 'alpha-1', 50), scored('codex', 'alpha-2', 50), scored('claude', 'beta-1', 49), scored('claude', 'beta-2', 49)];
  const base = { models, eligibility: { codex: { ok: true }, claude: { ok: true } }, roleCatalog, teamProviders: ['codex', 'claude'],
    providerCapacity: { codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } } };
  const policy = () => ({ tier: 'recommended', confidence: 'low', sources: [] });
  const plain = buildDefaultTeamBootstrap({ ...base, evidencePolicy: policy });
  const wrapped = buildDefaultTeamBootstrap({ ...base, evidencePolicy: withAptitudeEvidence(policy) });
  const key = seat => [seat.role, seat.provider, seat.modelId, seat.evidence.tier];
  assert.deepEqual(wrapped.team.map(key), plain.team.map(key));
  assert.ok(wrapped.team.length > 0);
  for (const seat of wrapped.team) assert.deepEqual(seat.evidence.aptitude, aptitudeEvidenceStatement(seat.role), seat.role);
  for (const seat of plain.team) assert.equal(seat.evidence.aptitude, undefined, 'without the wrapper a seat carries no statement (previous behavior)');
});

test('the policy itself is untouched: an unconfirmed pass is not admitted for operational accreditation', () => {
  const verdict = evidencePolicy({ role: 'Reviewer', responsibility: 'operational_accreditation', risk: 'low', effects: 'read_only', provenance: 'rollout_linked',
    conditions: Object.fromEntries(['verifiedProvider', 'knownAuthorship', 'independentContext', 'readOnlyPermissions', 'exactCommit', 'reproducibleFindings'].map(name => [name, true])) });
  assert.deepEqual([verdict.admitted, verdict.reasons], [false, ['confirmed_identity_required']]);
});
