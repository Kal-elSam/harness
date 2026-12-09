// Stage 02 L10 point B (odd/tasks/runtime-stage-02.md L10, L12): the rule that qualifies a role stays unchanged in stage 02, but the route
// names the kind of evidence behind its pick. A role probe pass with a confirmed served-model identity is `confirmed`; a qualification on
// public benchmark scores (the public intelligence index) is `indirect`, never confirmed aptitude; anything else is `insufficient`.
// Additive only: who routes and every existing field stay as they were. Through the public readTeamRoute and `kairo team route --json`
// against isolated homes. Synthetic, deterministic worlds: no provider CLI, no network, no model call, no probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { createRoleAptitudeEvidenceStore } from '../src/global/intelligence/role-aptitude-evidence.js';
import { currentProbeForRole } from '../src/global/intelligence/role-aptitude-selection.js';
import { EVIDENCE_KIND, qualificationEvidence } from '../src/global/intelligence/eligibility-view.js';

const HOUR = 3_600_000;
const approvedAt = '2026-11-30T10:00:00Z';
const row = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  entitlement: 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1, ...extra });
const older = row('codex', 'fam-1', { lineageKey: 'fam', generation: 1, lifecycle: 'superseded' });
const newer = row('codex', 'fam-2', { lineageKey: 'fam', generation: 2, lifecycle: 'current' });
// An authority role needs the top price level of its provider; the cheap row makes the family that level. Only these rows carry a public
// intelligence index, so only the authority world qualifies a model on public evidence.
const cheap = row('codex', 'mini', { priceInputPerMTok: 0.1, priceOutputPerMTok: 0.5, lineageKey: 'mini', generation: 1, lifecycle: 'current', intelligenceIndex: 20 });
const frontier = [{ ...older, intelligenceIndex: 60, priceInputPerMTok: 100, priceOutputPerMTok: 500 }, { ...newer, intelligenceIndex: 60, priceInputPerMTok: 100, priceOutputPerMTok: 500 }, cheap];
const windows = at => ({ quotaRemainingPercent: 90, quotaWindows: [
  { kind: '5h', remainingPercent: 90, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
  { kind: 'weekly', remainingPercent: 90, resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });

// `continuity`: the seat is a standard seat, an existing continuity policy (03B: an approved seat is not a qualified model, so a seat the scorer cannot qualify routes only under a policy).
const STANDARD = { version: 'kairo.standard-team/v1', generatedAt: '2026-10-22T10:00:00Z' };
async function world(t, { role, seat, pool, models, continuity = false }) {
  const same = candidate => models.find(model => model.modelId === candidate.modelId) ?? candidate;
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-evidence-kind-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: [{ role, model: same(seat), assignmentSource: 'recommended', ...(continuity ? { standard: STANDARD } : {}) }] });
  const at = Date.now();
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt, models, roles: { [role]: { pool: pool.map(same) } },
    eligibility: { codex: { ok: true } }, modelEntitlement: {}, providerCapacity: { codex: windows(at) } }));
  const route = (deps = {}) => readTeamRoute({ role, cwd: root, homeDir: home }, { teamProviders: ['codex'], now: () => Date.now(), ...deps });
  const env = { ...process.env, HARNESS_HOME: home };
  for (const key of ['KAIRO_HOST', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'OPENCODE_CLIENT']) delete env[key];
  const cli = () => {
    const ran = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'route', '--role', role, '--cwd', root, '--json'], { env, encoding: 'utf8' });
    return { ...ran, json: ran.stdout.trim() ? JSON.parse(ran.stdout) : null };
  };
  return { route, cli };
}

const identity = (modelId, probe, confidence) => confidence === 'confirmed'
  ? { requestedModelId: modelId, servedModelId: modelId, identitySource: 'provider_output', identityConfidence: 'confirmed', provider: 'codex', adapterVersion: null, probeId: probe.probeId, probeVersion: probe.probeVersion }
  : { requestedModelId: modelId, servedModelId: null, identitySource: 'none', identityConfidence: 'unconfirmed', provider: 'codex', adapterVersion: null, probeId: probe.probeId, probeVersion: probe.probeVersion };
/** A validated pass of `role`'s own probe for `model` (a synthetic store row; it does not represent an execution). */
function storeWithPass(model, role, confidence) {
  const store = createRoleAptitudeEvidenceStore();
  const probe = currentProbeForRole(role);
  store.recordAttempt({ adapterId: model.adapterId, modelId: model.modelId, accountKey: 'default', role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion,
    validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, verdict: 'pass', origin: 'operational', executionKind: 'real-bridge',
    startedAt: '2026-11-19T01:16:27.294Z', finishedAt: '2026-11-19T01:16:59.813Z', durationMs: 32119, cost: null, failedChecks: [], identity: identity(model.modelId, probe, confidence) });
  return store;
}

test('the evidence kinds and their mapping from the qualification reason are explicit', () => {
  assert.deepEqual({ ...EVIDENCE_KIND }, { CONFIRMED: 'confirmed', INDIRECT: 'indirect', INSUFFICIENT: 'insufficient' });
  assert.equal(qualificationEvidence({ qualified: true, code: 'owned_evidence_pass', detail: null }).evidenceKind, 'confirmed');
  assert.equal(qualificationEvidence({ qualified: true, code: 'owned_evidence_pass', detail: null }).basis, 'role_probe');
  assert.equal(qualificationEvidence({ qualified: true, code: 'public_evidence', detail: null }).evidenceKind, 'indirect');
  assert.equal(qualificationEvidence({ qualified: true, code: 'public_evidence', detail: null }).basis, 'public_intelligence_index');
  const missing = qualificationEvidence({ qualified: false, code: 'capability_unmeasured', detail: 'no measurement' });
  assert.deepEqual([missing.evidenceKind, missing.basis, missing.reasonCode], ['insufficient', null, 'capability_unmeasured']);
  assert.deepEqual([qualificationEvidence(null).evidenceKind, qualificationEvidence(null).reasonCode], ['insufficient', 'unevaluated']);
  // A qualified flag with an unknown code is never promoted to confirmed or indirect.
  assert.equal(qualificationEvidence({ qualified: true, code: 'something_else' }).evidenceKind, 'insufficient');
});

test('RED Frontier Authority qualified on the public intelligence index reports indirect evidence, never confirmed aptitude (readTeamRoute)', async t => {
  const w = await world(t, { role: 'Frontier Authority', seat: older, pool: [older, newer], models: frontier });
  const route = await w.route({ ownedEvidenceStore: createRoleAptitudeEvidenceStore() });
  // The rule is unchanged: the successor still routes on its own public evidence (L6).
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'fam-2');
  assert.equal(route.substitution.quality.basis, 'router_scored_qualified');
  assert.equal(route.qualificationEvidence?.evidenceKind, 'indirect');
  assert.equal(route.qualificationEvidence.basis, 'public_intelligence_index');
  assert.equal(route.qualificationEvidence.reasonCode, 'public_evidence');
  assert.match(route.qualificationEvidence.detail, /not confirmed aptitude/);
});

test('RED kairo team route --json reports the indirect evidence kind for Frontier Authority', async t => {
  const w = await world(t, { role: 'Frontier Authority', seat: older, pool: [older, newer], models: frontier });
  const ran = w.cli();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.json.decision, 'ROUTED', ran.json.why);
  assert.equal(ran.json.qualificationEvidence?.evidenceKind, 'indirect');
  assert.equal(ran.json.qualificationEvidence.basis, 'public_intelligence_index');
});

test('RED a role probe pass with a confirmed identity reports confirmed evidence', async t => {
  const w = await world(t, { role: 'Builder', seat: older, pool: [older, newer], models: [older, newer] });
  const route = await w.route({ ownedEvidenceStore: storeWithPass(newer, 'Builder', 'confirmed') });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'fam-2');
  assert.equal(route.qualificationEvidence?.evidenceKind, 'confirmed');
  assert.equal(route.qualificationEvidence.basis, 'role_probe');
  assert.equal(route.qualificationEvidence.reasonCode, 'owned_evidence_pass');
});

test('RED a routed approved seat without measured evidence, or with only an unconfirmed probe identity, reports insufficient evidence', async t => {
  const w = await world(t, { role: 'Builder', seat: newer, pool: [newer], models: [older, newer], continuity: true });
  for (const store of [createRoleAptitudeEvidenceStore(), storeWithPass(newer, 'Builder', 'unconfirmed')]) {
    const route = await w.route({ ownedEvidenceStore: store });
    assert.equal(route.decision, 'ROUTED', route.why);
    assert.equal(route.model.modelId, 'fam-2');
    assert.equal(route.qualificationEvidence?.evidenceKind, 'insufficient');
    assert.equal(route.qualificationEvidence.basis, null);
    assert.notEqual(route.qualificationEvidence.reasonCode, 'owned_evidence_pass');
  }
});

test('previous behavior: a waiting route keeps its decision and carries no evidence kind', async t => {
  const w = await world(t, { role: 'Builder', seat: older, pool: [older, newer], models: [older, newer] });
  const route = await w.route({ ownedEvidenceStore: createRoleAptitudeEvidenceStore() });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.model, null);
  assert.equal(route.blockedReason, 'generation_superseded');
  assert.equal('qualificationEvidence' in route, false);
});
