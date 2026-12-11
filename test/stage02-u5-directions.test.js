// Stage 02 Unit 5 (odd/tasks/runtime-stage-02.md S5): host and provider independence, the four directions.
//   Claude Code -> Claude   native agent under the kairo-router launch hook
//   Claude Code -> OpenAI   the existing Kairo provider bridge (wrapper agent running kairo team exec)
//   Codex CLI   -> OpenAI   the governed external adapter (kairo team exec): the native Codex agent does not enforce the routed model
//   Codex CLI   -> Claude   the governed external adapter (kairo team exec); never a native Codex agent
// Deterministic, isolated worlds only: no provider CLI, no network, no model call, no real configuration. Passing these tests is
// deterministic validation, not accreditation of a direction in real operation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { hostAllowsProvider, hostTransport, HOST_TRANSPORTS, resolveActiveHost } from '../src/global/hosts/active-host.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { loadProjectRoleCatalog, isGentleOwnedActor } from '../src/global/intelligence/role-catalog.js';
import { modelRoleCompatibility, roleIdsOnRead } from '../src/global/intelligence/role-registry.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { appendOutcomeRecord, launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { buildEffectiveLaunch } from '../src/global/team/effective-launch.js';
import { claudeReportedModels } from '../src/global/runtime/execution-adapters/claude.js';
import { planCodexGuard, runCodexGuardHook } from '../src/global/hosts/codex-guard-hook.js';
import { applyCodexPacing } from '../src/global/hosts/codex-pacing-config.js';
import { buildAdapterContext } from '../src/global/adapter-context.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';

const HOUR = 3_600_000;
const approvedAt = '2026-11-30T10:00:00Z';
const CLAUDE_MODEL = 'claude-sonnet-5-5';
const CODEX_MODEL = 'gpt-u5-a';
const host = id => resolveActiveHost({ host: id });

// The expected transport of each direction (host -> provider).
const DIRECTIONS = [
  { host: 'claude-code', provider: 'claude', kind: HOST_TRANSPORTS.NATIVE },
  { host: 'claude-code', provider: 'codex', kind: HOST_TRANSPORTS.BRIDGE },
  { host: 'codex', provider: 'codex', kind: HOST_TRANSPORTS.EXTERNAL },
  { host: 'codex', provider: 'claude', kind: HOST_TRANSPORTS.EXTERNAL },
];

test('U5 rule 1: every direction names one transport that respects Kairo authority, per host and provider', () => {
  for (const { host: id, provider, kind } of DIRECTIONS) {
    const transport = hostTransport(host(id), provider);
    assert.equal(transport.supported, true, `${id} -> ${provider}: ${transport.reason}`);
    assert.equal(transport.kind, kind, `${id} -> ${provider}`);
    assert.equal(transport.authority, 'enforced', `${id} -> ${provider}`);
    assert.equal(transport.host, id);
    assert.equal(transport.provider, provider);
    assert.ok(typeof transport.mechanism === 'string' && transport.mechanism.length > 0);
    assert.ok(typeof transport.reason === 'string' && transport.reason.length > 0);
    assert.equal(hostAllowsProvider(host(id), provider, kind), true, `${id} -> ${provider} through ${kind}`);
  }
  assert.match(hostTransport(host('claude-code'), 'claude').mechanism, /kairo-router/);
  assert.match(hostTransport(host('claude-code'), 'codex').mechanism, /kairo-codex.*kairo team exec/);
  assert.match(hostTransport(host('codex'), 'claude').mechanism, /kairo team exec/);
});

test('U5 rule 2: a Claude model never runs inside a native Codex agent', () => {
  assert.equal(hostAllowsProvider(host('codex'), 'claude', HOST_TRANSPORTS.NATIVE), false);
  assert.equal(hostAllowsProvider(host('codex'), 'claude', HOST_TRANSPORTS.BRIDGE), false);
  const transport = hostTransport(host('codex'), 'claude');
  assert.notEqual(transport.kind, HOST_TRANSPORTS.NATIVE);
  assert.ok(!transport.declined?.some(row => row.kind === HOST_TRANSPORTS.NATIVE && row.authority === 'enforced'));
});

test('U5 rule 3: a native mechanism that cannot respect Kairo authority is declined with its reason, and the governed external adapter is reused for the same provider', () => {
  const transport = hostTransport(host('codex'), 'codex');
  assert.equal(transport.kind, HOST_TRANSPORTS.EXTERNAL);
  const native = transport.declined.find(row => row.kind === HOST_TRANSPORTS.NATIVE);
  assert.ok(native, 'the native Codex agent is reported as declined, not hidden');
  assert.equal(native.authority, 'not_enforced');
  assert.match(native.reason, /launch hook/);
  assert.match(transport.reason, /native/);
  // The native mechanism alone is not an authorized transport.
  assert.equal(hostAllowsProvider(host('codex'), 'codex', HOST_TRANSPORTS.NATIVE), false);
});

test('U5 rule 4: an unsupported combination is refused with its reason, never simulated', () => {
  for (const [id, provider] of [['codex', 'opencode-go'], ['codex', 'cursor'], ['gentle-shell', 'claude'], ['claude-code', 'unknown-provider']]) {
    const transport = hostTransport(host(id), provider);
    assert.equal(transport.supported, false, `${id} -> ${provider}`);
    assert.equal(transport.kind, null);
    assert.ok(transport.reason.length > 20, transport.reason);
    assert.equal(hostAllowsProvider(host(id), provider), false, `${id} -> ${provider}`);
  }
  assert.match(hostTransport(host('codex'), 'opencode-go').reason, /codex/);
});

test('U5 previous behavior: hostAllowsProvider without a transport keeps every existing answer except Codex -> Claude', () => {
  const expected = [
    [null, 'claude', true], [null, 'codex', true],
    ['claude-code', 'claude', true], ['claude-code', 'codex', true], ['claude-code', 'opencode-go', true], ['claude-code', 'cursor', true],
    ['claude-code', 'gemini', true], ['claude-code', 'pi', false],
    ['codex', 'codex', true], ['codex', 'opencode-go', false], ['codex', 'gemini', false],
    ['opencode', 'opencode-go', true], ['opencode', 'opencode-zen', true], ['opencode', 'claude', false], ['opencode', 'codex', false],
    ['gentle-shell', 'claude', false], ['gentle-shell', 'codex', false],
  ];
  for (const [id, provider, allowed] of expected) assert.equal(hostAllowsProvider(id ? host(id) : { id: null }, provider), allowed, `${id} -> ${provider}`);
  // The one intended change of Unit 5: Codex CLI reaches Claude through the governed external adapter.
  assert.equal(hostAllowsProvider(host('codex'), 'claude'), true);
});

// ---- Route answers per direction and per role ----

const row = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  entitlement: adapterId === 'claude' ? 'allowed' : 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1,
  lineageKey: `${adapterId}-line-${modelId}`, generation: 1, lifecycle: 'current', ...extra });
const healthy = at => ({ quotaRemainingPercent: 90, quotaWindows: [
  { kind: '5h', remainingPercent: 90, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
  { kind: 'weekly', remainingPercent: 90, resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });

let CATALOG = {};
async function catalogRoles() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u5-catalog-')));
  try {
    CATALOG = loadProjectRoleCatalog({ projectRoot: base }).registry;
    return [...new Set(Object.keys(CATALOG).filter(role => !isGentleOwnedActor(role)).map(role => roleIdsOnRead(role)[0]))];
  } finally { await rm(base, { recursive: true, force: true }); }
}
const ROLES = await catalogRoles();

/** The provider's models for a role: one current row, plus a cheap row when the role needs a frontier-class model (the class comes from price position). */
function modelsFor(provider, role) {
  const id = provider === 'claude' ? CLAUDE_MODEL : CODEX_MODEL;
  // The rows carry benchmark values in every capability a role definition asks for, so the real scorer qualifies them for every role (03B: an approved seat is not a
  // qualified model); the price levels and the indices keep their values.
  const main = row(provider, id, EVIDENCE.measured);
  if (modelRoleCompatibility(main, role, [main], CATALOG).compatible) return { seat: main, models: [main] };
  const frontier = row(provider, id, { ...EVIDENCE.measured, intelligenceIndex: 60, priceInputPerMTok: 100, priceOutputPerMTok: 500 });
  const cheap = row(provider, provider === 'claude' ? 'claude-haiku-5-5' : 'gpt-u5-mini', { ...EVIDENCE.measured, intelligenceIndex: 20, priceInputPerMTok: 0.1, priceOutputPerMTok: 0.5 });
  return { seat: frontier, models: [frontier, cheap] };
}

async function world(t, { role, provider, extraModels = [], extraEligibility = {} }) {
  const { seat, models } = modelsFor(provider, role);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u5-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  // A real strategy carries the capability requirement of every role of its team: the role's own definition from the catalog, unchanged (03B).
  const roleCapabilities = CATALOG[role]?.capabilities ? { [role]: CATALOG[role].capabilities } : {};
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: [{ role, model: seat, assignmentSource: 'recommended' }], roleCapabilities });
  const at = Date.now();
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  const all = [...models, ...extraModels];
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt, models: all, roles: { [role]: { pool: [seat, ...extraModels] } },
    eligibility: { [provider]: { ok: true }, ...extraEligibility }, modelEntitlement: { claude: Object.fromEntries(all.filter(m => m.adapterId === 'claude').map(m => [m.modelId, { status: 'allowed', reason: null }])) },
    providerCapacity: Object.fromEntries([provider, ...Object.keys(extraEligibility)].map(p => [p, healthy(at)])) }));
  const teamProviders = [...new Set([provider, ...Object.keys(extraEligibility)])];
  const route = (activeHost, extra = {}) => readTeamRoute({ role, cwd: root, homeDir: home, activeHost, ...extra }, { teamProviders, now: () => Date.now() });
  const env = { ...process.env, HARNESS_HOME: home };
  for (const key of ['KAIRO_HOST', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'OPENCODE_CLIENT']) delete env[key];
  const cli = (...args) => {
    const ran = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'route', '--role', role, '--cwd', root, '--json', ...args], { env, encoding: 'utf8' });
    return { ...ran, json: ran.stdout.trim() ? JSON.parse(ran.stdout) : null };
  };
  return { root, home, seat, route, cli };
}

for (const { host: id, provider, kind } of DIRECTIONS) {
  test(`U5 route ${id} -> ${provider}: every role routes with host, provider, model, effort and transport named apart`, async t => {
    const routed = [];
    for (const role of ROLES) {
      const w = await world(t, { role, provider });
      const route = await w.route(id);
      if (route.decision !== 'ROUTED') continue;
      routed.push(role);
      assert.equal(route.host.id, id, role);
      assert.equal(route.provider, provider, role);
      assert.equal(route.model.modelId, w.seat.modelId, role);
      assert.ok(typeof route.effort === 'string' && route.effort, `${role}: effort`);
      assert.equal(route.transport.kind, kind, role);
      assert.equal(route.transport.authority, 'enforced', role);
      assert.equal(route.transport.provider, provider, role);
      assert.equal(route.transport.host, id, role);
    }
    // Responsibilities, not provider assignments: every routable role of the catalog is served from this direction.
    const neutral = [];
    for (const role of ROLES) {
      const w = await world(t, { role, provider });
      if ((await w.route(undefined)).decision === 'ROUTED') neutral.push(role);
    }
    assert.deepEqual(routed, neutral, 'the host changes no role that routes host-neutrally');
    assert.ok(routed.includes('Builder') && routed.length >= 10, routed.join(', '));
  });
}

test('U5 route: Builder from OpenAI is available from Codex CLI (CLI, explicit host and runtime marker)', async t => {
  const w = await world(t, { role: 'Builder', provider: 'codex' });
  for (const args of [['--host', 'codex'], []]) {
    const ran = args.length ? w.cli(...args) : (() => {
      const env = { ...process.env, HARNESS_HOME: w.home, CODEX_THREAD_ID: 'u5-thread' };
      for (const key of ['KAIRO_HOST', 'CLAUDECODE', 'CODEX_SESSION_ID']) delete env[key];
      const out = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'route', '--role', 'Builder', '--cwd', w.root, '--json'], { env, encoding: 'utf8' });
      return { ...out, json: JSON.parse(out.stdout) };
    })();
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.json.decision, 'ROUTED', ran.json.why);
    assert.equal(ran.json.host.id, 'codex');
    assert.equal(ran.json.provider, 'codex');
    assert.equal(ran.json.model.modelId, CODEX_MODEL);
    assert.equal(ran.json.transport.kind, HOST_TRANSPORTS.EXTERNAL);
  }
});

test('U5 route: Builder from Claude is available from Codex CLI through the authorized route (was host_provider_unavailable)', async t => {
  const w = await world(t, { role: 'Builder', provider: 'claude' });
  for (const args of [['--host', 'codex'], ['--host', 'codex', '--provider', 'claude']]) {
    const ran = w.cli(...args);
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.equal(ran.json.decision, 'ROUTED', ran.json.why);
    assert.equal(ran.json.host.id, 'codex');
    assert.equal(ran.json.provider, 'claude');
    assert.equal(ran.json.model.modelId, CLAUDE_MODEL);
    assert.equal(ran.json.transport.kind, HOST_TRANSPORTS.EXTERNAL);
    assert.match(ran.json.transport.mechanism, /kairo team exec/);
  }
});

test('U5 route: an unsupported combination is refused with its reason (Codex CLI -> OpenCode Go)', async t => {
  const go = row('opencode-go', 'glm-u5');
  const w = await world(t, { role: 'Builder', provider: 'codex', extraModels: [go], extraEligibility: { 'opencode-go': { ok: true } } });
  const forced = w.cli('--host', 'codex', '--provider', 'opencode-go');
  assert.notEqual(forced.status, 0);
  assert.equal(forced.json.code, 'host_provider_unavailable');
  assert.equal(forced.json.message, 'opencode-go is not executable from active host codex.');
  assert.equal(forced.json.transport.supported, false);
  assert.equal(forced.json.transport.kind, null);
  assert.match(forced.json.transport.reason, /governed external adapter does not cover it/);
  // Unforced, the route names the excluded provider and why.
  const routed = w.cli('--host', 'codex');
  assert.equal(routed.json.provider, 'codex');
  assert.deepEqual(routed.json.hostExcluded.map(row => row.provider), ['opencode-go']);
  assert.match(routed.json.hostExcluded[0].reason, /governed external adapter does not cover it/);
});

test('U5 previous behavior: a host-neutral route carries no host and no transport', async t => {
  const w = await world(t, { role: 'Builder', provider: 'codex' });
  const ran = w.cli();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.json.decision, 'ROUTED');
  assert.equal('host' in ran.json, false);
  assert.equal('transport' in ran.json, false);
});

// ---- The governed external adapter: requested, authorized, dispatched and observed model ----

function claudeStream(model) {
  return [JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-1111-4111-8111-111111111111', model }),
    JSON.stringify({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'done' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', session_id: '11111111-1111-4111-8111-111111111111', result: 'done' }), ''].join('\n');
}

function execDeps(w, { env, stdout }) {
  const calls = [], out = [], errors = [];
  return { calls, out, errors, deps: {
    homeDir: w.home, env, stdin: Readable.from(['Implement the bounded change.\n']),
    stdout: { write: x => out.push(String(x)) }, stderr: { write: x => errors.push(String(x)) },
    readCatalogs: async () => [], requireSubscriptionSession: false,
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end(stdout); child.stderr.end(''); child.emit('close', 0, null); });
      return child;
    },
  } };
}

const ledgerRows = async (home, root) => (await readFile(launchLedgerPath(home, root), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
// The outcome row team exec hands to the ledger writer, before the writer's own column filter (src/global/team/launch-ledger.js execColumn).
const intendedOutcomes = deps => {
  const intended = [];
  deps.appendOutcomeRecord = async (home, root, row) => { intended.push(row); return appendOutcomeRecord(home, root, row); };
  return intended;
};

test('U5 exec Codex CLI -> Claude: the requested, authorized, dispatched and observed model are the same, and the host reaches the launch facts', async t => {
  const w = await world(t, { role: 'Builder', provider: 'claude' });
  const env = { HOME: w.home, CLAUDE_CONFIG_DIR: join(w.home, '.claude'), PATH: '/usr/bin:/bin', CODEX_THREAD_ID: 'u5-thread' };
  const authorized = await w.route(host('codex'));
  assert.equal(authorized.decision, 'ROUTED', authorized.why);
  const x = execDeps(w, { env, stdout: claudeStream(CLAUDE_MODEL) });
  const intended = intendedOutcomes(x.deps);
  const code = await runTeamExecCli({ provider: 'claude', model: CLAUDE_MODEL, role: 'Builder', cwd: w.root }, x.deps);
  assert.equal(code, 0, x.errors.join(''));
  assert.equal(x.calls.length, 1);
  const dispatched = x.calls[0].args[x.calls[0].args.indexOf('--model') + 1];
  const exec = intended.at(-1).exec;
  assert.deepEqual([authorized.model.modelId, CLAUDE_MODEL, dispatched, exec.reportedModels[0]], Array(4).fill(CLAUDE_MODEL));
  assert.equal(exec.authorizedModel, CLAUDE_MODEL);
  assert.equal(exec.dispatchedModel, CLAUDE_MODEL);
  assert.equal(exec.host, 'codex');
  assert.equal(exec.transport.kind, HOST_TRANSPORTS.EXTERNAL);
  assert.equal(exec.transport.authority, 'enforced');
  const record = buildEffectiveLaunch({ ledgerRows: await ledgerRows(w.home, w.root), launch: exec });
  assert.equal(record.host, 'codex');
  assert.equal(record.transport.kind, HOST_TRANSPORTS.EXTERNAL);
  assert.deepEqual([record.authorized.modelId, record.requested.modelId, record.dispatched.modelId, record.reported.ids[0]], Array(4).fill(CLAUDE_MODEL));
  assert.deepEqual(record.reported.sources, ['init']);
  assert.equal(record.identity.status, 'matched');
});

test('U5 exec Codex CLI -> OpenAI: requested, authorized and dispatched are the same; Codex reports no model, so the observed identity stays unverified', async t => {
  const w = await world(t, { role: 'Builder', provider: 'codex' });
  const env = { ...process.env, HOME: w.home, CODEX_HOME: join(w.home, 'codex-home'), CODEX_THREAD_ID: 'u5-thread' };
  for (const key of ['KAIRO_HOST', 'CLAUDECODE', 'CODEX_SESSION_ID', 'TMPDIR']) delete env[key];
  const authorized = await w.route(host('codex'));
  const stream = [JSON.stringify({ type: 'thread.started', thread_id: '22222222-2222-4222-8222-222222222222' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }), ''].join('\n');
  const x = execDeps(w, { env, stdout: stream });
  const intended = intendedOutcomes(x.deps);
  const code = await runTeamExecCli({ provider: 'codex', model: CODEX_MODEL, role: 'Builder', cwd: w.root }, x.deps);
  assert.equal(code, 0, x.errors.join(''));
  const dispatched = x.calls[0].args[x.calls[0].args.indexOf('--model') + 1];
  assert.deepEqual([authorized.model.modelId, CODEX_MODEL, dispatched], Array(3).fill(CODEX_MODEL));
  const exec = intended.at(-1).exec;
  assert.equal(exec.host, 'codex');
  assert.equal(exec.transport.kind, HOST_TRANSPORTS.EXTERNAL);
  assert.equal(exec.authorizedModel, CODEX_MODEL);
  assert.equal(exec.dispatchedModel, CODEX_MODEL);
  assert.equal('reportedModels' in exec, false);
  const record = buildEffectiveLaunch({ ledgerRows: await ledgerRows(w.home, w.root), launch: exec });
  assert.equal(record.authorized.modelId, CODEX_MODEL);
  assert.equal(record.identity.status, 'unverified');
});

test('U5 exec previous behavior: a launch without a role records no authorized model, and without a host no host', async t => {
  const w = await world(t, { role: 'Builder', provider: 'claude' });
  const env = { HOME: w.home, CLAUDE_CONFIG_DIR: join(w.home, '.claude'), PATH: '/usr/bin:/bin' };
  const x = execDeps(w, { env, stdout: claudeStream(CLAUDE_MODEL) });
  const intended = intendedOutcomes(x.deps);
  x.deps.isModelExecutable = async () => true;
  assert.equal(await runTeamExecCli({ provider: 'claude', model: CLAUDE_MODEL, cwd: w.root }, x.deps), 0, x.errors.join(''));
  assert.deepEqual(x.calls[0].args.slice(0, 2), ['--model', CLAUDE_MODEL]);
  const exec = intended.at(-1).exec;
  assert.equal('authorizedModel' in exec, false);
  assert.equal('host' in exec, false);
  assert.equal(exec.transport.kind, HOST_TRANSPORTS.EXTERNAL);
  // The persisted outcome keeps its existing lifecycle column.
  const persisted = (await ledgerRows(w.home, w.root)).find(row => row.source === 'outcome').exec;
  assert.equal(persisted.state, 'completed');
  assert.equal(persisted.requestedModel, CLAUDE_MODEL);
  assert.equal(persisted.confirmedModel, null);
});

test('U5 effective launch: launch facts are read from a ledger row that carries them, and only known vocabularies are kept', () => {
  const launch = { source: 'launch', at: '2026-11-30T10:00:00Z', executionId: 'u5-exec-0001', role: 'Builder', adapterId: 'claude', modelId: CLAUDE_MODEL };
  const outcome = { ...launch, source: 'outcome', at: '2026-11-30T10:01:00Z', status: 'completed',
    exec: { state: 'completed', host: 'codex', transport: { kind: 'external_adapter', mechanism: 'kairo team exec', authority: 'enforced' }, authorizedModel: CLAUDE_MODEL, dispatchedModel: CLAUDE_MODEL, reportedModels: [CLAUDE_MODEL] } };
  const record = buildEffectiveLaunch({ ledgerRows: [launch, outcome] });
  assert.equal(record.host, 'codex');
  assert.deepEqual(record.transport, { kind: 'external_adapter', mechanism: 'kairo team exec', authority: 'enforced' });
  assert.equal(record.authorized.modelId, CLAUDE_MODEL);
  assert.equal(record.dispatched.modelId, CLAUDE_MODEL);
  assert.equal(record.identity.status, 'matched');
  const odd = buildEffectiveLaunch({ ledgerRows: [launch, { ...outcome, exec: { state: 'completed', transport: { kind: 'teleport' } } }] });
  assert.equal('transport' in odd, false);
  // Previous behavior: a row without launch facts builds the record exactly as before (no new keys).
  const plain = buildEffectiveLaunch({ ledgerRows: [launch, { ...outcome, exec: { state: 'completed' } }] });
  for (const key of ['host', 'transport', 'authorized', 'dispatched']) assert.equal(key in plain, false, key);
});

test('U5 exec: the active host propagates into the negotiated launch decision', async t => {
  const w = await world(t, { role: 'Builder', provider: 'claude' });
  const seen = [];
  const env = { HOME: w.home, CLAUDE_CONFIG_DIR: join(w.home, '.claude'), PATH: '/usr/bin:/bin', CODEX_THREAD_ID: 'u5-thread' };
  const x = execDeps(w, { env, stdout: claudeStream(CLAUDE_MODEL) });
  x.deps.readTeamRoute = async (args) => { seen.push(args); throw Object.assign(new Error('stop after the read'), { code: 'u5_probe' }); };
  const code = await runTeamExecCli({ provider: 'claude', model: CLAUDE_MODEL, role: 'Builder', cwd: w.root, launchProtocol: 'kairo.launch-directive/v1' }, x.deps);
  assert.notEqual(code, 0);
  assert.equal(x.calls.length, 0, 'nothing was launched');
  assert.ok(seen.length >= 1);
  assert.ok(seen.every(args => args.activeHost?.id === 'codex'), JSON.stringify(seen.map(args => args.activeHost ?? null)));
});

test('U5 rule 5: Claude stream parsing names only client-reported models and ignores other lines', () => {
  assert.deepEqual(claudeReportedModels(claudeStream(CLAUDE_MODEL)), [CLAUDE_MODEL]);
  assert.deepEqual(claudeReportedModels('answer\nnot json\n'), []);
  assert.deepEqual(claudeReportedModels([JSON.stringify({ type: 'system', subtype: 'init', model: 'a' }), JSON.stringify({ type: 'assistant', message: { model: 'b' } })].join('\n')), ['a', 'b']);
});

// ---- The Codex guard, in an isolated configuration only ----

test('U5 Codex guard (isolated configuration): the orchestrator reaches kairo team exec, and spawn_agent is admitted without a model check', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u5-guard-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const homeDir = join(base, 'home');
  await mkdir(join(homeDir, '.codex'), { recursive: true });
  const context = buildAdapterContext({ homeDir, packageRoot: resolve('.'), components: [], timestamp: 'u5' });
  await applyCodexPacing(context, planCodexGuard(context, false, { activate: true }));
  const hooks = JSON.parse(await readFile(join(homeDir, '.codex/hooks.json'), 'utf8'));
  assert.ok(hooks.hooks.PreToolUse.some(group => /codex-guard-hook\.js/.test(group.hooks[0].command)), 'registered in the isolated home only');
  // The governed external adapter is reachable from the Codex orchestrator under the guard.
  // L2 S14: exceptional transport retired; Codex surface is ambiguous
  const exec = runCodexGuardHook({ hook_event_name: 'PreToolUse', agent_type: 'default', tool_name: 'exec_command',
    tool_input: { cmd: `kairo team exec --provider claude --model ${CLAUDE_MODEL} --role Builder --cwd /tmp/u5 < task.md` } });
  assert.equal(exec.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(exec.hookSpecificOutput.permissionDecisionReason, /privileged_operation_denied/);
  // A native spawn is admitted as host coordination whatever model it would run: the guard does not enforce the routed model.
  const spawnAny = runCodexGuardHook({ hook_event_name: 'PreToolUse', agent_type: 'default', tool_name: 'spawn_agent', tool_input: { message: 'x', model: 'any-model' } });
  assert.deepEqual(spawnAny, {});
  assert.equal(hostTransport(host('codex'), 'codex').kind, HOST_TRANSPORTS.EXTERNAL);
});
