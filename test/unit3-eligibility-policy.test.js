// Stage 02 Unit 3 (odd/tasks/runtime-stage-02.md S3): evidence counts per responsibility, every refusal carries a concrete reason, and the
// distribution pool, the bootstrap team and the analyst recommendation apply the same generation exclusion as ordinary selection.
// Synthetic, deterministic evidence: the aptitude records are in-memory store rows, never a real execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRoleAptitudeEvidenceStore } from '../src/global/intelligence/role-aptitude-evidence.js';
import { currentProbeForRole } from '../src/global/intelligence/role-aptitude-selection.js';
import { cheapestQualifiedAlternative, roleQualificationReasons } from '../src/global/intelligence/model-intelligence.js';
import { roleIdsOnRead } from '../src/global/intelligence/role-registry.js';
import { loadProjectRoleCatalog, isGentleOwnedActor } from '../src/global/intelligence/role-catalog.js';
import { computeBootstrapAnalystCatalog, qualifiedRolePool } from '../src/global/team/project-strategy.js';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';

const HOUR = 3_600_000;
const row = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  entitlement: adapterId === 'claude' ? 'allowed' : 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, ...extra });
const identity = (modelId, probe, confidence = 'confirmed') => confidence === 'confirmed'
  ? { requestedModelId: modelId, servedModelId: modelId, identitySource: 'provider_output', identityConfidence: 'confirmed', provider: 'codex', adapterVersion: null, probeId: probe.probeId, probeVersion: probe.probeVersion }
  : { requestedModelId: modelId, servedModelId: null, identitySource: 'none', identityConfidence: 'unconfirmed', provider: 'codex', adapterVersion: null, probeId: probe.probeId, probeVersion: probe.probeVersion };
/** A validated real-bridge pass of `role`'s own probe for `model` (synthetic store row; it does not represent an execution). */
function passFor(store, model, role, confidence = 'confirmed') {
  const probe = currentProbeForRole(role);
  store.recordAttempt({ adapterId: model.adapterId, modelId: model.modelId, accountKey: 'default', role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion,
    validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, verdict: 'pass', origin: 'operational', executionKind: 'real-bridge',
    startedAt: '2026-11-19T01:16:27.294Z', finishedAt: '2026-11-19T01:16:59.813Z', durationMs: 32119, cost: null, failedChecks: [], identity: identity(model.modelId, probe, confidence) });
  return probe;
}

let BUILDERS = new Set();
async function catalogRoles() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u3-policy-catalog-')));
  try {
    const registry = loadProjectRoleCatalog({ projectRoot: base }).registry;
    BUILDERS = new Set(Object.keys(registry).filter(role => registry[role]?.builder === true));
    return [...new Set(Object.keys(registry).filter(role => !isGentleOwnedActor(role)).map(role => roleIdsOnRead(role)[0]))];
  } finally { await rm(base, { recursive: true, force: true }); }
}
const ROLES = await catalogRoles();
const qualifies = (models, role, store) => {
  const seen = [];
  cheapestQualifiedAlternative(models, { codex: { ok: true } }, createCapabilityRegistry(), { role, priceCatalog: models, ownedEvidenceStore: store,
    accept: model => { seen.push(model.modelId); return false; } });
  return seen;
};

test('evidence counts per responsibility: a confirmed pass of a role probe qualifies that role and no other role of the catalog', () => {
  const probed = ROLES.filter(role => currentProbeForRole(role));
  assert.ok(probed.includes('Builder') && probed.includes('Reviewer'), probed.join(', '));
  for (const owner of probed) {
    const model = row('codex', 'proved', { evidenceStatus: 'unscored' });
    const store = createRoleAptitudeEvidenceStore();
    const probe = passFor(store, model, owner);
    for (const role of ROLES) {
      const sameEvidence = currentProbeForRole(role)?.probeId === probe.probeId;
      assert.deepEqual(qualifies([model], role, store), sameEvidence ? ['proved'] : [], `${owner} evidence for ${role}`);
      const reason = roleQualificationReasons([model], createCapabilityRegistry(), { role, ownedEvidenceStore: store }).get('codex::proved');
      if (sameEvidence) assert.equal(reason.qualified, true, `${role}`);
      else {
        assert.equal(reason.qualified, false, `${role}`);
        assert.ok(reason.code && reason.detail, `${owner} evidence for ${role}: ${JSON.stringify(reason)}`);
      }
    }
  }
});

test('RED: an unconfirmed served identity never qualifies, and the reason says so with the probe, its date and the identity source', () => {
  const model = row('codex', 'gpt-x', { evidenceStatus: 'unscored' });
  const store = createRoleAptitudeEvidenceStore();
  passFor(store, model, 'Builder', 'unconfirmed');
  assert.deepEqual(qualifies([model], 'Builder', store), []);
  const reason = roleQualificationReasons([model], createCapabilityRegistry(), { role: 'Builder', ownedEvidenceStore: store }).get('codex::gpt-x');
  assert.equal(reason.qualified, false);
  assert.equal(reason.code, 'no_public_evidence');
  assert.match(reason.detail, /builder\.apply-fix-v1 v1 \(2026-11-19T01:16:59\.813Z\) pass has a served identity that is unconfirmed \(requested gpt-x, served unknown, source none, provider codex\): it stays pending and never qualifies/);
});

// ---------- concrete reasons through readTeamRoute, every role ----------

async function twoProviderWorld(t, role) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u3-reasons-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  const builder = row('claude', 'cl-b');
  const seat = row('codex', 'cx-seat', { utility: 1 });
  const extra = [row('claude', 'cl-other'), row('codex', 'cx-other')];
  // A Builder-class role is the team's Builder itself (on claude, reviewed from codex); every other role sits on codex next to a claude Builder.
  const team = BUILDERS.has(role) ? [{ role, model: builder, assignmentSource: 'recommended' }, { role: 'Reviewer', model: seat, assignmentSource: 'recommended' }]
    : [{ role: 'Builder', model: builder, assignmentSource: 'recommended' }, { role, model: seat, assignmentSource: 'recommended' }];
  const approvedAt = '2026-11-30T10:00:00Z';
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: team });
  const at = Date.now();
  const windows = { quotaRemainingPercent: 90, quotaWindows: [{ kind: '5h', remainingPercent: 90, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
    { kind: 'weekly', remainingPercent: 90, resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] };
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  // The provider eligibility carries a quota note: it must never stand in for a capability or independence reason.
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt, models: [builder, seat, ...extra],
    roles: Object.fromEntries(team.map(entry => [entry.role, { pool: [entry.model] }])),
    eligibility: { codex: { ok: true, reason: 'Codex 5h window is limited (4% left)' }, claude: { ok: true, reason: 'Claude note' } },
    modelEntitlement: { claude: { 'cl-b': { status: 'allowed', reason: null }, 'cl-other': { status: 'allowed', reason: null } } },
    providerCapacity: { codex: windows, claude: windows } }));
  return readTeamRoute({ role, cwd: root, homeDir: home }, { teamProviders: ['claude', 'codex'], now: () => Date.now() });
}

for (const role of ROLES) {
  test(`RED ${role}: every refused candidate carries its own concrete reason; a provider note never explains an unqualified candidate`, async t => {
    const route = await twoProviderWorld(t, role);
    assert.ok(Array.isArray(route.rejections) && route.rejections.length, `${route.decision}: ${route.why}`);
    for (const entry of route.rejections) {
      // `outside band` names its own cause (the role-class band, reasonCode outside_band); every other refusal states its reason in `detail`.
      if (entry.reason === 'outside band') { assert.equal(entry.reasonCode, 'outside_band'); continue; }
      assert.equal(typeof entry.detail, 'string', JSON.stringify(entry));
      assert.ok(entry.detail.length > 0, JSON.stringify(entry));
      if (entry.reason === 'unqualified') assert.doesNotMatch(entry.detail, /Codex 5h window is limited|Claude note/, JSON.stringify(entry));
    }
    for (const entry of route.rejections.filter(item => item.reasonCode === 'independence_veto')) assert.match(entry.detail, /needs a provider outside every Builder provider \(claude\)/);
    for (const entry of route.rejections.filter(item => item.reasonCode === 'provider_unity_veto')) assert.match(entry.detail, /All Builders must use claude; codex is reserved for independent review/);
    for (const entry of route.rejections.filter(item => item.reasonCode === 'not_in_qualified_set')) assert.match(entry.detail, /no measurement for any required capability|decided among|demand floor|comparable|public benchmark|has no capability definition/);
  });
}

// ---------- the other routing paths: distribution pool, bootstrap team, analyst recommendation ----------

const older = row('codex', 'fam-1', { lineageKey: 'fam', generation: 1, lifecycle: 'superseded' });
const newer = row('codex', 'fam-2', { lineageKey: 'fam', generation: 2, lifecycle: 'current' });

test('RED distribution pool (qualifiedRolePool): a superseded model is out of every role pool and reported with its reason', () => {
  for (const role of ROLES) {
    const store = createRoleAptitudeEvidenceStore();
    const probe = currentProbeForRole(role);
    if (!probe) continue;
    passFor(store, { ...older, evidenceStatus: 'unscored' }, role);
    passFor(store, { ...newer, evidenceStatus: 'unscored' }, role);
    const models = [{ ...older, evidenceStatus: 'unscored' }, { ...newer, evidenceStatus: 'unscored' }];
    const result = qualifiedRolePool({ role, models, eligibility: { codex: { ok: true } }, registry: createCapabilityRegistry(), ownedEvidenceStore: store });
    assert.deepEqual(result.pool.map(model => model.modelId), ['fam-2'], role);
    assert.deepEqual(result.generationExcluded.map(model => [model.modelId, model.reason]), [['fam-1', 'generation_superseded']], role);
    assert.match(result.generationExcluded[0].detail, /fam-2/);
  }
});

test('previous behavior of qualifiedRolePool: without a superseded row the pool is unchanged and carries no new field', () => {
  const store = createRoleAptitudeEvidenceStore();
  const current = row('codex', 'solo', { evidenceStatus: 'unscored' });
  passFor(store, current, 'Builder');
  const result = qualifiedRolePool({ role: 'Builder', models: [current], eligibility: { codex: { ok: true } }, registry: createCapabilityRegistry(), ownedEvidenceStore: store });
  assert.deepEqual(result.pool.map(model => model.modelId), ['solo']);
  assert.equal('generationExcluded' in result, false);
  assert.deepEqual(Object.keys(result).sort(), ['all', 'note', 'pool']);
});

test('RED bootstrap route (no strategy): the provisional team applies the generation exclusion and reports it', () => {
  const aa = (model, level) => ({ ...model, intelligenceIndex: level, codingIndex: level, agenticIndex: level, gpqa: .6, hle: .1 });
  const models = [aa(older, 60), aa(newer, 58)];
  const route = resolveProjectRoute({ role: 'Builder', strategy: null, models, priceCatalog: models, eligibility: { codex: { ok: true } }, modelEntitlement: {},
    teamProviders: ['codex'], providerCapacity: {}, registry: null });
  const excluded = route.bootstrap.excluded.filter(entry => entry.modelId === 'fam-1');
  assert.equal(excluded.length, 1, JSON.stringify(route.bootstrap.excluded));
  assert.equal(excluded[0].reason, 'generation_superseded');
  assert.ok(route.bootstrap.team.every(seat => seat.modelId !== 'fam-1'), JSON.stringify(route.bootstrap.team));
});

test('RED analyst recommendation: a superseded model is never starred or tagged; it stays listed as a manual choice with its reason', () => {
  const aa = (model, level) => ({ ...model, slug: model.modelId, intelligenceIndex: level, codingIndex: level, agenticIndex: level, gpqa: .6, hle: .1 });
  // Equal evidence (no material advantage, so no justified_legacy): before the policy the older row took the star by its key order.
  const scoredAll = [aa(older, 60), aa(newer, 60)];
  const catalog = computeBootstrapAnalystCatalog({ scoredAll, eligibility: { codex: { ok: true } }, registry: null, teamProviders: ['codex'] });
  const old = catalog.models.find(model => model.modelId === 'fam-1');
  assert.ok(old, 'the catalog keeps the superseded row as a manual choice');
  assert.equal(old.recommendationTags.length, 0);
  assert.equal(old.generation.superseded, true);
  assert.match(old.generation.detail, /fam-2/);
  assert.notEqual(catalog.recommendedModel?.modelId, 'fam-1');
});
