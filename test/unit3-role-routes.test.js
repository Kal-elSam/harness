// Stage 02 Unit 3 (odd/tasks/runtime-stage-02.md S3): one eligibility and generation policy on every routing path, for every role of the
// role catalog, through the public readTeamRoute and through `kairo team route --role X --json` against an isolated home.
// Synthetic, deterministic worlds: no provider CLI, no network, no model call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { loadProjectRoleCatalog, isGentleOwnedActor } from '../src/global/intelligence/role-catalog.js';
import { modelRoleCompatibility, roleIdsOnRead } from '../src/global/intelligence/role-registry.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';

const HOUR = 3_600_000;
const approvedAt = '2026-11-30T10:00:00Z';
const row = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  entitlement: adapterId === 'claude' ? 'allowed' : 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1, ...extra });
// One codex family with two generations: the older one is superseded with access proof of the newer (catalog lineage).
const older = row('codex', 'fam-1', { lineageKey: 'fam', generation: 1, lifecycle: 'superseded' });
const newer = row('codex', 'fam-2', { lineageKey: 'fam', generation: 2, lifecycle: 'current' });
const healthy = at => ({ quotaRemainingPercent: 90, quotaWindows: [
  { kind: '5h', remainingPercent: 90, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
  { kind: 'weekly', remainingPercent: 90, resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });

// An authority role needs a frontier-class model (its list price is the top level of its own provider): the cheap row below makes the
// family the top level there. A labor role takes the family without it. The model class comes from price position, never from a name.
const cheap = row('codex', 'mini', { priceInputPerMTok: 0.1, priceOutputPerMTok: 0.5, lineageKey: 'mini', generation: 1, lifecycle: 'current', intelligenceIndex: 20 });
const frontierSet = [{ ...older, intelligenceIndex: 60, priceInputPerMTok: 100, priceOutputPerMTok: 500 }, { ...newer, intelligenceIndex: 60, priceInputPerMTok: 100, priceOutputPerMTok: 500 }, cheap];
const modelsFor = (role, registry) => (modelRoleCompatibility(newer, role, [older, newer], registry).compatible ? [older, newer] : frontierSet);

/** Every role of the catalog a route can name, with the role the route answers for (legacy ids read as their v2 role). */
let CATALOG = {};
async function catalogRoles() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u3-catalog-')));
  try {
    CATALOG = loadProjectRoleCatalog({ projectRoot: base }).registry;
    return Object.keys(CATALOG).filter(role => !isGentleOwnedActor(role))
      .map(role => ({ requested: role, role: roleIdsOnRead(role)[0] }));
  } finally { await rm(base, { recursive: true, force: true }); }
}

async function world(t, { role, seat, pool, models = modelsFor(role, CATALOG), capacity, eligibility = { codex: { ok: true } }, modelEntitlement = {} }) {
  // The seat and the pool carry the same rows as the catalog (prices decide the model class).
  const same = candidate => models.find(model => model.modelId === candidate.modelId) ?? candidate;
  seat = same(seat);
  pool = pool.map(same);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u3-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  // A real strategy carries the capability requirement of every role of its team: the role's own definition from the catalog, unchanged (03B: the scorer needs a role
  // definition to qualify a seat; the catalog's gentle workflow roles take theirs from their source role).
  const roleCapabilities = CATALOG[role]?.capabilities ? { [role]: CATALOG[role].capabilities } : {};
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: [{ role, model: seat, assignmentSource: 'recommended' }], roleCapabilities });
  const at = Date.now();
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt, models, roles: { [role]: { pool } },
    eligibility, modelEntitlement, providerCapacity: { codex: capacity ?? healthy(at) } }));
  const route = (requested = role, deps = {}) => readTeamRoute({ role: requested, cwd: root, homeDir: home }, { teamProviders: ['codex'], now: () => Date.now(), ...deps });
  const env = { ...process.env, HARNESS_HOME: home };
  for (const key of ['KAIRO_HOST', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'OPENCODE_CLIENT']) delete env[key];
  const cli = requested => {
    const ran = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'route', '--role', requested, '--cwd', root, '--json'], { env, encoding: 'utf8' });
    return { ...ran, json: ran.stdout.trim() ? JSON.parse(ran.stdout) : null };
  };
  return { root, home, route, cli };
}

const ROLES = await catalogRoles();
// Stage 02 S4 (Unit 4): a successor with evidence of its own for the role replaces a superseded seat automatically. In this world the newer
// row's public intelligence index is such evidence only for Frontier Authority (the role's frontier rows carry it); every other role waits.
const OWN_EVIDENCE_SUCCESSOR = new Set(['Frontier Authority']);
const assertSuccession = route => {
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'fam-2');
  assert.equal(route.substitution.cause, 'generation_succession');
  assert.equal(route.substitution.quality.basis, 'router_scored_qualified');
};

test('the role catalog under test is the full catalog (every routable role, legacy ids included)', () => {
  assert.ok(ROLES.length >= 25, `${ROLES.length}`);
  for (const name of ['Builder', 'Reviewer', 'Explorer', 'Technical Lead', 'Documenter', 'Deliverer', 'Security Reviewer', 'Backend Builder']) {
    assert.ok(ROLES.some(entry => entry.requested === name), name);
  }
});

for (const { requested, role } of ROLES) {
  test(`RED ${requested}: an approved superseded seat is never selected while its newer generation is accessible; it waits for reapproval, nothing substituted`, async t => {
    const w = await world(t, { role, seat: older, pool: [older, newer] });
    const route = await w.route(requested);
    if (OWN_EVIDENCE_SUCCESSOR.has(role)) return assertSuccession(route);
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
    assert.equal(route.provider, null);
    assert.equal(route.model, null);
    assert.equal(route.blockedReason, 'generation_superseded');
    assert.equal(route.reapprovalRequired, true);
    assert.equal(route.decisionClass, 'structural_change_requires_reapproval');
    assert.equal(route.recommendation?.model?.modelId, 'fam-2', 'the current generation is recommended, never applied');
    assert.equal(route.recommendation.applied, false);
    assert.match(route.why, /approved fam-1 is superseded by lineage: a newer generation of fam with access proof \(fam-2\)/);
    const rejected = route.rejections.find(entry => entry.model === 'fam-1');
    assert.deepEqual([rejected.reason, rejected.reasonCode], ['superseded', 'generation_superseded']);
    assert.match(rejected.detail, /fam-2/);
  });

  test(`${requested}: a current-generation seat routes and the superseded peer is excluded from the distribution pool with its reason`, async t => {
    // The rows carry benchmark values in every capability a role definition asks for (the row's own indices win), so the real scorer qualifies the seat for every role
    // (03B: an approved seat is not a qualified model). The superseded-seat tests around this one keep their rows without evidence: that is their subject.
    const models = modelsFor(role, CATALOG).map(model => ({ ...EVIDENCE.measured, ...model }));
    const w = await world(t, { role, seat: newer, pool: [older, newer], models });
    for (let i = 0; i < 3; i += 1) {
      const route = await w.route(requested);
      assert.equal(route.decision, 'ROUTED', route.why);
      assert.equal(route.model.modelId, 'fam-2');
      const rejected = route.rejections.find(entry => entry.model === 'fam-1');
      assert.equal(rejected.reasonCode, 'generation_superseded');
    }
  });

  test(`${requested}: with no eligible current candidate the role waits and says why; the superseded model is never a fallback`, async t => {
    const at = Date.now();
    const exhausted = { quotaRemainingPercent: 0, quotaWindows: [{ kind: '5h', remainingPercent: 0, resetsAtIso: new Date(at + HOUR).toISOString() },
      { kind: 'weekly', remainingPercent: 50, resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] };
    const w = await world(t, { role, seat: older, pool: [older, newer], capacity: exhausted });
    const route = await w.route(requested);
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
    assert.equal(route.model, null);
    assert.equal(route.blockedReason, 'generation_superseded');
    assert.equal(route.recommendation, undefined);
    assert.match(route.why, /No current-generation candidate is eligible for .* now: codex\/fam-2: exhausted/);
  });
}

test('previous behavior: without proven access to the newer generation the older model is not superseded and still routes', async t => {
  // A Claude model needs entitlement proof: the newer generation has none, so the catalog lineage alone never retires the older one.
  // The rows carry benchmark evidence the scorer qualifies (03B: an approved seat is not a qualified model); the lineage, the prices and the access proof are unchanged.
  const old = row('claude', 'claude-sonnet-4-6', { ...EVIDENCE.measured, lineageKey: 'claude-sonnet', generation: 4.6, lifecycle: 'superseded' });
  const next = row('claude', 'claude-sonnet-5-5', { ...EVIDENCE.measured, lineageKey: 'claude-sonnet', generation: 5.5, lifecycle: 'current' });
  const at = Date.now();
  const w = await world(t, { role: 'Documenter', seat: old, pool: [old], models: [old, next], eligibility: { claude: { ok: true } },
    modelEntitlement: { claude: { 'claude-sonnet-4-6': { status: 'allowed', reason: null } } }, capacity: healthy(at) });
  const route = await w.route('Documenter', { teamProviders: ['claude'] });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-sonnet-4-6');
  assert.equal(route.blockedReason, undefined);
});

test('justified_legacy on an economic advantage alone is not an authorization: the replaced seat is not kept in ordinary selection', async t => {
  // The newer generation costs four times the list price: a material advantage of the older one over every successor (justified_legacy),
  // but a cost advantage alone never authorizes automatic use of a replaced model (B3.1a).
  const costly = { ...newer, priceInputPerMTok: 8, priceOutputPerMTok: 40 };
  // The seat and the successor carry benchmark evidence the scorer qualifies (03B: an approved seat is not a qualified model).
  const measured = model => ({ ...EVIDENCE.measured, ...model });
  const w = await world(t, { role: 'Builder', seat: measured(older), pool: [measured(older), measured(costly)], models: [measured(older), measured(costly)] });
  const route = await w.route('Builder');
  assert.notEqual(route.model?.modelId, older.modelId, 'the replaced model is not selected on cost alone');
  assert.equal(route.generationKept, undefined, 'nothing is kept by an economic classification');
  assert.equal(route.rejections?.some(entry => entry.reasonCode === 'generation_superseded' && entry.model === older.modelId) ?? false, true, 'the replaced model is rejected with its reason');
});

for (const { requested, role } of ROLES) {
  test(`RED ${requested}: kairo team route --role ${requested} --json never selects the superseded seat and names the reason`, async t => {
    const w = await world(t, { role, seat: older, pool: [older, newer] });
    const ran = w.cli(requested);
    assert.equal(ran.status, 0, ran.stderr);
    if (OWN_EVIDENCE_SUCCESSOR.has(role)) return assertSuccession(ran.json);
    assert.equal(ran.json.decision, 'WAIT_FOR_PROJECT_TEAM', ran.json.why);
    assert.equal(ran.json.role, role);
    assert.equal(ran.json.model, null);
    assert.equal(ran.json.blockedReason, 'generation_superseded');
    assert.equal(ran.json.recommendation.model.modelId, 'fam-2');
    assert.ok(ran.json.rejections.every(entry => entry.reasonCode === 'outside_band' || (typeof entry.detail === 'string' && entry.detail.length > 0)), JSON.stringify(ran.json.rejections));
  });
}
