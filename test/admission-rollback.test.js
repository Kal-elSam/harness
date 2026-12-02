import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture, tree } from './team-route-fixture.test.js';
import { admissionContractPath, runAdmissionCli } from '../src/global/team/admission-contract.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';

// Slice D3 (S101): rollback restores today's routes, never edits or deletes an approved split team, and says so.
const PROVIDERS = ['codex', 'claude'];
// The rows carry the benchmark values the real scorer needs to qualify them (03B: an approved seat is not a qualified model); the indices below keep their values.
const model = (adapterId, modelId, price) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', ...EVIDENCE.measured, intelligenceIndex: 40, codingIndex: 90, agenticIndex: 90, priceInputPerMTok: price, priceOutputPerMTok: price, utility: 1 });
const sol = model('codex', 'sol', 3), sonnet = model('claude', 'sonnet', 3);
const SPLIT = [['Builder', sol], ['Data Builder', sonnet]];

async function world(t, team = SPLIT) {
  const f = await fixture(t);
  await mkdir(join(f.cwd, '.kairo'), { recursive: true });
  await writeFile(join(f.cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Data Builder', description: 'Builds data pipelines', extends: 'Builder' }] }));
  // A real strategy carries the capability requirement of every role of its team, the custom one included (03B: the scorer needs a role definition to qualify a seat): the role's own registry definition, a custom role takes its source role's.
  const strategy = { ...f.strategy, projectTeam: team.map(([role, m]) => ({ role, model: m, assignmentSource: 'recommended' })), roleCapabilities: Object.fromEntries(team.map(([role]) => [role, ROLE_REGISTRY[role === 'Data Builder' ? 'Builder' : role].capabilities])) };
  await writeProjectStrategy(f.home, f.cwd, strategy);
  await f.cache({ roles: Object.fromEntries(team.map(([role, m]) => [role, { pool: [m] }])), models: [sol, sonnet],
    eligibility: { codex: { ok: true }, claude: { ok: true } }, providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } } });
  const route = role => readTeamRoute({ role, cwd: f.cwd, homeDir: f.home, admissionContract: 1 }, { teamProviders: PROVIDERS, readUsageSamples: async () => [], readManualPicks: async () => ({}) });
  const run = async action => {
    const out = [], errors = [];
    const saved = process.exitCode; process.exitCode = undefined;
    const result = await runAdmissionCli({ cwd: f.cwd, admissionAction: action, yes: action === 'enable', json: true, ...(action === 'activate' ? { hookProtocol: 'kairo.launch-directive/v1' } : {}) },
      { homeDir: f.home, resolveRoot: async () => f.cwd, teamProviders: PROVIDERS, log: line => out.push(line), error: line => errors.push(line), isInteractive: () => true });
    const exitCode = process.exitCode ?? 0; process.exitCode = saved;
    return { result, out, errors, exitCode };
  };
  const strategyPath = join(f.home, '.harness', 'sessions', (await import('../src/global/next/project-key.js')).projectKeyForPath(f.cwd), 'project-strategy.json');
  return { ...f, route, run, strategyPath };
}

test('Rollback: enable, split team routed, disable restores the legacy block, keeps the team and names the split', async t => {
  const w = await world(t);
  assert.equal((await w.run('enable')).exitCode, 0);
  // S121: an enabled file alone keeps the legacy vetoes; only the effective activation lifts V1 to V6.
  assert.equal((await w.route('Builder')).decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal((await w.run('activate')).exitCode, 0);
  assert.equal((await w.route('Builder')).decision, 'ROUTED');
  assert.equal((await w.route('Data Builder')).decision, 'ROUTED');
  const stored = await readFile(w.strategyPath, 'utf8');
  const disabled = await w.run('disable');
  assert.equal(disabled.exitCode, 0);
  // Routes return to today's rules.
  for (const role of ['Builder', 'Data Builder']) {
    const route = await w.route(role);
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', role);
    assert.match(route.why, /All Builders must use one provider so review can use the other; rebuild and approve the team\./);
    assert.equal(route.admissionContract, undefined);
  }
  // The approval is neither deleted nor modified.
  assert.equal(await readFile(w.strategyPath, 'utf8'), stored);
  // The disable names the split team and advises a rebuild; stdout stays the machine-readable result.
  assert.equal(disabled.out.length, 1);
  const body = JSON.parse(disabled.out[0]);
  assert.deepEqual([body.action, body.applied, body.state, body.reason], ['disable', true, 'inactive', 'disabled']);
  assert.deepEqual(body.splitTeam, { roles: ['Builder', 'Data Builder'], providers: ['claude', 'codex'] });
  const warning = disabled.errors.join('\n');
  assert.match(warning, /still registered/);
  assert.match(warning, /Builder, Data Builder/);
  assert.match(warning, /claude, codex/);
  assert.match(warning, /has not been modified/);
  assert.match(warning, /blocked under the earlier rules/);
  assert.match(warning, /kairo team rebuild/);
});

test('Rollback: disabling a project without a split team prints and returns exactly what it did before', async t => {
  const w = await world(t, [['Builder', sol]]);
  await w.run('enable');
  const disabled = await w.run('disable');
  assert.deepEqual(disabled.errors, []);
  assert.deepEqual(Object.keys(JSON.parse(disabled.out[0])).sort(), ['action', 'applied', 'path', 'reason', 'state']);
  const again = await w.run('disable');
  assert.deepEqual(again.errors, []);
  const noFile = await world(t, [['Builder', sol]]);
  const absent = await noFile.run('disable');
  assert.deepEqual([absent.errors, JSON.parse(absent.out[0]).reason], [[], 'absent']);
});

test('Rollback: the split-team warning also appears in text mode and when the file was already gone, and never alters the strategy', async t => {
  const w = await world(t);
  const before = await tree(w.home);
  const out = [], errors = [];
  await runAdmissionCli({ cwd: w.cwd, admissionAction: 'disable' }, { homeDir: w.home, resolveRoot: async () => w.cwd, teamProviders: PROVIDERS, log: line => out.push(line), error: line => errors.push(line) });
  assert.deepEqual(out, ['Admission contract is already inactive (no file).']);
  assert.match(errors.join('\n'), /still registered/);
  assert.deepEqual(await tree(w.home), before, 'disable of an absent file writes nothing');
});

test('Rollback: an unreadable strategy never fails the disable', async t => {
  const w = await world(t);
  await w.run('enable');
  const out = [], errors = [];
  const saved = process.exitCode; process.exitCode = undefined;
  await runAdmissionCli({ cwd: w.cwd, admissionAction: 'disable', json: true }, { homeDir: w.home, resolveRoot: async () => w.cwd, teamProviders: PROVIDERS,
    readProjectStrategy: async () => { throw new Error('strategy unreadable'); }, log: line => out.push(line), error: line => errors.push(line) });
  const code = process.exitCode ?? 0; process.exitCode = saved;
  assert.equal(code, 0);
  assert.equal(JSON.parse(out[0]).applied, true);
  assert.deepEqual(errors, []);
});

test('the documentation states the active case, the rollback warning, indirect disable and that guard and enforcement are declarations', async () => {
  const docs = (await readFile(resolve('docs/cli-reference.md'), 'utf8')).replace(/\s+/g, ' ');
  for (const text of [
    'Reviewer and Security Reviewer must use a different provider than every Builder',
    'With the contract inactive',
    'With the contract active',
    'split team approved under an active contract stays registered after `team admission disable`',
    'kairo team rebuild',
    'can also be invoked indirectly',
    'operational declarations, not proof',
  ]) assert.ok(docs.includes(text), text);
});

test('the real CLI disable names the split team on stderr and keeps stdout a single JSON line', async t => {
  const w = await world(t);
  await mkdir(dirname(admissionContractPath(w.home, w.cwd)), { recursive: true });
  await writeFile(admissionContractPath(w.home, w.cwd), JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0' }));
  const env = { ...process.env, HARNESS_HOME: w.home };
  for (const key of ['KAIRO_HOST', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'OPENCODE_CLIENT']) delete env[key];
  const ran = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'admission', 'disable', '--json', '--cwd', w.cwd], { env, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(JSON.parse(ran.stdout).applied, true);
  assert.match(ran.stderr, /still registered/);
});
