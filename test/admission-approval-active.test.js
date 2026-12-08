import test from 'node:test';
import { seedClaudeAccess } from './helpers/claude-access.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harness } from './helpers/setup-harness.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { assertCompatibleProjectTeam, buildProjectStrategy } from '../src/global/team/project-strategy.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { structuralSnapshot } from '../src/global/team/team-recovery.js';

// Slice D2 (S101): approval sites V1 to V4. They read the project file alone (approval has no hook caller), retire only
// under the enabled configuration, and never count as admission applied: approving a team is not applying the contract.
const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0', activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };
const eligibility = { codex: { ok: true }, claude: { ok: true } };
const models = ['codex', 'claude'].flatMap(adapterId => [1, 4, 10].map((price, index) => ({
  adapterId, modelId: `${adapterId}-${index}`, displayName: `${adapterId}-${index}`, accessMode: 'automatic',
  intelligenceIndex: [40, 50, 60][index], codingIndex: 90 + index, gpqa: .80 + index * .03, hle: .70 + index * .03,
  priceInputPerMTok: price, priceOutputPerMTok: price })));
for (let index = 0; index < 4; index++) models.push({ ...models[0], modelId: `low-reference-${index}`, intelligenceIndex: 10 + index, codingIndex: 10 + index });
const requirements = roles => Object.fromEntries(roles.map(role => [role, { required: ['reasoning'] }]));
const active = projectTeam => ({ status: 'active', orchestrator: { source: 'host' }, projectTeam });
const BOTH = ['codex', 'claude'];

async function root(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kairo-d2-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, '.kairo'));
  await writeFile(join(dir, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Data Builder', description: 'Builds data pipelines', extends: 'Builder' }] }));
  return dir;
}

test('V1: a split-provider Builder team is refused today and accepted only with the contract active', async t => {
  const roleCatalog = loadProjectRoleCatalog({ projectRoot: await root(t) });
  const split = active([{ role: 'Builder', model: models[0] }, { role: 'Data Builder', model: models[3] }]);
  assert.throws(() => assertCompatibleProjectTeam(split, models, roleCatalog, null, 'default', BOTH), error => error.code === 'reviewer_independence' && /no split-provider team can be approved/.test(error.message));
  for (const value of [undefined, false, 'true', 1, {}]) {
    assert.throws(() => assertCompatibleProjectTeam(split, models, roleCatalog, null, 'default', BOTH, { admissionActive: value }), error => error.code === 'reviewer_independence', String(value));
  }
  assert.doesNotThrow(() => assertCompatibleProjectTeam(split, models, roleCatalog, null, 'default', BOTH, { admissionActive: true }));
});

test('V2: a Reviewer on a Builder provider is refused today and accepted only with the contract active', () => {
  const sameProvider = active([{ role: 'Builder', model: models[0] }, { role: 'Reviewer', model: models[2] }]);
  assert.throws(() => assertCompatibleProjectTeam(sameProvider, models, null, null, 'default', BOTH), error => error.code === 'reviewer_independence' && error.role === 'Reviewer');
  assert.throws(() => assertCompatibleProjectTeam(sameProvider, models, null, null, 'default', BOTH, { admissionActive: 'true' }), error => error.code === 'reviewer_independence');
  assert.doesNotThrow(() => assertCompatibleProjectTeam(sameProvider, models, null, null, 'default', BOTH, { admissionActive: true }));
});

test('formation keeps the same errors: buildProjectStrategy never seats a same-provider Reviewer or a split team', () => {
  const rows = models.map(model => model.adapterId === 'claude' ? { ...model, evidenceStatus: 'unscored', intelligenceIndex: null, codingIndex: null } : model);
  // CHANGED 2026-12-08 (one effective independence policy). Old pin: the Security Reviewer's same-provider alternative, which the selector seats when no other
  // provider is viable, made formation throw because approval refused it. New contract: it is formed (labelled alternative); the typed refusal stays for the
  // explicit security-critical requirement (assessment level 5), where acceptance stays pending.
  const profile = { fingerprint: 'd2', roleRequirements: ['Backend Builder', 'Security Reviewer'].map(role => ({ role, capabilities: ['reasoning'] })),
    demandAssessment: { categories: { actionsAndSecurity: { level: 5 } } } };
  assert.throws(() => buildProjectStrategy(profile, { scoredAll: rows, eligibility }, { model: models[0] }),
    error => error.code === 'reviewer_independence' && /Security Reviewer.*different provider/i.test(error.message));
});

async function approval(t, { team, contract }) {
  const dir = await root(t);
  const strategy = { ...active(team), status: 'suggested', roleCapabilities: requirements(team.map(row => row.role)) };
  const h = await harness({ strategy, serviceDeps: { teamProviders: BOTH, env: {}, loadProjectRoleCatalog: () => loadProjectRoleCatalog({ projectRoot: dir }) } });
  t.after(() => Promise.all([rm(h.root, { recursive: true, force: true }), rm(h.home, { recursive: true, force: true })]));
  // Access policy: an absent Claude entry is no evidence, so the sandbox carries allowed entries written by the store's own writer.
  const access = await seedClaudeAccess(h.home, models.filter(model => model.adapterId === 'claude').map(model => model.modelId));
  Object.assign(h.modelIntelligence, { scoredAll: models, manualSelectionScoredPool: models, eligibility, claudeEntitlement: access.claude });
  const path = admissionContractPath(h.home, h.root);
  if (contract !== undefined) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof contract === 'string' ? contract : JSON.stringify(contract));
  }
  const approve = () => h.service.approveProjectStrategy({ cwd: h.root });
  return { h, path, approve };
}
const REVIEW_ON_BUILDER = [{ role: 'Builder', model: models[0], assignmentSource: 'recommended' }, { role: 'Reviewer', model: models[2], assignmentSource: 'recommended' }];

test('V3 and V4: approval refuses a same-provider Reviewer under absent, disabled and corrupt configuration with identical reasons', async t => {
  const reasons = [];
  for (const contract of [undefined, { ...CONTRACT, enabled: false }, '{not json', { ...CONTRACT, schema: 'other' }]) {
    const a = await approval(t, { team: REVIEW_ON_BUILDER, contract });
    const before = JSON.stringify(a.h.store.strategy);
    const result = await a.approve();
    assert.equal(result.ok, false, JSON.stringify(contract));
    assert.match(result.reasons.join(' '), /Reviewer: needs a different provider than every Builder; no same-provider review can be approved\./);
    assert.equal(JSON.stringify(a.h.store.strategy), before);
    assert.equal(a.h.counts.strategyWrites, 0);
    reasons.push(JSON.stringify(result.reasons));
  }
  assert.equal(new Set(reasons).size, 1);
});

test('V3 and V4: with the contract enabled, approval no longer refuses on provider independence and changes nothing else', async t => {
  const a = await approval(t, { team: REVIEW_ON_BUILDER, contract: CONTRACT });
  const contractBefore = await readFile(a.path, 'utf8');
  const result = await a.approve();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(a.h.store.strategy.status, 'active');
  assert.equal(a.h.counts.strategyWrites, 1);
  assert.equal(await readFile(a.path, 'utf8'), contractBefore, 'approval never edits the contract file');
  assert.equal(a.h.store.strategy.admissionContract, undefined, 'approval stores no admission credit');
  assert.equal(JSON.stringify(a.h.store.strategy).includes('"admissionContract"'), false);
});

test('V3: a split Builder team is approved only under the enabled contract; other gates still apply', async t => {
  const split = [{ role: 'Builder', model: models[0], assignmentSource: 'recommended' }, { role: 'Data Builder', model: models[3], assignmentSource: 'recommended' }];
  const refused = await approval(t, { team: split });
  const refusal = await refused.approve();
  assert.equal(refusal.ok, false);
  assert.match(refusal.reasons.join(' '), /All Builders must use one provider so review can use the other\./);
  const accepted = await approval(t, { team: split, contract: CONTRACT });
  const result = await accepted.approve();
  assert.equal(result.ok, true, JSON.stringify(result));
  // An unrelated blocker still blocks under the contract: an unavailable assignment is refused as before.
  const unavailable = await approval(t, { team: split, contract: CONTRACT });
  unavailable.h.modelIntelligence.eligibility = { codex: { ok: false, reason: 'codex sandbox unavailable' }, claude: { ok: true } };
  const blocked = await unavailable.approve();
  assert.equal(blocked.ok, false);
  assert.match(blocked.reasons.join(' '), /codex sandbox unavailable|unavailable/i);
  assert.doesNotMatch(blocked.reasons.join(' '), /All Builders must use one provider/);
});

test('reform carry-over: an old same-provider review override stays refused unless the contract is enabled', async t => {
  const build = async contract => {
    const strategy = { ...active([
      { role: 'Backend Builder', model: models[0], assignmentSource: 'override', overrideEvidence: models[0] },
      { role: 'Reviewer', model: models[2], assignmentSource: 'override', overrideEvidence: models[2] }
    ]), approvedAt: '2026-10-29T12:00:00.000Z', roleCapabilities: requirements(['Backend Builder', 'Reviewer']),
      bootstrapAnalyst: models[2], profileFingerprint: 'fp-1',
      structure: structuralSnapshot({ roles: ['Backend Builder', 'Reviewer'], teamProviders: ['codex'], eligibility, models: models.slice(0, 3) }) };
    const h = await harness({ strategy });
    t.after(() => Promise.all([rm(h.root, { recursive: true, force: true }), rm(h.home, { recursive: true, force: true })]));
    Object.assign(h.modelIntelligence, { scoredAll: models, manualSelectionScoredPool: models, eligibility });
    if (contract) {
      const path = admissionContractPath(h.home, h.root);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(contract));
    }
    return h;
  };
  const off = await build(null);
  const before = JSON.stringify(off.store.strategy);
  await assert.rejects(() => off.service.reformTeamOnStructuralChange({ projectRoot: off.root }), error => error.code === 'reviewer_independence');
  assert.equal(JSON.stringify(off.store.strategy), before);
  assert.equal(off.counts.strategyWrites, 0);
  // S122: an enabled file without an effective activation record keeps V2 (the real caller refuses exactly as when inactive).
  const enabledOnly = await build({ ...CONTRACT, activation: undefined });
  await assert.rejects(() => enabledOnly.service.reformTeamOnStructuralChange({ projectRoot: enabledOnly.root }), error => error.code === 'reviewer_independence');
  assert.equal(enabledOnly.counts.strategyWrites, 0);
  const on = await build(CONTRACT);
  const result = await on.service.reformTeamOnStructuralChange({ projectRoot: on.root });
  assert.equal(result.outcome, 'reformed');
  assert.equal(on.counts.strategyWrites, 1);
});

test('G4 reform carry-over: a split-Builder override stays refused when inactive and is carried when the contract is enabled', async t => {
  const build = async contract => {
    const strategy = { ...active([
      { role: 'Builder', model: models[0], assignmentSource: 'override', overrideEvidence: models[0] },
      { role: 'Data Builder', model: models[3], assignmentSource: 'override', overrideEvidence: models[3] }
    ]), approvedAt: '2026-10-29T12:00:00.000Z', roleCapabilities: requirements(['Builder', 'Data Builder']),
      bootstrapAnalyst: models[2], profileFingerprint: 'fp-1',
      structure: structuralSnapshot({ roles: ['Builder', 'Data Builder'], teamProviders: ['codex'], eligibility, models: models.slice(0, 3) }) };
    const h = await harness({ strategy, serviceDeps: { teamProviders: BOTH } });
    t.after(() => Promise.all([rm(h.root, { recursive: true, force: true }), rm(h.home, { recursive: true, force: true })]));
    await mkdir(join(h.root, '.kairo'));
    await writeFile(join(h.root, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Data Builder', description: 'Builds data pipelines', extends: 'Builder' }] }));
    Object.assign(h.modelIntelligence, { scoredAll: models, manualSelectionScoredPool: models, eligibility });
    if (contract) {
      const path = admissionContractPath(h.home, h.root);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(contract));
    }
    return h;
  };
  const off = await build(null);
  const before = JSON.stringify(off.store.strategy);
  await assert.rejects(() => off.service.reformTeamOnStructuralChange({ projectRoot: off.root }),
    error => error.code === 'reviewer_independence' && /no split-provider team can be approved/.test(error.message));
  assert.equal(JSON.stringify(off.store.strategy), before, 'inactive: nothing written');
  assert.equal(off.counts.strategyWrites, 0);
  // S122: enabled without an effective activation record keeps V1 at the real caller.
  const enabledOnly = await build({ ...CONTRACT, activation: undefined });
  await assert.rejects(() => enabledOnly.service.reformTeamOnStructuralChange({ projectRoot: enabledOnly.root }),
    error => error.code === 'reviewer_independence' && /no split-provider team can be approved/.test(error.message));
  assert.equal(enabledOnly.counts.strategyWrites, 0);
  const on = await build(CONTRACT);
  const result = await on.service.reformTeamOnStructuralChange({ projectRoot: on.root });
  assert.equal(result.outcome, 'reformed');
  assert.equal(on.counts.strategyWrites, 1);
  const carried = on.store.strategy.projectTeam.filter(row => ['Builder', 'Data Builder'].includes(row.role)).map(row => [row.role, row.model.adapterId, row.assignmentSource]);
  assert.deepEqual(carried, [['Builder', 'codex', 'override'], ['Data Builder', 'claude', 'override']]);
});
