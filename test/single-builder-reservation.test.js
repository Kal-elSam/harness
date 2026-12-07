import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAiTeam, buildEfficientTeam } from '../src/global/intelligence/model-intelligence.js';

const row = (adapterId, score) => ({ adapterId, modelId: `${adapterId}-${score}`, intelligenceIndex: 50, codingIndex: score, gpqa: score / 100, hle: score / 100, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: 'automatic' });
const a = row('claude', 80), b = row('codex', 80), low = row('codex', 20);
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const capacity = { claude: { quotaRemainingPercent: 90 }, codex: { quotaRemainingPercent: 3 } };
const caps = { required: ['reasoning', 'coding'] };

function build(mode, review, security = null) {
  const roles = { Builder: caps, Reviewer: caps, ...(security ? { 'Security Reviewer': caps } : {}) };
  const models = [a, b, ...(review.includes(low) ? [low] : [])];
  const options = { strictModelCap: true, teamProviders: ['claude', 'codex'], providerCapacity: capacity,
    roleBandPools: { Builder: [a, b], Reviewer: review, ...(security ? { 'Security Reviewer': security } : {}) } };
  return mode === 'quality' ? buildAiTeam(models, eligibility, null, roles, options)
    : buildEfficientTeam(models, eligibility, null, { ...options, roleCapabilities: roles });
}

for (const mode of ['quality', 'efficient']) {
  test(`${mode}: reserve the only viable Builder provider`, () => {
    const team = build(mode, [a]);
    assert.equal(team.find(x => x.role === 'Builder').primary.adapterId, 'codex');
    assert.equal(team.find(x => x.role === 'Reviewer').primary.adapterId, 'claude');
    assert.ok(team.every(x => x.assignmentState !== 'blocked'));
  });
  test(`${mode}: incompatible reviewer pools remain blocked`, () => {
    const team = build(mode, [a], [b]);
    assert.ok(team.some(x => x.assignmentState === 'blocked' && x.failureCode === 'reviewer_independence'));
  });
  test(`${mode}: quota chooses among viable topologies`, () => {
    const team = build(mode, [a, b]);
    assert.equal(team.find(x => x.role === 'Builder').primary.adapterId, 'claude');
    assert.equal(team.find(x => x.role === 'Reviewer').primary.adapterId, 'codex');
    assert.ok(team.every(x => x.assignmentState !== 'blocked'));
  });
  test(`${mode}: below-floor reviewer cannot establish viability`, () => {
    const team = build(mode, [a, low]);
    assert.equal(team.find(x => x.role === 'Builder').primary.adapterId, 'codex');
    assert.equal(team.find(x => x.role === 'Reviewer').primary.adapterId, 'claude');
    assert.ok(team.every(x => x.assignmentState !== 'blocked'));
  });
}

test('rebuild preserves independent review under quota pressure', async () => {
  const { harness } = await import('./helpers/setup-harness.js');
  const { writeProjectStrategy, readProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  const { createRoleAptitudeEvidenceStore } = await import('../src/global/intelligence/role-aptitude-evidence.js');
  const { currentProbeForRole } = await import('../src/global/intelligence/role-aptitude-selection.js');
  const { buildRoleTelemetry } = await import('../src/global/intelligence/role-telemetry.js');
  const store = createRoleAptitudeEvidenceStore();
  for (const model of [a, b]) {
    const probe = currentProbeForRole('Builder');
    store.recordAttempt({ adapterId: model.adapterId, modelId: model.modelId, accountKey: 'default', role: 'Builder',
      probeId: probe.probeId, probeVersion: probe.probeVersion, verdict: 'pass', origin: 'operational',
      executionKind: 'real-bridge', validatorId: probe.validatorId, validatorVersion: probe.validatorVersion });
  }
  const telemetry = buildRoleTelemetry(Array.from({ length: 5 }, () => ({ source: 'outcome', role: 'Reviewer',
    adapterId: 'codex', modelId: b.modelId, status: 'completed', at: '2026-11-13T00:00:00Z', result: 'fail' })), [a, b]);
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { ownedEvidenceStore: store,
    teamProviders: ['claude', 'codex'], probeGentle: async () => ({ state: 'missing' }), recoverRuns: async () => {} } });
  const mi = { ...h.modelIntelligence, scoredAll: [a, b], manualSelectionScoredPool: [a, b],
    eligibility, registry: null, providerCapacity: capacity, roleTelemetry: telemetry };
  h.service.snapshot = async () => ({ projectRoot: h.root, modelIntelligence: mi,
    projectStrategy: await readProjectStrategy(h.home, h.root), timeline: [] });
  await writeProjectStrategy(h.home, h.root, { status: 'suggested', profileFingerprint: 'fp-1',
    bootstrapAnalyst: { adapterId: a.adapterId, modelId: a.modelId },
    roleCapabilities: { Builder: caps, Reviewer: caps }, projectTeam: [],
    analysisInputs: { architecture: { pattern: 'Layered or Clean Architecture' }, risks: [],
      roleRequirements: [{ role: 'Builder', capabilities: ['coding'], reason: '' },
        { role: 'Reviewer', capabilities: ['reasoning', 'coding'], reason: '' }] } });
  const result = await h.service.rebuildProjectTeam({ cwd: h.root });
  assert.equal(result.applied, false);
  assert.equal(result.roles.find(x => x.role === 'Builder').new.provider, 'codex');
  assert.equal(result.roles.find(x => x.role === 'Reviewer').new.provider, 'claude');
  assert.ok(result.roles.every(x => x.new.assignmentState !== 'blocked'));
  assert.equal(h.counts.analyze, 0);
});

// Not recovered: 'single Builder reserves a viable provider across constrained review bands' and 'two Builders preserve reservation when a
// provider is quota exhausted'.
// - The first one asserts a nine-role team on two models with nothing blocked. At this base the model cap is a hard two roles per model on
//   every path, so two models seat at most four of the nine roles; the scenario cannot pass whatever the reservation does. The source's
//   single-Builder reservation also breaks the F6 B1 (c) and (d) tests (the Builder and reviewer feasibility clause owns that decision here),
//   so the reservation itself is not ported.
// - The second one asserts that both Builders sit on a provider whose quota is 0% so that the independent reviewers can use the other one.
//   The selector viability contract (test/selector-viability-characterization.test.js) states the opposite: a provider with an exhausted
//   mandatory quota window receives no executable role.
