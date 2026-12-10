// Trusted quota before adaptive routing (odd/tasks/runtime-stage-02.md S2), through the public readTeamRoute: the routing snapshot
// (the cached capacity) can say quota unknown while trusted observations exist. The route integrates those observations, keeps a
// newer snapshot, keeps every untrusted row out of the availability decision, and never touches the launch authority.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendObservedWindows, readUsageSamples, usageSamplesPath } from '../src/global/observability/usage-samples.js';
import { accountLedgerPath, authorityKeyPath, issueGrant } from '../src/global/team/launch-authority.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTaskAdmissionInputs, readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';
import { TRANSPORT_DELIVERY_REFUSAL } from '../src/global/hosts/transport-agents.js';

const MIN = 60000;
const HOUR = 3600000;
const ROLE = 'Documenter';
const approvedAt = '2026-11-30T10:00:00Z';
// The row carries the benchmark values the real scorer needs to qualify it for the role (03B: an approved seat is not a qualified model); the other values keep their data.
const model = (adapterId, modelId) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  utility: 1, ...EVIDENCE.qualified, intelligenceIndex: 50, gpqa: 1, hle: 1, priceInputPerMTok: 3, priceOutputPerMTok: 3 });
const seat = model('codex', 'x1');
const windows = (fiveHour, weekly, at) => ({ quotaRemainingPercent: Math.min(fiveHour, weekly), quotaWindows: [
  { kind: '5h', remainingPercent: fiveHour, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
  { kind: 'weekly', remainingPercent: weekly, resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });

async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-trusted-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: [{ role: ROLE, model: seat, assignmentSource: 'recommended' }] });
  const writeCache = async (providerCapacity, generatedAt = Date.now()) => {
    const path = routingInputCachePath(home, root);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt, approvedAt, models: [seat],
      roles: { [ROLE]: { pool: [seat] } }, eligibility: { codex: { ok: true } }, modelEntitlement: {}, providerCapacity }));
  };
  const observe = (fiveHour, weekly, { at = Date.now(), exhausted } = {}) => appendObservedWindows(home, 'codex', [
    { window: '5h', remainingPercent: fiveHour, resetsAt: at + 2 * HOUR, exhausted },
    { window: 'weekly', remainingPercent: weekly, resetsAt: at + 100 * HOUR, exhausted }], { now: () => at, source: 'codex-app-server' });
  const route = (deps = {}) => readTeamRoute({ role: ROLE, cwd: root, homeDir: home }, { teamProviders: ['codex'], now: () => Date.now(), ...deps });
  return { root, home, writeCache, observe, route };
}

test('RED: the snapshot says quota unknown while a trusted observation says exhausted; the route does not launch the exhausted provider', async t => {
  const f = await fixture(t);
  await f.writeCache({ codex: {} });
  await f.observe(40, 40, { exhausted: true });
  const route = await f.route();
  assert.notEqual(route.decision, 'ROUTED', route.why);
  assert.equal(route.provider, null);
  assert.equal(route.admission.decision, 'wait');
  assert.match(route.admission.reason, /provider exhausted \(trusted observation/);
  assert.ok(Number.isFinite(route.admission.waitUntil));
});

test('the snapshot says quota unknown while trusted observations exist: the admission reads the observed windows', async t => {
  const f = await fixture(t);
  await f.writeCache({ codex: {} });
  await f.observe(90, 80);
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'x1');
  // Stage 02 Unit 2: no task-cost history, so the observed windows admit by availability (no constant percentage is charged).
  assert.match(route.admission.reason, /Admitted by availability: no task-cost history \(unknown amount\); 5h 90% and weekly 80% are available/);
});

test('previous behavior: a snapshot newer than the observations stands, and untrusted rows never decide availability', async t => {
  const f = await fixture(t);
  const at = Date.now();
  await f.observe(5, 5, { at: at - 2 * MIN });
  await f.writeCache({ codex: windows(90, 80, at) }, at);
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED');
  assert.match(route.admission.reason, /Admitted by availability: no task-cost history \(unknown amount\); 5h 90%/, 'the newer snapshot decides, not the older observation');

  // Legacy rows (no source) keep feeding history but prove nothing: a snapshot that says unknown stays unknown.
  const g = await fixture(t);
  await g.writeCache({ codex: {} });
  const path = usageSamplesPath(g.home, 'codex');
  await mkdir(dirname(path), { recursive: true });
  const legacy = (window, reset) => JSON.stringify({ provider: 'codex', window, remainingPercent: 1, resetsAt: Date.now() + reset, timestamp: Date.now() - MIN });
  await writeFile(path, `${legacy('5h', 2 * HOUR)}\n${legacy('weekly', 100 * HOUR)}\n`);
  const kept = await g.route();
  assert.equal(kept.decision, 'ROUTED');
  assert.match(kept.admission.reason, /Quota unknown; retaining qualified candidate/);
});

// The routed effort reads the trusted effective capacity, not the raw cached quota: a raw value the trusted observation supersedes
// never lowers (or keeps) the effort on its own.
test('RED: effort follows the trusted effective capacity, not a raw cached quota the observation supersedes', async t => {
  const baseline = await fixture(t);
  await baseline.writeCache({ codex: windows(90, 80, Date.now()) });
  const healthy = await baseline.route();
  assert.equal(healthy.decision, 'ROUTED', healthy.why);

  // Raw cache says 10% left (no windows); the newer trusted observation says healthy: the effort stays the healthy one.
  const raw = await fixture(t);
  await raw.writeCache({ codex: { quotaRemainingPercent: 10 } }, Date.now() - 2 * MIN);
  await raw.observe(90, 80);
  const routed = await raw.route();
  assert.equal(routed.decision, 'ROUTED', routed.why);
  assert.equal(routed.effort, healthy.effort);
  assert.doesNotMatch(routed.effortReason, /quota 10% left/);

  // The reverse: raw cache says 90% (no windows); the newer trusted observation says 10%: the effort is lowered from the trusted value.
  const tight = await fixture(t);
  await tight.writeCache({ codex: { quotaRemainingPercent: 90 } }, Date.now() - 2 * MIN);
  await tight.observe(10, 10);
  const lowered = await tight.route();
  assert.equal(lowered.decision, 'ROUTED', lowered.why);
  assert.match(lowered.effortReason, /codex quota 10% left lowers it/);
});

test('previous behavior: with no trusted observation the effort reads the cached quota as before', async t => {
  const f = await fixture(t);
  await f.writeCache({ codex: windows(20, 20, Date.now()) });
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.match(route.effortReason, /codex quota 20% left lowers it/);
});

test('previous behavior of readTaskAdmissionInputs: the samples are the stored rows and an untrusted store leaves the capacity unchanged', async t => {
  const f = await fixture(t);
  const now = Date.now();
  const rows = [{ provider: 'codex', window: '5h', remainingPercent: 30, resetsAt: now + HOUR, timestamp: now - MIN }];
  const capacity = { codex: windows(60, 60, now) };
  const inputs = await readTaskAdmissionInputs(f.home, [], [], ['codex', 'codex'], now, { readUsageSamples: async () => rows, providerCapacity: capacity });
  assert.deepEqual(inputs.samples, rows);
  assert.deepEqual(inputs.providerCapacity, capacity);
  assert.deepEqual(inputs.capacity, capacity);
  assert.deepEqual(inputs.admissionLedger, []);
  const plain = await readTaskAdmissionInputs(f.home, [], [], ['codex'], now, { readUsageSamples: async () => rows });
  assert.equal('providerCapacity' in plain, false);
  assert.deepEqual(await readUsageSamples(f.home, 'codex', { now: () => now }), [], 'nothing was written to the store');
});

test('a route query writes nothing to the launch authority: no ledger, no key, and an existing ledger keeps its bytes', async t => {
  const f = await fixture(t);
  await f.writeCache({ codex: {} });
  await f.observe(90, 80);
  await f.route();
  assert.equal(existsSync(accountLedgerPath(f.home)), false);
  assert.equal(existsSync(dirname(accountLedgerPath(f.home))), false);
  assert.equal(existsSync(authorityKeyPath(f.home)), false);

  await issueGrant({ homeDir: f.home, now: Date.now(), binding: { role: ROLE, agent: 'kairo-documenter', provider: 'codex', model: 'x1', effort: 'medium',
    taskId: 'task-1', scope: 'task', permissions: ['read-only'], workspace: f.root, strategyFingerprint: 'fp' } });
  const ledger = await readFile(accountLedgerPath(f.home), 'utf8');
  const key = await readFile(authorityKeyPath(f.home));
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED');
  assert.equal(await readFile(accountLedgerPath(f.home), 'utf8'), ledger);
  assert.deepEqual(await readFile(authorityKeyPath(f.home)), key);
  assert.equal(existsSync(`${accountLedgerPath(f.home)}.lock`), false);
});

// ---- L11 (N1): the legacy route answer carries the containment word of a role whose permission requires containment ----
async function claudeRoleFixture(t, role) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-contained-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  const claudeSeat = model('claude', 'sonnet');
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: [{ role, model: claudeSeat, assignmentSource: 'recommended' }] });
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: Date.now(), approvedAt, models: [claudeSeat],
    roles: { [role]: { pool: [claudeSeat] } }, eligibility: { claude: { ok: true } }, modelEntitlement: { claude: { sonnet: { status: 'allowed', probedAt: new Date().toISOString() } } }, providerCapacity: { claude: {} } }));
  return { root, home, route: (extra = {}, deps = {}) => readTeamRoute({ role, cwd: root, homeDir: home, ...extra }, { teamProviders: ['claude'], now: () => Date.now(), ...deps }) };
}

for (const [role, expected] of [['Explorer', 'read-only'], ['Test Repro Runner', 'scratch-only'], ['Builder', null]]) test(`L11 N1: a legacy Claude route for ${role} states containment ${expected === null ? 'null (none needed)' : expected}`, async t => {
  const f = await claudeRoleFixture(t, role);
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.provider, 'claude');
  assert.equal(route.containment, expected);
  // Additive: the existing fields of the route are untouched.
  assert.equal(route.model.modelId, 'sonnet', 'the route keeps its own fields');
});

test('L11 N1: the negotiated launch protocol answer is untouched (the directive carries its own containment)', async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  const answer = await readTeamRoute({ role: 'Explorer', cwd: f.root, homeDir: f.home, launchProtocol: 'kairo.launch-directive/v1', launchFacts: '{}' }, { teamProviders: ['claude'] }).catch(() => ({}));
  assert.equal(Object.hasOwn(answer, 'containment'), false);
});

// ---- L13 R2 (a, b): the containment word is ALWAYS derived from the role registry; an upstream or stale value never survives ----
for (const [role, stale, expected] of [['Explorer', null, 'read-only'], ['Explorer', 'scratch-only', 'read-only'], ['Builder', 'read-only', null], ['Test Repro Runner', null, 'scratch-only']]) test(`L13 R2 probe 4: ${role} with an upstream containment ${JSON.stringify(stale)} is overwritten with ${JSON.stringify(expected)}`, async t => {
  const f = await claudeRoleFixture(t, role);
  // The upstream reader answers a ROUTED route that already carries a (stale or forged) containment: the wrapper overwrites it from the registry, it never preserves it.
  const route = await f.route({}, { readTeamRouteDecided: async () => ({ decision: 'ROUTED', role, provider: 'claude', model: { modelId: 'sonnet' }, containment: stale }) });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.containment, expected);
  assert.equal(route.model.modelId, 'sonnet', 'the route keeps its own fields');
});

test('L13 R2 (b): a failed registry read leaves the containment field absent (never an upstream value), so the hook fails closed; an unregistered role whose read succeeded states null', async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  const stub = async () => ({ decision: 'ROUTED', role: 'Explorer', provider: 'claude', model: { modelId: 'sonnet' }, containment: 'read-only' });
  const failed = await f.route({}, { readTeamRouteDecided: stub, resolveRoot: async () => { throw new Error('registry unreadable'); } });
  assert.equal(Object.hasOwn(failed, 'containment'), false);
  assert.equal(failed.model.modelId, 'sonnet');
  const unregistered = await f.route({}, { readTeamRouteDecided: async () => ({ decision: 'ROUTED', role: 'Unregistered Role', provider: 'claude', model: { modelId: 'sonnet' }, containment: 'read-only' }) });
  assert.equal(unregistered.containment, null);
});

// ---- L2 U2 F3: the route carries the canonical role-agent name (roleAgentName), so a plugin never derives it ----
for (const [role, expected] of [['Explorer', 'kairo-explorer'], ['Deliverer', 'kairo-deliverer'], ['Custom Reader', 'kairo-custom-reader'], ['Claude', null], ['Codex', null]]) test(`L2 U2 F3: a ROUTED route for ${role} carries roleAgentName ${JSON.stringify(expected)}`, async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  const route = await f.route({}, { readTeamRouteDecided: customStub(role) });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(Object.hasOwn(route, 'roleAgentName'), true);
  assert.equal(route.roleAgentName, expected);
  assert.equal(route.model.modelId, 'sonnet', 'the route keeps its own fields');
  assert.equal(route.containment === undefined, false, 'containment is untouched');
});

test('L2 U2 F3: the real route of a built-in role carries roleAgentName beside its existing fields; a failed registry read still states it', async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  const route = await f.route();
  assert.equal(route.roleAgentName, 'kairo-explorer');
  assert.equal(route.containment, 'read-only');
  const failed = await f.route({}, { readTeamRouteDecided: customStub('Explorer'), resolveRoot: async () => { throw new Error('registry unreadable'); } });
  assert.equal(failed.roleAgentName, 'kairo-explorer', 'a pure derivation of the role, independent of the registry read');
  assert.equal(Object.hasOwn(failed, 'containment'), false, 'previous behavior: containment stays absent');
});

// ---- L2 U4 follow-up: the route names the contained transport that launches a Claude responsibility with no role agent, when it is installed ----
async function installTransport(dir, where = ['.claude', 'agents']) {
  const { mkdir: mk, writeFile: wf } = await import('node:fs/promises');
  await mk(join(dir, ...where), { recursive: true });
  await wf(join(dir, ...where, 'kairo-claude.md'), '---\nname: kairo-claude\n---\n');
}
const routeOn = (f, userHome, role = 'Explorer', extra = {}) => f.route({ activeHost: 'claude-code', ...extra }, { userHome, ...(role === 'Explorer' ? {} : { readTeamRouteDecided: customStub(role) }) });

test('L2 U4: a Claude route states launchTransport kairo-claude only when kairo-claude is installed (user or project agents), never otherwise', async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  const empty = join(f.home, 'user');
  assert.equal(Object.hasOwn(await routeOn(f, empty), 'launchTransport'), false, 'not installed: the route is what it was');
  await installTransport(empty);
  assert.equal((await routeOn(f, empty)).launchTransport, 'kairo-claude', 'user agents');
  const other = join(f.home, 'user2');
  await installTransport(f.root);
  assert.equal((await routeOn(f, other)).launchTransport, 'kairo-claude', 'project agents');
});

test('L2 U4: no launchTransport for a delivering role, a role that is not a responsibility, a non-Claude route or a host other than Claude Code', async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  const user = join(f.home, 'user');
  await installTransport(user);
  for (const role of ['Deliverer', 'Claude']) {
    const route = await routeOn(f, user, role);
    assert.equal(route.decision, 'ROUTED');
    assert.equal(Object.hasOwn(route, 'launchTransport'), false, role);
    assert.equal(route.roleAgentName, role === 'Claude' ? null : 'kairo-deliverer', 'the existing field is untouched');
  }
  const codex = await f.route({ activeHost: 'claude-code' }, { userHome: user, readTeamRouteDecided: async () => ({ decision: 'ROUTED', role: 'Explorer', provider: 'codex', model: { modelId: 'gpt' } }) });
  assert.equal(Object.hasOwn(codex, 'launchTransport'), false);
  assert.equal(Object.hasOwn(await f.route({ activeHost: 'codex' }, { userHome: user }), 'launchTransport'), false);
});

test('L2 U4 P2: a Claude Deliverer route with kairo-claude installed carries launchTransportRefusal (the shared reason, naming L2 T6 and MA55) and no launchTransport; without kairo-claude, or for another role, provider or host, neither field', async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  const user = join(f.home, 'user');
  const none = await routeOn(f, user, 'Deliverer');
  assert.equal(Object.hasOwn(none, 'launchTransportRefusal'), false, 'not installed: the route is what it was');
  await installTransport(user);
  const route = await routeOn(f, user, 'Deliverer');
  assert.equal(Object.hasOwn(route, 'launchTransport'), false);
  assert.equal(route.launchTransportRefusal, TRANSPORT_DELIVERY_REFUSAL('kairo-claude'));
  assert.match(route.launchTransportRefusal, /L2 T6/);
  assert.match(route.launchTransportRefusal, /MA55/);
  for (const [label, answer] of [['another role', await routeOn(f, user)], ['a custom role', await routeOn(f, user, 'Claude')],
    ['a non-Claude route', await f.route({ activeHost: 'claude-code' }, { userHome: user, readTeamRouteDecided: async () => ({ decision: 'ROUTED', role: 'Deliverer', provider: 'codex', model: { modelId: 'gpt' } }) })],
    ['another host', await f.route({ activeHost: 'codex' }, { userHome: user, readTeamRouteDecided: customStub('Deliverer') })]]) {
    assert.equal(Object.hasOwn(answer, 'launchTransportRefusal'), false, label);
  }
});

// ---- L14 R2: the catalog's own failure shape (a roles file that exists but cannot be read, parsed or validated) means the containment of a custom role is UNKNOWN ----
async function customRolesFile(f, text) {
  const { mkdir: mk, writeFile: wf } = await import('node:fs/promises');
  await mk(join(f.root, '.kairo'), { recursive: true });
  await wf(join(f.root, '.kairo', 'roles.json'), text);
}
const customStub = role => async () => ({ decision: 'ROUTED', role, provider: 'claude', model: { modelId: 'sonnet' } });

test('L14 R2: an unreadable roles file leaves containment absent for a custom read-only role', async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  await customRolesFile(f, '{ this is not json');
  const route = await f.route({}, { readTeamRouteDecided: customStub('Custom Reader') });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(Object.hasOwn(route, 'containment'), false, 'unknown containment is never stated as none');
  assert.equal(route.model.modelId, 'sonnet');
  // A roles file that parses but fails validation is the same failure: the whole file is ignored.
  await customRolesFile(f, JSON.stringify({ roles: [{ id: 'Custom Reader', extends: 'No Such Role' }] }));
  const invalid = await f.route({}, { readTeamRouteDecided: customStub('Custom Reader') });
  assert.equal(Object.hasOwn(invalid, 'containment'), false);
});

test('L14 R2: a readable roles file states the containment of a custom role from its base, and an unregistered role still states null', async t => {
  const f = await claudeRoleFixture(t, 'Explorer');
  await customRolesFile(f, JSON.stringify({ roles: [{ id: 'Custom Reader', extends: 'Explorer', description: 'A reader of the code.', capabilities: ['reasoning'] }] }));
  const custom = await f.route({}, { readTeamRouteDecided: customStub('Custom Reader') });
  assert.equal(custom.containment, 'read-only');
  const unregistered = await f.route({}, { readTeamRouteDecided: customStub('Unregistered Role') });
  assert.equal(unregistered.containment, null);
});
