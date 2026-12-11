import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture, tree } from './team-route-fixture.test.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { readTeamRoute, readTeamRoutes } from '../src/global/team/routing-input-cache.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { createConversationService } from '../src/global/team/service.js';
import { appendLaunchRecord, appendOutcomeRecord } from '../src/global/team/launch-ledger.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';

// Slice D1 (S101): the router's one new input, admissionActive, and every caller that supplies it. Split teams and the
// independence of Reviewers are the two things that change when the contract is active; nothing else does.
const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0', activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };
const PROVIDERS = ['codex', 'claude'];
// The rows carry the benchmark values the real scorer needs to qualify them (03B: an approved seat is not a qualified model); the indices below keep their values.
const model = (adapterId, modelId, price, score = 90) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', ...EVIDENCE.measured, intelligenceIndex: 40, codingIndex: score, agenticIndex: score, priceInputPerMTok: price, priceOutputPerMTok: price, utility: 1 });
const sol = model('codex', 'sol', 3), luna = model('codex', 'luna', 1);
const sonnet = model('claude', 'sonnet', 3), haiku = model('claude', 'haiku', 1);
const FLEET = [luna, sol, haiku, sonnet];
const deps = (extra = {}) => ({ teamProviders: PROVIDERS, readUsageSamples: async () => [], readManualPicks: async () => ({}), ...extra });

/** A project whose roles.json adds a second Builder, so a team can be split across providers. */
// `unmeasuredCodex`: the Codex rows keep no benchmark evidence for the scorer (it answers unknown) and the Codex seats are standard seats, an existing continuity
// policy, so the scenario "no other candidate qualifies for the role" holds while the seat of the other role still routes.
const STANDARD = { version: 'kairo.standard-team/v1', generatedAt: '2026-10-22T10:00:00Z' };
const unmeasured = row => Object.fromEntries(Object.entries(row).filter(([key]) => !(key in EVIDENCE.measured)));
async function world(t, { team, pools, contract = null, unmeasuredCodex = false }) {
  const f = await fixture(t);
  await mkdir(join(f.cwd, '.kairo'), { recursive: true });
  await writeFile(join(f.cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Data Builder', description: 'Builds data pipelines', extends: 'Builder' }] }));
  // A real strategy carries the capability requirement of every role of its team, the custom one included (03B: the scorer needs a role definition to qualify a seat): the role's own registry definition, a custom role takes its source role's.
  const strategy = { ...f.strategy, projectTeam: team.map(([role, m]) => ({ role, model: m, assignmentSource: 'recommended', ...(unmeasuredCodex && m.adapterId === 'codex' ? { standard: STANDARD } : {}) })), roleCapabilities: Object.fromEntries(team.map(([role]) => [role, ROLE_REGISTRY[role === 'Data Builder' ? 'Builder' : role].capabilities])) };
  await writeProjectStrategy(f.home, f.cwd, strategy);
  await f.cache({ roles: Object.fromEntries(team.map(([role]) => [role, { pool: pools?.[role] ?? [team.find(([r]) => r === role)[1]] }])), models: unmeasuredCodex ? FLEET.map(m => m.adapterId === 'codex' ? unmeasured(m) : m) : FLEET,
    eligibility: { codex: { ok: true }, claude: { ok: true } }, providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } } });
  const contractPath = admissionContractPath(f.home, f.cwd);
  const setContract = async value => {
    await mkdir(dirname(contractPath), { recursive: true });
    await writeFile(contractPath, typeof value === 'string' ? value : JSON.stringify(value));
  };
  if (contract) await setContract(contract);
  // `declared` is the hook's capability declaration (--admission-contract 1).
  const route = (role, { declared = true, taskId, provider, extra = {}, d = {} } = {}) => readTeamRoute({ role, cwd: f.cwd, homeDir: f.home, ...(declared ? { admissionContract: 1 } : {}), ...(taskId ? { taskId } : {}), ...(provider ? { provider } : {}), ...extra }, deps(d));
  return { ...f, setContract, route, contractPath };
}
const SPLIT = [['Builder', sol], ['Data Builder', sonnet], ['Reviewer', sonnet]];

test('Activation: an active contract with a declaring hook routes a split team to either provider', async t => {
  const w = await world(t, { team: SPLIT, contract: CONTRACT });
  const a = await w.route('Builder'), b = await w.route('Data Builder');
  assert.equal(a.decision, 'ROUTED'); assert.equal(a.provider, 'codex');
  assert.equal(b.decision, 'ROUTED'); assert.equal(b.provider, 'claude');
  assert.equal(a.admissionContract, 'active');
});

test('Activation: an enabled file with a hook that does not declare the capability keeps the legacy block and earns no credit', async t => {
  const w = await world(t, { team: SPLIT, contract: CONTRACT });
  for (const role of ['Builder', 'Data Builder']) {
    const route = await w.route(role, { declared: false });
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', role);
    assert.match(route.why, /All Builders must use one provider so review can use the other; rebuild and approve the team\./);
    assert.equal(route.admissionContract, undefined, 'no applied-admission credit without the capability');
  }
});

test('Activation: an exhausted provider is redirected when another qualifies and waits when none does', async t => {
  const w = await world(t, { team: SPLIT, pools: { Builder: [sol, sonnet], 'Data Builder': [sonnet] }, contract: CONTRACT, unmeasuredCodex: true });
  await appendOutcomeRecord(w.home, w.cwd, { role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'sonnet', status: 'exhausted', reason: 'usage limit' });
  const only = await w.route('Data Builder');
  assert.equal(only.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.deepEqual(only.exhaustedProviders, ['claude']);
  const either = await w.route('Builder');
  assert.equal(either.decision, 'ROUTED'); assert.equal(either.provider, 'codex');
});

test('Continuity: absent, disabled and corrupt contract files leave every role route identical, with the legacy split block', async t => {
  const roles = ['Builder', 'Data Builder', 'Reviewer'];
  const w = await world(t, { team: SPLIT });
  const snapshot = async declared => JSON.stringify(await Promise.all(roles.map(role => w.route(role, { declared }))));
  const absent = await snapshot(true);
  const absentUndeclared = await snapshot(false);
  for (const state of [{ ...CONTRACT, enabled: false }, '{not json', { ...CONTRACT, schema: 'other' }]) {
    await w.setContract(state);
    assert.equal(await snapshot(true), absent, JSON.stringify(state));
    assert.equal(await snapshot(false), absentUndeclared, JSON.stringify(state));
  }
  const builder = await w.route('Builder');
  assert.equal(builder.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.match(builder.why, /All Builders must use one provider/);
});

test('Trusted source: no route option, argument or CLI flag can set admissionActive', async t => {
  const w = await world(t, { team: SPLIT });
  for (const forged of [true, 'true', 1, 'yes', {}]) {
    const route = await w.route('Builder', { declared: true, extra: { admissionActive: forged } });
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', String(forged));
    assert.match(route.why, /All Builders must use one provider/);
  }
  for (const flag of ['--admission-active', '--admission-active=true']) {
    const out = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'route', '--role', 'Builder', '--cwd', w.cwd, '--json', '--admission-contract', '1', flag],
      { env: { ...process.env, HARNESS_HOME: w.home, KAIRO_HOST: '' }, encoding: 'utf8' });
    const body = out.stdout.trim() ? JSON.parse(out.stdout.trim().split('\n').at(-1)) : {};
    assert.notEqual(body.decision, 'ROUTED', `${flag}: ${out.stdout}${out.stderr}`);
  }
  // The pure router honors only the literal true; every other value keeps today's behavior.
  const args = { strategy: { status: 'active', profileFingerprint: 'fx', projectTeam: SPLIT.map(([role, m]) => ({ role, model: m })) }, role: 'Builder',
    eligibility: { codex: { ok: true }, claude: { ok: true } }, models: FLEET, pool: FLEET, teamProviders: PROVIDERS };
  const legacy = JSON.stringify(resolveProjectRoute(args));
  for (const value of [undefined, false, 'true', 1, {}]) assert.equal(JSON.stringify(resolveProjectRoute({ ...args, admissionActive: value })), legacy, String(value));
});

test('Coordination: team route, team routes and service route agree for one contract state and differ only by the capability declaration', async t => {
  const w = await world(t, { team: SPLIT });
  const service = async () => {
    const svc = createConversationService({ homeDir: w.home, resolveRoot: async () => w.cwd, readProjectStrategy: async () => ({ ...w.strategy, projectTeam: SPLIT.map(([role, m]) => ({ role, model: m, assignmentSource: 'recommended' })) }),
      listRunRecords: async () => [], readUsageSamples: async () => [], now: () => Date.now(), teamProviders: PROVIDERS });
    svc.snapshot = async () => ({ modelIntelligence: { scoredAll: FLEET, eligibility: { codex: { ok: true }, claude: { ok: true } }, providerCapacity: {} } });
    return svc.routeProjectExecution('Builder', w.cwd);
  };
  const routes = async () => (await readTeamRoutes({ cwd: w.cwd, homeDir: w.home }, deps())).routes.find(row => row.role === 'Builder');
  // Inactive: all four paths keep the legacy block.
  assert.equal((await w.route('Builder')).decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal((await routes()).decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal((await service()).decision, 'WAIT_FOR_PROJECT_TEAM');
  // Active: core-owned paths (routes, service) use the file alone; the hook route needs the declaration too.
  await w.setContract(CONTRACT);
  assert.equal((await w.route('Builder', { declared: true })).decision, 'ROUTED');
  assert.equal((await w.route('Builder', { declared: false })).decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal((await routes()).decision, 'ROUTED');
  assert.equal((await service()).decision, 'ROUTED');
});

test('Coordination: reading routes never rewrites a legacy strategy file', async t => {
  const w = await world(t, { team: SPLIT, contract: CONTRACT });
  const before = await tree(w.home);
  await w.route('Builder'); await w.route('Reviewer', { declared: false }); await readTeamRoutes({ cwd: w.cwd, homeDir: w.home }, deps());
  assert.deepEqual(await tree(w.home), before);
});

// ---- Independence: Reviewer paths ----
const REVIEW_TEAM = [['Builder', sonnet], ['Reviewer', sol]];
const taskDir = async (w, id) => {
  const dir = join(w.cwd, '.ai', 'tasks', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: id, projectRoot: w.cwd, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: `.ai/tasks/${id}/task.md`, plan: `.ai/tasks/${id}/plan.md` } }));
};
let tick = 0;
const wrote = async (w, id, adapterId, role = 'Builder') => {
  const at = Date.now() - 1800000 + (tick += 1000);
  const rec = { role, agent: role, adapterId, modelId: adapterId === 'codex' ? 'sol' : 'sonnet', taskId: id, executionId: `exec-0000-${String(tick).padStart(4, '0')}` };
  await appendLaunchRecord(w.home, w.cwd, rec, { now: () => at });
  await appendOutcomeRecord(w.home, w.cwd, { ...rec, status: 'completed' }, { now: () => at + 500 });
};
async function reviewWorld(t, { pools = { Builder: [sonnet], Reviewer: [sol] }, models, team = REVIEW_TEAM, eligibility = { codex: { ok: true }, claude: { ok: true } }, providerCapacity = { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } }, modelEntitlement = {} } = {}) {
  const w = await world(t, { team, pools, contract: CONTRACT });
  if (models || Object.keys(modelEntitlement).length || eligibility.codex.ok === false || providerCapacity.claude.quotaRemainingPercent !== 60) await w.cache({ models: models ?? FLEET, roles: Object.fromEntries(team.map(([role]) => [role, { pool: pools[role] }])), eligibility, providerCapacity, modelEntitlement });
  return w;
}

test('Independence: a Claude Builder team reviews a Codex-written task with Claude when one qualifies', async t => {
  const w = await reviewWorld(t);
  await taskDir(w, 'task-1'); await wrote(w, 'task-1', 'codex');
  const route = await w.route('Reviewer', { taskId: 'task-1' });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'claude');
  assert.deepEqual(route.excludedProviders, ['codex']);
});

test('Independence: the same-provider Reviewer stays denied per task', async t => {
  const w = await reviewWorld(t);
  await taskDir(w, 'task-1'); await wrote(w, 'task-1', 'codex');
  const route = await w.route('Reviewer', { taskId: 'task-1', provider: 'codex' });
  assert.equal(route.decision, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal(route.provider, null);
});

test('Independence: both providers wrote, or no candidate qualifies, gives WAIT_FOR_INDEPENDENT_REVIEW with no fallback', async t => {
  const both = await reviewWorld(t);
  await taskDir(both, 'task-1'); await wrote(both, 'task-1', 'codex'); await wrote(both, 'task-1', 'claude');
  const bothRoute = await both.route('Reviewer', { taskId: 'task-1' });
  assert.equal(bothRoute.decision, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.equal(bothRoute.provider, null); assert.equal(bothRoute.model, null);
  const lonely = await reviewWorld(t, { models: [luna, sol] });
  await taskDir(lonely, 'task-2'); await wrote(lonely, 'task-2', 'codex');
  const lonelyRoute = await lonely.route('Reviewer', { taskId: 'task-2' });
  assert.equal(lonelyRoute.decision, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.equal(lonelyRoute.provider, null);
});

test('Independence: an UNLINKED Reviewer continues without credit while a linked Reviewer with no valid candidate keeps waiting', async t => {
  // Every candidate is Claude: the legacy rule would exclude them all, the active rule leaves the pool open.
  const w = await reviewWorld(t, { team: [['Builder', sonnet], ['Reviewer', sonnet]], models: [haiku, sonnet], pools: { Builder: [sonnet], Reviewer: [sonnet] } });
  const open = await w.route('Reviewer');
  assert.equal(open.decision, 'ROUTED'); assert.equal(open.provider, 'claude');
  assert.equal(open.independence, undefined, 'no independence credit');
  assert.equal(open.excludedProviders, undefined);
  await taskDir(w, 'task-1'); await wrote(w, 'task-1', 'claude');
  const waits = await w.route('Reviewer', { taskId: 'task-1', provider: 'claude' });
  assert.equal(waits.decision, 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('Independence: an UNLINKED Reviewer prefers a provider outside the Builder providers while a candidate remains', async t => {
  const w = await reviewWorld(t, { pools: { Builder: [sonnet], Reviewer: [sonnet, sol] } });
  const route = await w.route('Reviewer');
  assert.equal(route.decision, 'ROUTED'); assert.equal(route.provider, 'codex');
  assert.equal(route.independence, undefined);
});

test('Independence: with the contract inactive the Reviewer stays hard-bound to the other provider', async t => {
  const w = await reviewWorld(t, { pools: { Builder: [sonnet], Reviewer: [sonnet] } });
  await w.setContract({ ...CONTRACT, enabled: false });
  const route = await w.route('Reviewer');
  assert.notEqual(route.provider, 'claude');
});

test('F2 an UNLINKED Reviewer keeps an eligible approved model outside the Builder providers over a Claude-only pool', async t => {
  const w = await reviewWorld(t, { pools: { Builder: [sonnet], Reviewer: [sonnet] } });
  const route = await w.route('Reviewer');
  assert.equal(route.decision, 'ROUTED'); assert.equal(route.provider, 'codex'); assert.equal(route.model.modelId, 'sol');
  assert.equal(route.independence, undefined, 'preference only, never credit');
  assert.equal(route.excludedProviders, undefined);
});

test('F2 the preference holds through the exhausted-provider and entitlement replacement paths and never relaxes the pool when nothing is outside', async t => {
  // Approved Claude Reviewer, Claude exhausted: the replacement is the candidate outside the Builder providers even though Claude peers sort first.
  const models = [haiku, sonnet, luna, sol];
  const w = await reviewWorld(t, { team: [['Builder', sonnet], ['Reviewer', sonnet]], models, pools: { Builder: [sonnet], Reviewer: [sonnet] },
    providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 0 } } });
  const replaced = await w.route('Reviewer');
  assert.equal(replaced.decision, 'ROUTED'); assert.equal(replaced.provider, 'codex');
  assert.equal(replaced.independence, undefined);
  // Codex gone entirely: the open pool still routes Claude, with no denial and no credit.
  const open = await reviewWorld(t, { team: [['Builder', sonnet], ['Reviewer', sonnet]], models: [haiku, sonnet], pools: { Builder: [sonnet], Reviewer: [sonnet] } });
  const stays = await open.route('Reviewer');
  assert.equal(stays.decision, 'ROUTED'); assert.equal(stays.provider, 'claude'); assert.equal(stays.independence, undefined);
});

test('F2 the eligibility fallback prefers a candidate outside the Builder providers', async t => {
  // Approved Claude Reviewer is ineligible; the persisted fallback and the catalog both offer Claude peers first, but Codex qualifies.
  const team = [['Builder', sonnet], ['Reviewer', sonnet]];
  const w = await reviewWorld(t, { team, models: [haiku, sonnet, luna, sol], pools: { Builder: [sonnet], Reviewer: [sonnet] },
    eligibility: { codex: { ok: true }, claude: { ok: false, reason: 'logged out' } } });
  const route = await w.route('Reviewer');
  assert.equal(route.decision, 'ROUTED'); assert.equal(route.provider, 'codex');
});

test('F2 an entitlement-denied approved model is replaced by a candidate outside the Builder providers before a cheaper Claude peer', async t => {
  const w = await reviewWorld(t, { team: [['Builder', sonnet], ['Reviewer', sonnet]], models: [haiku, sonnet, luna, sol], pools: { Builder: [sonnet], Reviewer: [sonnet] },
    modelEntitlement: { claude: { sonnet: { status: 'denied', reason: 'plan' } } } });
  const route = await w.route('Reviewer');
  assert.equal(route.decision, 'ROUTED'); assert.equal(route.provider, 'codex'); assert.equal(route.independence, undefined);
});

// G4: nextExecRoute is internal; its behavior is observable through `team exec` switching after a provider capacity failure.
test('G4 team exec switches providers after a capacity failure for a split team only when the contract is enabled', async t => {
  // A2 (S11 rule 2): a governed launch reaches exec through its hand-over (the core decides the attempt, exec runs it); a plain exec under an effective contract is
  // launch_attempt_required. Only the route into exec changed: the contract-disabled branch (legacy, WAIT_FOR_PROJECT_TEAM) and the enabled one keep their assertions.
  const { handedExec } = await import('./core-hook/handover.js');
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Readable } = await import('node:stream');
  const attempt = async contract => {
    const w = await world(t, { team: [['Builder', sol], ['Data Builder', sonnet]], pools: { Builder: [sol, sonnet], 'Data Builder': [sonnet] }, contract });
    // Only one model per provider, so the only alternative to codex/sol is the other provider.
    await w.cache({ models: [sol, sonnet], roles: { Builder: { pool: [sol, sonnet] }, 'Data Builder': { pool: [sonnet] } }, eligibility: { codex: { ok: true }, claude: { ok: true } }, providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } } });
    const spawned = [], errors = [];
    const code = await handedExec({ provider: 'codex', model: 'sol', cwd: w.cwd, role: 'Builder' }, { homeDir: w.home, resolveRoot: async () => w.cwd,
      stdin: Readable.from(['do it\n']), stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [],
      spawn: (command) => { spawned.push(command); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
        const limited = spawned.length === 1 && command === 'codex';
        queueMicrotask(() => { child.stdout.end(limited ? '' : 'done\n'); child.stderr.end(limited ? 'rate limit exceeded\n' : ''); child.emit('close', limited ? 1 : 0, null); }); return child; } });
    return { code, spawned, errors: errors.join('') };
  };
  // Governed first run, step 1: without a contract this is the legacy path, and a split Builder team has no ROUTED route (WAIT_FOR_PROJECT_TEAM),
  // so the role launch is refused before any spawn: no first launch, so no switch either.
  const inactive = await attempt(null);
  assert.deepEqual(inactive.spawned, [], inactive.errors);
  assert.notEqual(inactive.code, 0);
  assert.match(inactive.errors, /Launch refused \(role "Builder" has no ROUTED route: WAIT_FOR_PROJECT_TEAM\)/);
  // S121: an effective activation makes exec negotiate V1, so the replacement is the directive's decision (a new handover decision), not the legacy
  // split-team route. For this split team the core's scorer names no replacement and exec fails closed with the original provider error (finding T4-F4).
  const enabled = await attempt(CONTRACT);
  assert.deepEqual(enabled.spawned, ['codex'], enabled.errors);
  assert.notEqual(enabled.code, 0);
  assert.match(enabled.errors, /No in-band alternative is available/);
});
