import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildAiTeam, buildEfficientTeam } from '../src/global/intelligence/model-intelligence.js';
import { hydrateRoutingRegistry } from '../src/global/team/routing-input-cache.js';
import { qualifiedRolePool } from '../src/global/team/project-strategy.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/selector-viability/inputs.json', import.meta.url)));
const now = Date.parse(fixture.now);
const defaultRoles = ['Builder', 'Technical Lead', 'Security Reviewer', 'Test Repro Runner', 'Quality Lead', 'Explorer', 'Reviewer', 'Documenter', 'Deliverer'];
const splitRoles = ['Backend Builder', 'Frontend Builder', ...defaultRoles.slice(1)];
const balanceRoles = ['Explorer', 'Test Runner', 'Builder', 'Reviewer', 'Debugger (fix)', 'Architect'];
const common = [
  'Technical Lead|claude|claude-fable-5-1', 'Security Reviewer|claude|claude-fable-5-1',
  'Test Repro Runner|claude|claude-haiku-5-5', 'Quality Lead|claude|claude-fable-5-1',
  'Explorer|claude|claude-haiku-5-5', 'Reviewer|claude|claude-fable-5-1',
  'Documenter|claude|claude-haiku-4-5-20251001', 'Deliverer|claude|claude-haiku-4-5-20251001'
];
const c1 = ['Builder|claude|claude-fable-5-1', 'Technical Lead|claude|claude-fable-5-1', 'Security Reviewer|codex|gpt-6-astra', 'Test Repro Runner|claude|claude-haiku-5-5', 'Quality Lead|BLOCKED|reviewer_independence', 'Explorer|claude|claude-haiku-5-5', 'Reviewer|codex|gpt-6-astra', 'Documenter|claude|claude-haiku-4-5-20251001', 'Deliverer|claude|claude-haiku-4-5-20251001'];
const c2 = ['Backend Builder|codex|gpt-6.1-terra', 'Frontend Builder|codex|gpt-6.1-terra', ...common];
const c4 = ['Builder|claude|claude-fable-5-1', 'Technical Lead|claude|claude-fable-5-1', 'Security Reviewer|BLOCKED|reviewer_independence', 'Test Repro Runner|claude|claude-haiku-5-5', 'Quality Lead|BLOCKED|reviewer_independence', 'Explorer|claude|claude-haiku-5-5', 'Reviewer|BLOCKED|reviewer_independence', 'Documenter|claude|claude-haiku-4-5-20251001', 'Deliverer|claude|claude-haiku-4-5-20251001'];
const c5 = ['Builder|codex|gpt-6.1-terra', ...common];
c5[5] = 'Explorer|codex|gpt-6-luna';
const cases = [
  ['C1', defaultRoles, 'codexWeekly9', c1],
  ['C2 zero', splitRoles, 'codexWeekly0', c2],
  ['C2 nine', splitRoles, 'codexWeekly9', c2],
  ['C4', defaultRoles, 'codexWeekly0', c4],
  ['C5', defaultRoles, 'codexHealthy', c5]
];
function select(mode, roles, capacity, balance = false) {
  const registry = hydrateRoutingRegistry(fixture.registry);
  const roleCatalog = { registry: fixture.roleCatalog };
  const roleCapabilities = Object.fromEntries(roles.map(role => [role, balance ? { required: ['reasoning'] } : fixture.roleCapabilities[role]]));
  const roleBandPools = Object.fromEntries(roles.map(role => [role, qualifiedRolePool({ role, models: fixture.models, eligibility: fixture.eligibility, registry, roleCapabilities, roleCatalog }).pool]));
  if (roles === defaultRoles && capacity === 'codexWeekly0') {
    assert.deepEqual(new Set(roleBandPools.Reviewer.map(row => row.adapterId)), new Set(['claude', 'codex']));
  }
  const providerCapacity = balance ? { codex: { quotaRemainingPercent: 0, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } } : { claude: fixture.capacityScenarios.claudeHealthy, codex: fixture.capacityScenarios[capacity] };
  const options = { strictModelCap: true, teamProviders: ['claude', 'codex'], roleBandPools, roleCapabilities, roleCatalog, providerCapacity, projectDemand: fixture.projectDemand };
  return mode === 'quality' ? buildAiTeam(fixture.models, fixture.eligibility, registry, roleCapabilities, options) : buildEfficientTeam(fixture.models, fixture.eligibility, registry, options);
}
const ordered = team => team.map(row => row.primary ? `${row.role}|${row.primary.adapterId}|${row.primary.modelId}` : `${row.role}|BLOCKED|${row.failureCode}`);
for (const mode of ['quality', 'efficient']) {
  for (const [name, roles, capacity, expected] of cases) {
    test(`characterization (base 10b64c801): ${name} ${mode}`, t => {
      t.mock.method(Date, 'now', () => now);
      assert.deepEqual(ordered(select(mode, roles, capacity)), expected);
    });
  }
  test(`characterization (base 10b64c801): C3 provider balance ${mode}`, t => {
    t.mock.method(Date, 'now', () => now);
    const actual = ordered(select(mode, balanceRoles, null, true));
    assert.deepEqual(actual, ['Explorer|claude|claude-haiku-5-5', `Test Runner|codex|${mode === 'quality' ? 'gpt-6.1-terra' : 'gpt-6-luna'}`, 'Builder|claude|claude-haiku-4-5-20251001', 'Reviewer|BLOCKED|reviewer_independence', 'Debugger (fix)|claude|claude-fable-5-1', 'Architect|codex|gpt-6-astra']);
  });
}

import { harness } from './helpers/setup-harness.js';
import { tree } from './team-route-fixture.test.js';
import { createRoleAptitudeEvidenceStore } from '../src/global/intelligence/role-aptitude-evidence.js';
import { currentProbeForRole } from '../src/global/intelligence/role-aptitude-selection.js';
import { buildRoleTelemetry } from '../src/global/intelligence/role-telemetry.js';
import { roleDemandFloor } from '../src/global/intelligence/role-demand.js';
import { readProjectStrategy, writeProjectStrategy } from '../src/global/team/project-strategy-store.js';

async function rebuild(t, capacity, profile = fixture.rebuildProfile) {
  t.mock.method(Date, 'now', () => now);
  const ownedEvidenceStore = createRoleAptitudeEvidenceStore();
  for (const attempt of fixture.ownedAptitudeEvidence) {
    const probe = currentProbeForRole(attempt.role);
    assert.ok(probe);
    for (const field of ['probeId', 'probeVersion', 'validatorId', 'validatorVersion']) assert.equal(attempt[field], probe[field]);
    ownedEvidenceStore.recordAttempt({ ...attempt, accountKey: 'default' });
  }
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: {
    ownedEvidenceStore, teamProviders: ['claude', 'codex'], now: () => now,
    probeGentle: async () => ({ state: 'missing' }), recoverRuns: async () => {},
    readUsageSamples: async () => [], loadProjectRoleCatalog: () => ({ registry: fixture.roleCatalog })
  } });
  const mi = { scoredAll: fixture.models, manualSelectionScoredPool: fixture.models,
    eligibility: fixture.eligibility, registry: hydrateRoutingRegistry(fixture.registry),
    providerCapacity: { claude: fixture.capacityScenarios.claudeHealthy, codex: fixture.capacityScenarios[capacity] },
    roleTelemetry: buildRoleTelemetry(fixture.roleTelemetry, fixture.models) };
  h.service.snapshot = async () => ({ projectRoot: h.root, modelIntelligence: mi, projectStrategy: await readProjectStrategy(h.home, h.root), timeline: [] });
  const stored = { status: 'suggested', profileFingerprint: 'synthetic', bootstrapAnalyst: { adapterId: 'codex', modelId: 'gpt-6.1-terra', displayName: 'gpt-6.1-terra' },
    roleCapabilities: Object.fromEntries(defaultRoles.map(role => [role, fixture.roleCapabilities[role]])),
    analysisInputs: profile, projectTeam: [] };
  await writeProjectStrategy(h.home, h.root, stored);
  const before = [await tree(h.home), await tree(h.root)];
  let outcome;
  try { outcome = { result: await h.service.rebuildProjectTeam({ cwd: h.root }) }; }
  catch (error) { outcome = { error: { code: error.code, message: error.message, role: error.role } }; }
  assert.equal(h.counts.analyze, 0);
  assert.deepEqual([await tree(h.home), await tree(h.root)], before);
  return outcome;
}
for (const [name, capacity] of [['R1', 'codexWeekly9'], ['R2', 'codexHealthy']]) {
  test(`characterization (base 10b64c801): ${name} public rebuild`, async t => {
    const actual = await rebuild(t, capacity);
    if (name === 'R1') {
      assert.deepEqual(actual, { error: { code: 'reviewer_independence', role: 'Quality Lead', message: 'Quality Lead needs a different provider than every Builder; none is available, eligible and near-equivalent. Relative volume weight 0.2; pressure shift 0.00 (no assignment).' } });
    } else {
      assert.ok(actual.result);
      assert.equal(actual.result.applied, false);
      assert.equal(actual.result.changed, true);
      assert.equal(actual.result.strategyStatus, 'suggested');
      assert.deepEqual(actual.result.roles.map(({ role, new: next }) => next.model ? `${role}|${next.provider}|${next.model}` : `${role}|BLOCKED|${next.failureCode}`), c5);
      assert.ok(actual.result.roles.every(row => row.new.assignmentState === 'ready' && row.changed));
    }
  });
}

function sensitivitySelect(mode, capacity, evidenceRecords = [], telemetryRecords = []) {
  const registry = hydrateRoutingRegistry(fixture.registry);
  const roleCatalog = { registry: fixture.roleCatalog };
  const roleCapabilities = Object.fromEntries(defaultRoles.map(role => [role, fixture.roleCapabilities[role]]));
  const ownedEvidenceStore = createRoleAptitudeEvidenceStore();
  for (const attempt of evidenceRecords) {
    const probe = currentProbeForRole(attempt.role);
    for (const field of ['probeId', 'probeVersion', 'validatorId', 'validatorVersion']) assert.equal(attempt[field], probe[field]);
    ownedEvidenceStore.recordAttempt({ ...attempt, accountKey: 'default' });
  }
  const roleBandPools = Object.fromEntries(defaultRoles.map(role => [role, qualifiedRolePool({ role, models: fixture.models, eligibility: fixture.eligibility, registry, roleCapabilities, roleCatalog, ownedEvidenceStore }).pool]));
  const options = { strictModelCap: true, teamProviders: ['claude', 'codex'], roleBandPools, roleCapabilities, roleCatalog, ownedEvidenceStore, roleTelemetry: buildRoleTelemetry(telemetryRecords, fixture.models), providerCapacity: { claude: fixture.capacityScenarios.claudeHealthy, codex: fixture.capacityScenarios[capacity] }, projectDemand: fixture.projectDemand };
  return { pool: roleBandPools.Builder, team: mode === 'quality' ? buildAiTeam(fixture.models, fixture.eligibility, registry, roleCapabilities, options) : buildEfficientTeam(fixture.models, fixture.eligibility, registry, options) };
}
for (const mode of ['quality', 'efficient']) {
  for (const capacity of ['codexWeekly9', 'codexHealthy']) {
    test(`characterization (base 10b64c801): E1 ${capacity} ${mode}`, t => {
      t.mock.method(Date, 'now', () => now);
      const actual = sensitivitySelect(mode, capacity, fixture.sensitivity.ownedEvidenceBuilderLuna);
      assert.deepEqual(actual.pool.map(({ adapterId, modelId }) => [adapterId, modelId]), [['codex', 'gpt-6-luna']]);
      assert.deepEqual(ordered(actual.team), capacity === 'codexWeekly9' ? ['Builder|codex|gpt-6-luna', ...common] : ['Builder|codex|gpt-6-luna', ...c5.slice(1)]);
    });
  }
  for (const [name, records] of [['T1', fixture.sensitivity.telemetryBuilderTerraFail], ['T2', fixture.sensitivity.telemetryQualityLeadFableFail]]) {
    test(`characterization (base 10b64c801): ${name} ${mode}`, t => {
      t.mock.method(Date, 'now', () => now);
      const actual = sensitivitySelect(mode, 'codexHealthy', [], records);
      const expectedT1 = ['Builder|claude|claude-fable-5-1', 'Technical Lead|claude|claude-fable-5-1', 'Security Reviewer|codex|gpt-6-astra', 'Test Repro Runner|codex|gpt-6-luna', 'Quality Lead|BLOCKED|reviewer_independence', 'Explorer|codex|gpt-6-luna', 'Reviewer|codex|gpt-6-astra', 'Documenter|claude|claude-haiku-4-5-20251001', 'Deliverer|claude|claude-haiku-4-5-20251001'];
      const expectedT2 = [...c5];
      expectedT2[4] = 'Quality Lead|BLOCKED|reviewer_independence';
      assert.deepEqual(ordered(actual.team), name === 'T1' ? expectedT1 : expectedT2);
      if (name === 'T1') {
        const measured = buildRoleTelemetry(records, fixture.models).roles.Builder.get('codex::gpt-6.1-terra');
        assert.equal(measured.resultRuns, 6);
        assert.equal(measured.successRate, 0);
        assert.ok(measured.successRate < roleDemandFloor('Builder'));
        const control = sensitivitySelect(mode, 'codexHealthy');
        const hasTerra = row => row.selection.evaluated.some(candidate => candidate.candidateKey === 'codex::gpt-6.1-terra');
        assert.ok(actual.pool.some(model => model.adapterId === 'codex' && model.modelId === 'gpt-6.1-terra'));
        assert.ok(hasTerra(control.team[0]));
        assert.equal(hasTerra(actual.team[0]), false);
      }
    });
  }
}
for (const capacity of ['codexWeekly9', 'codexHealthy']) {
  test(`characterization (base 10b64c801): D1 ${capacity} public rebuild`, async t => {
    const actual = await rebuild(t, capacity, fixture.sensitivity.highDemandProfile);
    if (capacity === 'codexWeekly9') {
      assert.deepEqual(actual, { error: { code: 'reviewer_independence', role: 'Quality Lead', message: 'Quality Lead needs a different provider than every Builder; none is available, eligible and near-equivalent. Relative volume weight 0.2; pressure shift 0.00 (no assignment).' } });
    } else {
      assert.equal(actual.result.applied, false);
      assert.equal(actual.result.changed, true);
      assert.equal(actual.result.strategyStatus, 'suggested');
      assert.deepEqual(actual.result.roles.map(({ role, new: next }) => next.model ? `${role}|${next.provider}|${next.model}` : `${role}|BLOCKED|${next.failureCode}`), c5);
      assert.ok(actual.result.roles.every(row => row.new.assignmentState === 'ready' && row.changed));
      assert.match(actual.result.roles.find(row => row.role === 'Technical Lead').why, /Raised demand floor 0\.6 to 0\.65: project risk env-file-present; project architecture Layered or Clean Architecture/);
    }
  });
}
