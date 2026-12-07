// Stage 02 Unit 4 (odd/tasks/runtime-stage-02.md S4): the approved team fixes scope, responsibilities, permissions and policies, not a
// frozen combination of models. Compatible substitution inside the approved policy is automatic and recorded; a material change (a provider
// outside the approved team) keeps its approval requirement; a superseded seat takes a successor only with its own evidence; a valid current
// assignment is kept against an equivalent peer (hysteresis). Through the public readTeamRoute against isolated homes. Synthetic,
// deterministic worlds: no provider CLI, no network, no model call, no probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { loadProjectRoleCatalog, isGentleOwnedActor } from '../src/global/intelligence/role-catalog.js';
import { modelRoleCompatibility, roleIdsOnRead } from '../src/global/intelligence/role-registry.js';
import { createRoleAptitudeEvidenceStore } from '../src/global/intelligence/role-aptitude-evidence.js';
import { currentProbeForRole } from '../src/global/intelligence/role-aptitude-selection.js';
import { ASSIGNMENT_HYSTERESIS } from '../src/global/team/route-substitution.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';

const HOUR = 3_600_000;
const approvedAt = '2026-11-30T10:00:00Z';
const row = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  entitlement: adapterId === 'claude' ? 'allowed' : 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1, ...extra });
// Each provider offers the same three price levels; the role class comes from price position inside the provider, never from a name.
// Claude rows use recognized model lines (billing verifies the line); codex rows are synthetic ids.
const NAMES = { codex: { s: 'codex-s', d: 'codex-d', l: 'codex-l' }, claude: { s: 'claude-sonnet-5-5', d: 'claude-opus-5-5', l: 'claude-haiku-5-5' } };
// The catalog rows carry benchmark values in every capability a role definition asks for, so the real scorer qualifies them for every role (03B: an approved seat
// is not a qualified model); the price levels and the indices keep their values. The superseded-family rows below stay without evidence on purpose.
const tiers = provider => [
  row(provider, NAMES[provider].s, { ...EVIDENCE.measured, priceInputPerMTok: 2, priceOutputPerMTok: 10, intelligenceIndex: 40 }),
  row(provider, NAMES[provider].d, { ...EVIDENCE.measured, priceInputPerMTok: 100, priceOutputPerMTok: 500, intelligenceIndex: 60 }),
  row(provider, NAMES[provider].l, { ...EVIDENCE.measured, priceInputPerMTok: 0.1, priceOutputPerMTok: 0.5, intelligenceIndex: 20 })];
const CATALOG_ROWS = [...tiers('codex'), ...tiers('claude')];
const allowed = Object.fromEntries(tiers('claude').map(model => [model.modelId, { status: 'allowed', reason: null }]));
const windows = (at, percent) => ({ quotaRemainingPercent: percent, quotaWindows: [
  { kind: '5h', remainingPercent: percent, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
  { kind: 'weekly', remainingPercent: Math.max(percent, 50), resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });

let REGISTRY = {};
async function catalogRoles() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u4-catalog-')));
  try {
    REGISTRY = loadProjectRoleCatalog({ projectRoot: base }).registry;
    // One entry per responsibility (legacy ids read as their v2 role); the v2 id itself is requested when the catalog lists it.
    const byRole = new Map();
    for (const requested of Object.keys(REGISTRY).filter(role => !isGentleOwnedActor(role))) {
      const role = roleIdsOnRead(requested)[0];
      if (!byRole.has(role) || requested === role) byRole.set(role, { requested, role });
    }
    return [...byRole.values()];
  } finally { await rm(base, { recursive: true, force: true }); }
}
const ROLES = await catalogRoles();
/** The first price level of `provider` the role accepts (standard, then demanding, then light). */
const seatFor = (role, provider, rows = CATALOG_ROWS) => tiers(provider).find(model => modelRoleCompatibility(model, role, rows, REGISTRY).compatible);

/**
 * One isolated project and home. `team` is the approved projectTeam; `cache` overrides the routing inputs; `runs` are run records
 * (the role's launch history); `deps` reach readTeamRoute.
 */
async function world(t, { team, roles, models = CATALOG_ROWS, capacity, eligibility = { codex: { ok: true }, claude: { ok: true } }, modelEntitlement = { claude: allowed }, structure, runs = [] }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u4-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  // A real strategy carries the capability requirement of every role of its team: here the role's own definition from the catalog, unchanged (03B: the scorer needs a
  // role definition to qualify a seat; the catalog's gentle workflow roles take theirs from their source role).
  const roleCapabilities = Object.fromEntries(team.map(seat => [seat.role, REGISTRY[seat.role]?.capabilities]).filter(([, capabilities]) => capabilities));
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: team, roleCapabilities, ...(structure ? { structure } : {}) });
  const at = Date.now();
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt, models, roles, eligibility, modelEntitlement,
    providerCapacity: capacity ?? { codex: windows(at, 90), claude: windows(at, 90) } }));
  const records = runs.map(run => ({ ...run, cwd: root }));
  const route = (role, deps = {}, args = {}) => readTeamRoute({ role, cwd: root, homeDir: home, ...args },
    { teamProviders: ['codex', 'claude'], now: () => Date.now(), listRunRecords: async () => records, ...deps });
  return { root, home, route, at };
}

async function readStrategyFiles(home) {
  const { readdir } = await import('node:fs/promises');
  const out = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/strategy/i.test(entry.name)) out.push([path, await readFile(path, 'utf8')]);
    }
  }
  await walk(home);
  return out;
}

// --- Substitution for every role when quota makes the approved configuration non-viable --------------------------------------------------

for (const { requested, role } of ROLES) {
  test(`${requested}: an exhausted approved provider is substituted by the best eligible alternative on another approved provider, recorded, scope and permissions unchanged`, async t => {
    const seat = seatFor(role, 'codex'), alt = seatFor(role, 'claude');
    assert.ok(seat && alt, `${role} has a compatible model on both providers`);
    const at = Date.now();
    const w = await world(t, { team: [{ role, model: seat, assignmentSource: 'recommended' }], roles: { [role]: { pool: [seat, alt] } },
      capacity: { codex: windows(at, 0), claude: windows(at, 90) } });
    const before = await readStrategyFiles(w.home);
    assert.ok(before.some(([path]) => path.endsWith('project-strategy.json')), 'the approved strategy file is read');
    const route = await w.route(requested);
    assert.equal(route.decision, 'ROUTED', route.why);
    assert.equal(route.role, role, 'the responsibility is unchanged');
    assert.equal(route.provider, 'claude');
    assert.equal(route.model.modelId, alt.modelId);
    assert.equal(route.decisionClass, 'task_dynamic_selection');
    assert.equal(route.substitution.cause, 'quota_reroute');
    assert.deepEqual(route.substitution.approvedModel, { provider: 'codex', modelId: seat.modelId });
    assert.deepEqual(route.substitution.scope, { kind: 'this_task', persisted: false });
    assert.ok(route.substitution.enablingPolicy.id && route.substitution.enablingPolicy.summary, 'the enabling policy is named');
    assert.match(route.why, new RegExp(`${seat.modelId}.*${alt.modelId}`), 'never silent: the route names the approved and the selected model');
    assert.equal(route.reapprovalRequired, undefined, 'a compatible substitution needs no per-model approval');
    assert.deepEqual(await readStrategyFiles(w.home), before, 'the approved team on disk is unchanged');
  });
}

test('availability: an approved provider that cannot run is substituted across providers with its reason (Builder and Reviewer)', async t => {
  for (const role of ['Builder', 'Reviewer']) {
    const seat = seatFor(role, 'codex'), alt = seatFor(role, 'claude');
    const w = await world(t, { team: [{ role, model: seat, assignmentSource: 'recommended' }], roles: { [role]: { pool: [seat, alt] } },
      eligibility: { codex: { ok: false, reason: 'codex CLI not installed', cause: 'not_installed' }, claude: { ok: true } } });
    const route = await w.route(role);
    assert.equal(route.decision, 'ROUTED', route.why);
    assert.equal(route.model.modelId, alt.modelId);
    assert.equal(route.substitution.cause, 'availability_fallback');
    assert.match(route.why, /codex CLI not installed/);
  }
});

test('capacity returns: every alternative is evaluated again (distribution covers both providers); nothing waits for reapproval', async t => {
  const role = 'Builder';
  const seat = seatFor(role, 'codex'), alt = seatFor(role, 'claude');
  const at = Date.now();
  const runs = [1, 2, 3].map(index => ({ role, agentId: 'claude', model: alt.modelId, state: 'completed', startedAt: new Date(at - index * HOUR).toISOString() }));
  const w = await world(t, { team: [{ role, model: seat, assignmentSource: 'recommended' }], roles: { [role]: { pool: [seat, alt] } }, runs });
  const route = await w.route(role);
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.deepEqual(Object.keys(route.distribution.targets).sort(), [`claude/${alt.modelId}`, `codex/${seat.modelId}`]);
  assert.equal(route.reapprovalRequired, undefined);
  // Previous behavior: capacity rotation keeps its own approved policy; hysteresis never overrides it (ASSIGNMENT_HYSTERESIS.scope).
  assert.equal(route.distribution.applied, true);
  assert.notEqual(route.assignmentSource, 'hysteresis');
});

// --- Hysteresis: a valid current assignment is kept against an equivalent peer ----------------------------------------------------------

test('the hysteresis policy is explicit: equivalence is the price band, and only the named reasons move a valid assignment', () => {
  assert.equal(ASSIGNMENT_HYSTERESIS.equivalence, 'same_price_band');
  // D1 (2026-12-07): a held assignment demonstrably less efficient than the re-evaluated pick (utility beyond the role band) also moves.
  assert.deepEqual([...ASSIGNMENT_HYSTERESIS.sufficientReasons], ['assignment_not_viable', 'different_price_band', 'utility_beyond_near_equivalence_band']);
  assert.equal(ASSIGNMENT_HYSTERESIS.scope, 'routes_without_capacity_rotation');
  assert.ok(ASSIGNMENT_HYSTERESIS.windowMs > 0);
});

async function hysteresisWorld(t, { role = 'Builder', alt, claudePercent = 90, lastRunAgo = HOUR, models } = {}) {
  const seat = seatFor(role, 'codex');
  alt ??= seatFor(role, 'claude');
  const at = Date.now();
  // A one-member pool runs no capacity rotation; the persisted fallback is the approved policy's own alternative.
  const runs = [{ role, agentId: 'claude', model: alt.modelId, state: 'completed', startedAt: new Date(at - lastRunAgo).toISOString() }];
  const w = await world(t, { team: [{ role, model: seat, fallback: alt, assignmentSource: 'recommended' }], roles: { [role]: { pool: [seat] } },
    capacity: { codex: windows(at, 90), claude: windows(at, claudePercent) }, runs, ...(models ? { models } : {}) });
  return { ...w, seat, alt };
}

test('RED capacity returns without rotation: the valid current substitute in the same price band is kept, recorded; no forced return', async t => {
  const w = await hysteresisWorld(t);
  const route = await w.route('Builder');
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, w.alt.modelId);
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  assert.equal(route.substitution.cause, 'assignment_hysteresis');
  assert.equal(route.substitution.reasonCode, 'assignment_kept');
  assert.equal(route.substitution.enablingPolicy.id, 'assignment-hysteresis');
  const evidence = route.substitution.evidence.find(entry => entry.kind === 'hysteresis');
  assert.deepEqual(evidence.current, { provider: 'claude', modelId: w.alt.modelId });
  assert.equal(evidence.band, 'standard');
  assert.match(route.why, /keeps its current assignment/);
});

test('hysteresis: a current assignment that stopped being viable is a sufficient reason; the re-evaluation returns the approved seat', async t => {
  const w = await hysteresisWorld(t, { claudePercent: 0 });
  const route = await w.route('Builder');
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, w.seat.modelId);
  assert.equal(route.decisionClass, 'approved_composition');
});

test('hysteresis: a current assignment in another price band is a sufficient reason (peers are equivalent only inside a band)', async t => {
  const w = await hysteresisWorld(t, { alt: tiers('claude').find(model => model.modelId === NAMES.claude.l) });
  const route = await w.route('Builder');
  assert.equal(route.model.modelId, w.seat.modelId, route.why);
  assert.equal(route.decisionClass, 'approved_composition');
});

// D1 (2026-12-07, odd/tasks/kairo-runtime-mvp.md L113): "La histéresis debe evitar cambios innecesarios, pero nunca mantener una
// asignación demostrablemente ineficiente." The held assignment yields when its utility trails the re-evaluated pick by more than
// the role's nearEquivalenceBand; inside the band it is still kept.
test('D1 hysteresis: a held assignment whose utility trails the re-evaluated pick beyond the role band yields, recorded with both utilities', async t => {
  const alt = { ...seatFor('Builder', 'claude'), utility: 0.5 };
  const w = await hysteresisWorld(t, { alt, models: CATALOG_ROWS.map(model => model.modelId === alt.modelId ? alt : model) });
  const route = await w.route('Builder');
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, w.seat.modelId);
  assert.notEqual(route.assignmentSource, 'hysteresis');
  assert.deepEqual(route.hysteresis.yielded, { reason: 'utility_beyond_near_equivalence_band', held: { provider: 'claude', modelId: w.alt.modelId },
    heldUtility: 0.5, reevaluated: { provider: 'codex', modelId: w.seat.modelId }, reevaluatedUtility: 1, band: 0.06 });
  assert.match(route.why, /trails the re-evaluated .* beyond the Builder near-equivalence band/);
});

test('D1 hysteresis: a held assignment whose utility is inside the role band is still kept', async t => {
  const alt = { ...seatFor('Builder', 'claude'), utility: 0.97 };
  const w = await hysteresisWorld(t, { alt, models: CATALOG_ROWS.map(model => model.modelId === alt.modelId ? alt : model) });
  const route = await w.route('Builder');
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, w.alt.modelId);
  assert.equal(route.assignmentSource, 'hysteresis');
  assert.equal(route.hysteresis, undefined);
});

// D1: "Recomponer preventivamente los equipos": capacity distribution runs even when no provider reports a known quota; unknown
// quota counts as not pressured (underQuotaPressure), and the distribution itself reports the unknown capacity.
test('D1 distribution runs when every candidate quota is unknown', async t => {
  const role = 'Builder';
  const seat = seatFor(role, 'codex'), alt = seatFor(role, 'claude');
  const w = await world(t, { team: [{ role, model: seat, assignmentSource: 'recommended' }], roles: { [role]: { pool: [seat, alt] } }, capacity: {} });
  const route = await w.route(role);
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.ok(route.distribution, 'the distribution ran');
  assert.deepEqual(Object.keys(route.distribution.targets).sort(), [`claude/${alt.modelId}`, `codex/${seat.modelId}`]);
  assert.match(route.distribution.reason, /capacity: "unknown"/);
});

test('hysteresis: an assignment older than the run-history window is not current', async t => {
  const w = await hysteresisWorld(t, { lastRunAgo: ASSIGNMENT_HYSTERESIS.windowMs + HOUR });
  const route = await w.route('Builder');
  assert.equal(route.model.modelId, w.seat.modelId, route.why);
});

// --- Material change: a provider outside the approved team keeps its approval requirement ------------------------------------------------

test('RED material change: a provider the approved team does not include is never substituted in automatically; the role waits and says why', async t => {
  const role = 'Builder';
  const seat = seatFor(role, 'codex'), alt = seatFor(role, 'claude');
  const at = Date.now();
  const w = await world(t, { team: [{ role, model: seat, assignmentSource: 'recommended' }], roles: { [role]: { pool: [seat, alt] } },
    capacity: { codex: windows(at, 0), claude: windows(at, 90) }, structure: { teamProviders: ['codex'] } });
  const route = await w.route(role);
  assert.notEqual(route.provider, 'claude', route.why);
  assert.notEqual(route.decision, 'ROUTED');
  const refused = route.rejections.find(entry => entry.model === alt.modelId);
  assert.equal(refused.reasonCode, 'material_change');
  assert.match(refused.detail, /claude is not a provider of the approved team \(codex\); adding a provider is a material change that requires approval/);
});

test('previous behavior: with every provider inside the approved team the same substitution is automatic', async t => {
  const role = 'Builder';
  const seat = seatFor(role, 'codex'), alt = seatFor(role, 'claude');
  const at = Date.now();
  const w = await world(t, { team: [{ role, model: seat, assignmentSource: 'recommended' }], roles: { [role]: { pool: [seat, alt] } },
    capacity: { codex: windows(at, 0), claude: windows(at, 90) }, structure: { teamProviders: ['claude', 'codex'] } });
  const route = await w.route(role);
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, alt.modelId);
});

// --- Superseded approved seat: a successor only with its own evidence ---------------------------------------------------------------------

const older = row('codex', 'fam-1', { lineageKey: 'fam', generation: 1, lifecycle: 'superseded' });
const newer = row('codex', 'fam-2', { lineageKey: 'fam', generation: 2, lifecycle: 'current' });
const identity = (modelId, probe, confidence) => confidence === 'confirmed'
  ? { requestedModelId: modelId, servedModelId: modelId, identitySource: 'provider_output', identityConfidence: 'confirmed', provider: 'codex', adapterVersion: null, probeId: probe.probeId, probeVersion: probe.probeVersion }
  : { requestedModelId: modelId, servedModelId: null, identitySource: 'none', identityConfidence: 'unconfirmed', provider: 'codex', adapterVersion: null, probeId: probe.probeId, probeVersion: probe.probeVersion };
/** A validated real-bridge pass of `role`'s own probe for `model` (a synthetic store row; it does not represent an execution). */
function passFor(store, model, role, confidence = 'confirmed') {
  const probe = currentProbeForRole(role);
  store.recordAttempt({ adapterId: model.adapterId, modelId: model.modelId, accountKey: 'default', role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion,
    validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, verdict: 'pass', origin: 'operational', executionKind: 'real-bridge',
    startedAt: '2026-11-19T01:16:27.294Z', finishedAt: '2026-11-19T01:16:59.813Z', durationMs: 32119, cost: null, failedChecks: [], identity: identity(model.modelId, probe, confidence) });
}
async function supersededWorld(t, role, store) {
  const w = await world(t, { team: [{ role, model: older, assignmentSource: 'recommended' }], roles: { [role]: { pool: [older, newer] } }, models: [older, newer],
    eligibility: { codex: { ok: true } }, modelEntitlement: {}, capacity: { codex: windows(Date.now(), 90) } });
  return () => w.route(role, { teamProviders: ['codex'], ownedEvidenceStore: store });
}

for (const role of ['Builder', 'Reviewer']) {
  test(`RED ${role}: a superseded approved seat is replaced automatically by a successor that qualifies for ${role} with its own evidence, recorded`, async t => {
    const store = createRoleAptitudeEvidenceStore();
    passFor(store, newer, role);
    const route = await (await supersededWorld(t, role, store))();
    assert.equal(route.decision, 'ROUTED', route.why);
    assert.equal(route.model.modelId, 'fam-2');
    assert.equal(route.reapprovalRequired, undefined);
    assert.equal(route.decisionClass, 'task_dynamic_selection');
    assert.equal(route.substitution.cause, 'generation_succession');
    assert.equal(route.substitution.reasonCode, 'generation_superseded');
    assert.equal(route.substitution.enablingPolicy.id, 'generation-succession');
    assert.equal(route.substitution.quality.basis, 'router_scored_qualified', 'its own evidence, never inherited from the predecessor');
    assert.match(route.why, /fam-2 replaces the approved fam-1 .*superseded/);
  });

  test(`RED ${role}: a successor without evidence of its own for ${role} is never taken; the role waits and says why`, async t => {
    const route = await (await supersededWorld(t, role, createRoleAptitudeEvidenceStore()))();
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
    assert.equal(route.model, null);
    assert.equal(route.blockedReason, 'generation_superseded');
    assert.equal(route.recommendation?.model?.modelId, 'fam-2');
    assert.equal(route.recommendation.applied, false);
    assert.match(route.why, new RegExp(`No eligible model qualifies for ${role} with evidence of its own: fam-2 has none for ${role}; an approved model's aptitude is never inherited\\.`));
  });
}

test('RED evidence for another responsibility and an unconfirmed identity never make a successor', async t => {
  const other = createRoleAptitudeEvidenceStore();
  passFor(other, newer, 'Builder');
  const reviewer = await (await supersededWorld(t, 'Reviewer', other))();
  assert.equal(reviewer.decision, 'WAIT_FOR_PROJECT_TEAM', reviewer.why);
  assert.match(reviewer.why, /fam-2 has none for Reviewer/);
  const unconfirmed = createRoleAptitudeEvidenceStore();
  passFor(unconfirmed, newer, 'Builder', 'unconfirmed');
  const builder = await (await supersededWorld(t, 'Builder', unconfirmed))();
  assert.equal(builder.decision, 'WAIT_FOR_PROJECT_TEAM', builder.why);
  assert.equal(builder.model, null);
});
