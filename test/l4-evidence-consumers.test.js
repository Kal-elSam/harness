// 03A launch 4, unit 5 (S32, AM-13): the offline aptitude plan coverage is a consumer of the one evidence policy (role-aptitude-evidence.js
// evidencePolicy: what a pass is worth by responsibility, risk and effects, the same policy the seat policy of default-team-bootstrap.js and
// default-preset.js reaches). Each role states what its evidence could be worth, from the facts of the role registry; no tier, seat or route
// changes and `evidencePolicy.final` stays false. Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (the fail-open of
// authorization checks on timeout and the surviving processes after bounded()), and no guarantee here that depends on the branches those findings
// affect (the hook paths of integrations/claude-code/kairo-router/hooks/register.ts) is declared accredited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aptitudeEvidenceStatement } from '../src/global/intelligence/role-aptitude-evidence.js';
import { buildAptitudeCoverage } from '../src/global/intelligence/role-aptitude-offline.js';

test('the offline plan coverage states the evidence policy per role and stays a planning statement (final: false)', () => {
  const coverage = buildAptitudeCoverage({ plan: { roles: [], blockers: [] }, candidates: {}, teamProviders: ['codex'], identityCapabilities: {} });
  for (const row of [...coverage.seats, ...coverage.onDemand]) {
    assert.deepEqual(row.evidence, aptitudeEvidenceStatement(row.role), row.role);
  }
  assert.equal(coverage.seats.find(row => row.role === 'Builder').evidence.unconfirmedPass.admitted, false);
  assert.equal(coverage.evidencePolicy.final, false);
  assert.equal(coverage.evidencePolicy.policy, 'role-aptitude-evidence.evidencePolicy');
  assert.equal(coverage.seats.find(row => row.role === 'Builder').risk.requiredEvidence, 'own_probe_pass', 'previous behavior: the required evidence by risk is unchanged');
});

