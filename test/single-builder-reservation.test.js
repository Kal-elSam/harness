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
  const options = { strictModelCap: true, teamProviders: ['claude', 'codex'], providerCapacity: capacity, builderReviewerFeasibility: false,
    roleBandPools: { Builder: [a, b], Reviewer: review, ...(security ? { 'Security Reviewer': security } : {}) } };
  return mode === 'quality' ? buildAiTeam(models, eligibility, null, roles, options)
    : buildEfficientTeam(models, eligibility, null, { ...options, roleCapabilities: roles });
}

for (const mode of ['quality', 'efficient']) {
  test(`${mode}: reserve the only viable Builder provider`, () => {
    const team = build(mode, [a]);
    const builder = team.find(x => x.role === 'Builder');
    assert.equal(builder.primary.adapterId, 'codex');
    assert.match(builder.reason, /Builder provider reservation: .*codex/);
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

test('single Builder reserves the viable provider under weekly reserve pressure across review bands', () => {
  const roles = { Builder: caps, Reviewer: caps, 'Quality Lead': caps };
  const options = { strictModelCap: true, teamProviders: ['claude', 'codex'], builderReviewerFeasibility: false,
    roleBandPools: { Builder: [a, b], Reviewer: [a, b], 'Quality Lead': [a] }, providerCapacity: {
      claude: { quotaRemainingPercent: 90, quotaWindows: [{ kind: 'weekly', remainingPercent: 90, paceFactor: .85 }] },
      codex: { quotaRemainingPercent: 9, quotaWindows: [{ kind: 'session', remainingPercent: 95, paceFactor: .94 },
        { kind: 'weekly', remainingPercent: 9, paceFactor: 2 }] }
    } };
  for (const team of [buildAiTeam([a, b], eligibility, null, roles, options),
    buildEfficientTeam([a, b], eligibility, null, { ...options, roleCapabilities: roles })]) {
    const builder = team.find(entry => entry.role === 'Builder');
    assert.equal(builder.primary.adapterId, 'codex');
    assert.match(builder.reason, /Builder provider reservation: .*codex/);
    for (const role of ['Reviewer', 'Quality Lead']) assert.equal(team.find(entry => entry.role === role).primary.adapterId, 'claude');
    assert.ok(team.every(entry => entry.assignmentState !== 'blocked'));
  }
});
