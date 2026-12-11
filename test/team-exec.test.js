import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdtemp, readFile, rm, mkdir, writeFile, chmod, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture } from './team-route-fixture.test.js';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { launchBillingGate } from '../src/global/intelligence/billing-policy.js';
import { withEvidence } from './helpers/synthetic-evidence.js';
import { containedClaudeArgv, containmentFake } from './helpers/containment-fake.mjs';

const prompt = 'Keep `code`, $HOME and <tag> intact.\n';
// Governed first run, step 1: a legacy (non-negotiated) role launch needs a ROUTED route on its own provider and model
// (test/exec-route-gate-repro.test.js pins that gate). These tests are about argv, output, ledger and admission, not routing, so
// every legacy route read answers that the launched provider and model are the role's routed seat. A negotiated read
// (launchProtocol set) still reaches the real core, and a test that injects its own readTeamRoute keeps it.
const seatedAs = options => async (args, deps) => args.launchProtocol !== undefined ? readTeamRoute(args, deps)
  : { decision: 'ROUTED', role: args.role, provider: options.provider, model: { modelId: options.model } };
const seatedExec = async (options, deps = {}) => (await import('../src/global/team/team-exec.js')).runTeamExecCli(options, { readTeamRoute: seatedAs(options), ...deps });
// L2 U3: the exhaustion fallback names an installed agent only, so a test that expects a name installs that agent first.
async function installAgents(f, ...names) {
  await mkdir(join(f.home, '.claude', 'agents'), { recursive: true });
  for (const name of names) await writeFile(join(f.home, '.claude', 'agents', `${name}.md`), `---\nname: ${name}\n---\nbody\n`);
}
async function setup(t, result = {}) {
  const home = await mkdtemp(join(tmpdir(), 'team-exec-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [], output = [], errors = [];
  // Hermetic: the Codex adapter reads the trust state from CODEX_HOME, so it always points at a temporary directory.
  return { home, calls, output, errors, deps: {
    homeDir: home, resolveRoot: async () => home, env: { ...process.env, CODEX_HOME: join(home, 'codex-home-trust') },
    stdin: Readable.from([prompt]), stdout: { write: x => output.push(String(x)) },
    stderr: { write: x => errors.push(String(x)) },
    isModelExecutable: async () => true,
    readCatalogs: async () => [],
    requireSubscriptionSession: false, // fake binaries and temp CODEX_HOME carry no ChatGPT session; the session check has its own tests (exec-credential-isolation)
    containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }), // B2 test seam: a Reviewer launch never runs a real sandbox canary here (the canary has its own tests)
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end(result.stdout ?? 'answer\n'); child.stderr.end(result.stderr ?? '');
        child.emit('close', result.code ?? 0, null);
      });
      return child;
    },
  }};
}
test('exec Claude role forwards Builder into the isolated adapter launch', async t => {
  const f = await setup(t);
  f.deps.env = { HOME: f.home, CLAUDE_CONFIG_DIR: join(f.home, '.claude'), PATH: '/usr/bin:/bin' };
  assert.equal(await seatedExec({ provider: 'claude', model: 'claude-sonnet-5-5', cwd: f.home, role: 'Builder' }, f.deps), 0);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].args, ['--model', 'claude-sonnet-5-5', '--safe-mode', '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'auto', '--permission-prompts', 'none', prompt]);
});

test('exec Claude without a role preserves byte-identical argv', async t => {
  const f = await setup(t);
  f.deps.env = { HOME: f.home, CLAUDE_CONFIG_DIR: join(f.home, '.claude'), PATH: '/usr/bin:/bin' };
  assert.equal(await seatedExec({ provider: 'claude', model: 'claude-sonnet-5-5', cwd: f.home }, f.deps), 0);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].args, ['--model', 'claude-sonnet-5-5', '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'auto', '--permission-prompts', 'none', prompt]);
});

test('exec Claude Builder billing gate refuses the first attempt before any spawn', async t => {
  const f = await setup(t);
  f.deps.env = { HOME: f.home, CLAUDE_CONFIG_DIR: join(f.home, '.claude'), PATH: '/usr/bin:/bin' };
  // Bypass only executability: the real first-attempt launchBillingGate must refuse,
  // rather than an earlier catalog check or a hook in the child.
  let executableChecks = 0;
  f.deps.isModelExecutable = async () => { executableChecks++; return true; };
  let routeReads = 0;
  f.deps.readTeamRoute = async () => { routeReads++; throw new Error('billing must refuse before the seat route'); };
  const billing = launchBillingGate({ provider: 'claude', model: 'claude-fable-5-1' });
  assert.ok(billing, 'fixture model must be billing-blocked');
  const previous = process.exitCode;
  try {
    assert.equal(await seatedExec({ provider: 'claude', model: 'claude-fable-5-1', cwd: f.home, role: 'Builder' }, f.deps), 1);
    assert.equal(executableChecks, 1);
    assert.equal(f.calls.length, 0);
    assert.equal(routeReads, 0);
    assert.equal(f.errors.join(''), `Launch refused: ${billing.message} Nothing was launched.\n`);
    assert.equal(await readFile(launchLedgerPath(f.home, f.home), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    }), '');
  } finally { process.exitCode = previous; }
});

for (const [provider, model, command] of [
  ['codex', 'gpt-test', 'codex'], ['claude', 'claude-sonnet-5-5', 'claude'],
  ['cursor', 'composer-test', 'cursor-agent'], ['opencode', 'vendor/test', 'opencode'],
  ['opencode-go', 'opencode-go/test', 'opencode'], ['pi', 'test', 'pi'],
  ['gemini', 'gemini-test', 'gemini'],
]) test(`exec ${provider} uses adapter argv and per-launch model without a shell`, async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t);
  const code = await runTeamExecCli({ provider, model, cwd: f.home, role: 'odd-worker' }, f.deps);
  assert.equal(code, 0);
  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  assert.equal(call.command, command);
  assert.equal(call.options.shell, false);
  // A writable Codex launch is started in the canonical directory its trust lookup used; other providers keep the cwd as given.
  assert.equal(call.options.cwd, provider === 'codex' ? await realpath(f.home) : f.home);
  assert.ok(call.args.includes(model)); assert.ok(call.args.includes(prompt));
  assert.equal(f.output.join(''), 'answer\n');
  const rows = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => r.source), ['launch', 'outcome']);
  assert.ok(rows.every(r => r.adapterId === provider && r.modelId === model && r.role === 'odd-worker'));
  assert.equal(rows[1].status, 'completed');
});
test('exec rejects unknown providers before spawning with one-line error', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t);
  assert.notEqual(await runTeamExecCli({ provider: 'unknown', model: 'test' }, f.deps), 0);
  assert.equal(f.calls.length, 0); assert.equal(f.errors.join('').trim().split('\n').length, 1);
});
test('exec rejects models not executable for provider before spawning', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t); f.deps.isModelExecutable = async () => false;
  assert.notEqual(await runTeamExecCli({ provider: 'codex', model: 'not-available' }, f.deps), 0);
  assert.equal(f.calls.length, 0); assert.match(f.errors.join(''), /not executable/);
});
test('exec runs a catalog model without an approved team or routing cache', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t);
  f.deps.isModelExecutable = async () => false;
  f.deps.readCatalogs = async () => [{ adapterId: 'codex', models: [{ id: 'gpt-test' }] }];
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test' }, f.deps), 0);
  assert.equal(f.calls.length, 1); assert.equal(f.errors.join(''), '');
});
test('exec refuses an unknown Codex model for a governed role before spawn or ledger write', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t);
  delete f.deps.isModelExecutable;
  let catalogReads = 0;
  f.deps.readCatalogs = async () => { catalogReads++; return [{ adapterId: 'codex', models: [{ id: 'gpt-test' }] }]; };
  let routeReads = 0;
  f.deps.readTeamRoute = async () => { routeReads++; throw new Error('unknown model must not reach the seat route'); };
  const previous = process.exitCode;
  try {
    assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-unknown', cwd: f.home, role: 'Builder' }, f.deps), 1);
    assert.equal(f.calls.length, 0); assert.match(f.errors.join(''), /Model "gpt-unknown" is not executable for codex/);
    assert.equal(catalogReads, 1);
    assert.equal(routeReads, 0);
    await assert.rejects(readFile(launchLedgerPath(f.home, f.home)), { code: 'ENOENT' });
  } finally { process.exitCode = previous; }
});
test('exec streams stderr, preserves child exit code and records exhaustion', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t, { stdout: 'partial\n', stderr: 'Error: usage_limit_reached\n', code: 17 });
  await installAgents(f, 'kairo-builder');
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'test', role: 'Builder' }, f.deps), 17);
  assert.equal(f.output.join(''), 'status: blocked\nreason: Error: usage_limit_reached\nfallback: kairo-builder\n'); assert.equal(f.errors.join(''), 'Error: usage_limit_reached\n');
  const rows = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows[1].status, 'exhausted'); assert.ok(rows[1].expiresAt);
});
test('exec exhaustion fallback names the Kairo Claude agent of the role', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t, { stderr: 'Error: usage_limit_reached\n', code: 1 });
  await installAgents(f, 'kairo-reviewer');
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'test', role: 'Reviewer' }, f.deps), 1);
  assert.match(f.output.join(''), /\nfallback: kairo-reviewer\n$/);
});
test('exec records ordinary child failure without exhaustion', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t, { stderr: 'ordinary failure\n', code: 3 });
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'test' }, f.deps), 3);
  const rows = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows[1].status, 'failed');
});


test('exec CLI parses provider/model/cwd/role while preserving route arguments', async () => {
  const { parseArgs } = await import('../src/cli.js');
  const exec = parseArgs(['team', 'exec', '--provider', 'codex', '--model=gpt-test', '--cwd', '/tmp/project', '--role', 'odd-worker']);
  assert.equal(exec.options.teamAction, 'exec');
  assert.equal(exec.options.provider, 'codex'); assert.equal(exec.options.model, 'gpt-test');
  assert.equal(exec.options.role, 'odd-worker'); assert.equal(exec.options.cwd, '/tmp/project');
  const route = parseArgs(['team', 'route', '--role', 'Builder', '--json']);
  assert.equal(route.command, 'team'); assert.equal(route.options.role, 'Builder'); assert.equal(route.options.json, true);
});

test('cached executability checks exact provider/model, freshness, access and entitlement', async t => {
  const { isTeamModelExecutable } = await import('../src/global/team/team-exec.js');
  const { routingInputCachePath } = await import('../src/global/team/routing-input-cache.js');
  const f = await setup(t);
  const path = routingInputCachePath(f.home, f.home);
  await mkdir(join(path, '..'), { recursive: true });
  const input = { homeDir: f.home, projectRoot: f.home, provider: 'codex', model: 'gpt-test', now: () => 10000000 };
  const cache = { schema: 'kairo.routing-input-cache/v2', generatedAt: 10000000,
    models: [{ adapterId: 'codex', modelId: 'gpt-test', accessMode: 'automatic' }], eligibility: { codex: { ok: true } } };
  for (const [change, expected] of [
    [{}, true], [{ generatedAt: 0 }, false], [{ generatedAt: 10000001 }, false],
    [{ models: [{ adapterId: 'claude', modelId: 'gpt-test', accessMode: 'automatic' }] }, false],
    [{ models: [{ adapterId: 'codex', modelId: 'gpt-test', accessMode: 'manual' }] }, false],
    [{ eligibility: { codex: { ok: false } } }, false],
    [{ modelEntitlement: { codex: { 'gpt-test': { status: 'denied' } } } }, false],
    [{ modelEntitlement: { codex: { 'gpt-test': { status: 'allowed' } } } }, true],
  ]) {
    await writeFile(path, JSON.stringify({ ...cache, ...change }));
    assert.equal(await isTeamModelExecutable(input), expected, JSON.stringify(change));
  }
});

test('exec spawn error closes recorded launch as failed', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t);
  f.deps.spawn = () => { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => child.emit('error', new Error('not installed'))); return child; };
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'test' }, f.deps), 1);
  const rows = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows[1].status, 'failed');
});

test('exec with noRecord leaves the ledger to the router: no launch or outcome rows', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t);
  const rows = [];
  f.deps.appendLaunchRecord = async (...args) => rows.push(['launch', args]);
  f.deps.appendOutcomeRecord = async (...args) => rows.push(['outcome', args]);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', cwd: f.home, noRecord: true }, f.deps), 0);
  assert.deepEqual(rows, []);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', cwd: f.home }, { ...f.deps, stdin: Readable.from(['again']) }), 0);
  assert.deepEqual(rows.map(r => r[0]), ['launch', 'outcome']);
});

for (const [role, fallback] of [['Debugger (fix)', 'kairo-debugger-fix'], ['Backend Builder', 'kairo-backend-builder'], ['Frontend Builder', 'kairo-frontend-builder']]) {
  test(`exec exhaustion keeps the role: ${role} falls back to ${fallback}`, async t => {
    const runTeamExecCli = seatedExec;
    const f = await setup(t, { stderr: 'Error: usage_limit_reached\n', code: 1 });
    await installAgents(f, fallback);
    assert.equal(await runTeamExecCli({ provider: 'codex', model: 'test', role }, f.deps), 1);
    assert.match(f.output.join(''), new RegExp(`\\nfallback: ${fallback}\\n$`));
  });
}
test('exec exhaustion of an unknown role is blocked with a fallback line that names no agent (L11)', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t, { stderr: 'Error: usage_limit_reached\n', code: 1 });
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'test', role: 'Astronomer' }, f.deps), 1);
  assert.equal(f.output.join(''), 'status: blocked\nreason: Error: usage_limit_reached\nfallback: none (no Kairo agent is registered for this role)\n');
});
test('exec exhaustion of Mobile Builder never names kairo-builder: the suffix is not the role (L11)', async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t, { stderr: 'Error: usage_limit_reached\n', code: 1 });
  await installAgents(f, 'kairo-builder');
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'test', role: 'Mobile Builder' }, f.deps), 1);
  assert.doesNotMatch(f.output.join(''), /fallback: kairo-builder/);
});

for (const [provider, model, expected] of [
  ['codex', 'gpt-test', ['-c', 'model_reasoning_effort="high"']],
  ['claude', 'claude-sonnet-5-5', ['--effort', 'high']],
  ['opencode-go', 'opencode-go/test', ['--model', 'opencode-go/test#high']],
]) test(`exec forwards explicit effort to ${provider} without changing task or model identity`, async t => {
  const runTeamExecCli = seatedExec;
  const f = await setup(t);
  assert.equal(await runTeamExecCli({ provider, model, effort: 'high', noRecord: true }, f.deps), 0);
  const args = f.calls[0].args;
  assert.ok(args.some((arg, i) => arg === expected[0] && args[i + 1] === expected[1]), JSON.stringify(args));
  assert.ok(args.includes(prompt));
  assert.equal(f.output.join(''), 'answer\n');
});

test('exec parses optional effort and refuses unsupported effort instead of silently ignoring it', async t => {
  const { parseArgs } = await import('../src/cli.js');
  assert.equal(parseArgs(['team', 'exec', '--provider', 'codex', '--model', 'test', '--effort', 'high']).options.effort, 'high');
  assert.equal(parseArgs(['team', 'exec', '--provider=codex', '--model=test', '--effort=low']).options.effort, 'low');
  const runTeamExecCli = seatedExec;
  for (const options of [{ provider: 'cursor', effort: 'high' }, { provider: 'codex', effort: '";bad' }]) {
    const f = await setup(t);
    assert.equal(await runTeamExecCli({ model: 'test', ...options }, f.deps), 1);
    assert.equal(f.calls.length, 0);
    assert.match(f.errors.join(''), /effort/);
  }
});

async function execBinaryFixture(t, { provider = 'codex', error = '', alternatives = true, sameProvider = false, retryError = '', structured = false } = {}) {
  const f = await fixture(t);
  // Claude ids are real included lines (billing slice 1 refuses an unrecognized Claude line); Codex ids stay synthetic.
  const idOf = (adapterId, base) => adapterId !== 'claude' ? base : { first: 'claude-sonnet-5-5', next: 'claude-opus-5-5', 'cross-provider': 'claude-haiku-5-5' }[base];
  // Every row carries benchmark evidence the scorer qualifies: the subject is the retry, not qualification (03B: an approved seat is not a qualified model).
  const first = withEvidence({ ...f.model, adapterId: provider, modelId: idOf(provider, 'first') });
  const nextAdapter = sameProvider ? provider : provider === 'codex' ? 'claude' : 'codex';
  const next = withEvidence({ ...first, adapterId: nextAdapter, modelId: idOf(nextAdapter, 'next') });
  const models = [first, ...(alternatives ? [next] : [])];
  if (sameProvider) models.push({ ...next, adapterId: 'claude', modelId: idOf('claude', 'cross-provider') });
  const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Builder', model: first }] });
  await f.cache({ models, roles: { Builder: { pool: models } } });
  const bin = join(f.home, 'bin'), trace = join(f.home, 'calls.jsonl');
  await mkdir(bin);
  for (const name of ['codex', 'claude']) {
    await writeFile(join(bin, name), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2), model = args[args.indexOf('--model') + 1];
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ provider: ${JSON.stringify(name)}, model, args }) + '\\n');
const error = model === ${JSON.stringify(first.modelId)} ? ${JSON.stringify(error)} : ${JSON.stringify(retryError)};
if (error) { (${JSON.stringify(structured)} ? process.stdout : process.stderr).write(error + '\\n'); process.exit(17); }
process.stdout.write(${JSON.stringify(name === 'codex' ? '{"type":"item.completed","item":{"type":"agent_message","text":"answer"}}\n' : 'answer\n')});
`, { mode: 0o755 });
  }
  // The production CLI requires a ChatGPT subscription session for Codex: a fake store (mode and placeholder values only, no real token).
  await mkdir(join(f.home, '.codex'), { recursive: true });
  await writeFile(join(f.home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: 'fake-access', refresh_token: 'fake-refresh' } }));
  const env = { ...process.env, HOME: f.home, HARNESS_HOME: f.home, PATH: bin + ':' + process.env.PATH };
  for (const key of ['KAIRO_HOST', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'OPENCODE_CLIENT']) delete env[key];
  const cacheBefore = await readFile(f.path, 'utf8');
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'exec', '--cwd', f.cwd,
    '--role', 'Builder', '--provider', provider, '--model', first.modelId, '--effort', 'medium'], { env, input: prompt, encoding: 'utf8' }); // G1: the route's own effort for the role (an explicit different effort is refused)
  // A refusal before any spawn leaves no call log: surface its reason instead of an ENOENT.
  const calls = (await readFile(trace, 'utf8').catch(() => { throw new Error(`nothing was spawned: ${result.stderr}`); })).trim().split('\n').map(JSON.parse);
  const rows = (await readFile(launchLedgerPath(f.home, f.cwd), 'utf8')).trim().split('\n').map(JSON.parse);
  return { ...f, result, calls, rows, first, next, cacheBefore };
}

// Capacity and rate-limit failures switch once, prefer the same provider, and leave an auditable ledger.
test('exec CLI retries provider capacity and rate-limit errors with the next routed model', async t => {
  for (const scenario of [
    { error: 'ERROR: Selected model is at capacity. Please try a different model.', sameProvider: true },
    { error: 'ERROR: Selected model is at capacity. Please try a different model.' },
    { error: 'ERROR: rate_limit_exceeded' },
    { error: JSON.stringify({ type: 'error', message: 'Selected model is at capacity. Please try a different model.' }), structured: true },
    { error: JSON.stringify({ type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } }), structured: true },
    { provider: 'claude', error: JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 429 rate_limit_error' }), structured: true },
    { provider: 'claude', error: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}' },
    { provider: 'claude', error: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit reached"}}' },
    { error: 'ERROR: Selected model is at capacity. Please try a different model.', retryError: 'ERROR: Selected model is at capacity. Please try a different model.' },
  ]) {
    const f = await execBinaryFixture(t, scenario);
    assert.equal(f.result.status, scenario.retryError ? 17 : 0, f.result.stderr);
    assert.deepEqual(f.calls.map(({ provider, model }) => [provider, model]), [[f.first.adapterId, f.first.modelId], [f.next.adapterId, f.next.modelId]]);
    assert.ok(f.calls.every(row => row.args.includes(prompt)));
    assert.equal((f.result.stderr.match(/Switched /g) ?? []).length, 1);
    assert.deepEqual(f.rows.map(row => row.source), ['launch', 'outcome', 'launch', 'outcome']);
    assert.deepEqual(f.rows[2].switchedFrom, { adapterId: f.first.adapterId, modelId: f.first.modelId });
    assert.ok(f.rows[2].reason.includes(scenario.error));
    assert.equal(f.rows[3].status, scenario.retryError ? 'failed' : 'completed');
    // Per-attempt effort (replacement never inherits the failed launch's effort) is pinned with distinct routed efforts in test/g1-governed-transport.test.js.
    assert.equal(await readFile(f.path, 'utf8'), f.cacheBefore, 'retry rejection must not change cached entitlement');
  }
});

// Without a qualified alternative, exec preserves the original diagnostic and exit code.
test('exec CLI reports no alternative and preserves the original capacity error', async t => {
  const error = 'ERROR: Selected model is at capacity. Please try a different model.';
  const f = await execBinaryFixture(t, { error, alternatives: false });
  assert.equal(f.result.status, 17);
  assert.ok(f.result.stderr.includes(error));
  assert.match(f.result.stderr, /No in-band alternative/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.rows.at(-1).status, 'failed');
});

// Task failures, including quoted capacity text in task output, never trigger another launch.
test('exec CLI leaves ordinary task failures unchanged', async t => {
  const error = 'Error: Test failed: expected "Selected model is at capacity. Please try a different model."';
  const f = await execBinaryFixture(t, { error });
  assert.equal(f.result.status, 17);
  assert.equal(f.result.stderr, error + '\n');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.rows.map(row => row.status ?? row.source), ['launch', 'failed']);
});

// Successful exec retains output, effort, prompt and exactly one launch/outcome pair.
test('exec CLI successful run is unchanged', async t => {
  const f = await execBinaryFixture(t);
  assert.equal(f.result.status, 0, f.result.stderr);
  assert.equal(f.result.stdout, 'answer\n');
  assert.equal(f.result.stderr, '');
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].args.includes('model_reasoning_effort="medium"'));
  assert.deepEqual(f.rows.map(row => row.status ?? row.source), ['launch', 'completed']);
});

test('C5 attempts correlate by execution id under one task; identity and trace errors preserve execution', async () => {
  const runTeamExecCli = seatedExec;
  const { routingTracePath } = await import('../src/global/team/routing-trace.js');
  const { identityTask } = await import('./task-identity.test.js');
  const f = await setup({ after() {} }, { stdout: 'answer\n', code: 7 });
  await identityTask(f.home);
  const task = 'Kairo-Task-Id: task-1\n' + prompt;
  const options = { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Builder' };
  for (let i = 0; i < 2; i++) assert.equal(await runTeamExecCli(options, { ...f.deps, stdin: Readable.from([task]) }), 7);
  const rows = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  const traces = (await readFile(routingTracePath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(rows.every(r => r.taskId === 'task-1' && r.taskIdStatus === 'linked'));
  assert.equal(rows[0].executionId, rows[1].executionId);
  assert.equal(rows[2].executionId, rows[3].executionId);
  assert.notEqual(rows[0].executionId, rows[2].executionId);
  assert.deepEqual(traces.map(r => r.executionId), [rows[0].executionId, rows[2].executionId]);
  assert.equal(f.output.join(''), 'answer\nanswer\n');
  assert.ok(f.calls.every(c => c.args.includes(task)));
  const retry = await setup({ after() {} }, { stdout: '', stderr: 'Error: rate_limit_error', code: 17 });
  await identityTask(retry.home);
  assert.equal(await runTeamExecCli(options, { ...retry.deps, stdin: Readable.from([task]),
    nextExecRoute: async () => ({ provider: 'codex', model: { modelId: 'test-2' } }) }), 17);
  const attempts = (await readFile(launchLedgerPath(retry.home, retry.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(attempts.map(r => r.taskId), Array(4).fill('task-1'));
  assert.equal(attempts[0].executionId, attempts[1].executionId);
  assert.equal(attempts[2].executionId, attempts[3].executionId);
  assert.notEqual(attempts[0].executionId, attempts[2].executionId);
  const failed = await setup({ after() {} }, { stdout: 'answer\n', code: 7 });
  await mkdir(join(failed.home, '.ai/tasks/unreadable'), { recursive: true });
  assert.equal(await runTeamExecCli({ ...options, taskId: 'unreadable', noRecord: true }, { ...failed.deps,
    appendRoutingTrace: async (_h, _r, input) => { assert.equal(input.taskIdStatus, 'unreadable'); throw Error('trace unavailable'); } }), 7);
  assert.equal(failed.output.join(''), 'answer\n');
  assert.ok(failed.calls[0].args.includes(prompt));
  assert.equal(await runTeamExecCli({ ...options, taskId: 'bad/id', noRecord: true }, { ...failed.deps, stdin: Readable.from([task]) }), 7);
  const noRecord = (await readFile(routingTracePath(failed.home, failed.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual([noRecord[0].taskId, noRecord[0].taskIdStatus], [null, 'invalid']);
  assert.match(noRecord[0].executionId, /^[0-9a-f-]{36}$/);
});


test('wrapper identity reaches first exec attempt; retry traces link without ledger accounting', async t => {
  const runTeamExecCli = seatedExec;
  const { routingTracePath } = await import('../src/global/team/routing-trace.js');
  const f = await setup(t, { stdout: 'answer\n', stderr: 'ERROR: Selected model is at capacity. Please try a different model.\n', code: 17 });
  const task = 'kairo-model: first\nKairo-Execution-Id: execution-123\n' + prompt;
  let ledgerCalls = 0;
  const code = await runTeamExecCli({ provider: 'codex', model: 'first', noRecord: true }, {
    ...f.deps, stdin: Readable.from([task]),
    appendLaunchRecord: async () => { ledgerCalls++; }, appendOutcomeRecord: async () => { ledgerCalls++; },
    nextExecRoute: async () => ({ provider: 'claude', model: { modelId: 'claude-sonnet-5-5' } }),
  });
  const rows = (await readFile(routingTracePath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(code, 17); assert.equal(ledgerCalls, 0); assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(c => c.args.includes(task)));
  assert.equal(f.output.join(''), 'answer\n');
  assert.equal(rows[0].executionId, 'execution-123'); assert.equal(rows[0].parentExecutionId, null);
  assert.notEqual(rows[1].executionId, rows[0].executionId);
  assert.equal(rows[1].parentExecutionId, rows[0].executionId);
  await assert.rejects(readFile(launchLedgerPath(f.home, f.home)), { code: 'ENOENT' });
});

// --- --verify-provider (R2b): opt-in evidence for governed Codex executions ---
const THREAD = '019e0000-aaaa-7bbb-8ccc-0123456789ab';
const EVIDENCE_STDOUT = `${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n${JSON.stringify({ type: 'turn.completed' })}\n`;
const SECRET_VALUE = 'sk-live-secret-value-123';
// trust: the project's Codex trust scenario. 'trusted' (default) seeds an existing decision so the launch argv is the plain one;
// 'none' leaves the Codex home without a decision; 'broken' seeds an unreadable config.
async function evidenceWorld(t, { stdout = EVIDENCE_STDOUT, code = 0, model = 'gpt-test', stderr, trust = 'trusted' } = {}) {
  const f = await setup(t, { stdout, code, stderr });
  const bin = join(f.home, 'bin'), codexHome = join(f.home, 'codex-home'), day = join(codexHome, 'sessions', '2026', '11', '05');
  await mkdir(bin); await mkdir(day, { recursive: true });
  if (trust === 'trusted') await writeFile(join(codexHome, 'config.toml'), `[projects."${await realpath(f.home)}"]\ntrust_level = "trusted"\n`);
  if (trust === 'broken') await writeFile(join(codexHome, 'config.toml'), '[projects\n');
  await writeFile(join(bin, 'codex'), '#!/bin/sh\n'); await chmod(join(bin, 'codex'), 0o755);
  await writeFile(join(day, `rollout-2026-11-05T10-00-00-${THREAD}.jsonl`), [
    { type: 'session_meta', payload: { id: THREAD, originator: 'codex_exec', source: 'exec', model_provider: 'openai', cwd: f.home, cli_version: '0.166.0' } },
    { type: 'turn_context', payload: { turn_id: 'turn-0001', model } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-0001', root_turn_id: 'turn-0001', last_agent_message: 'done', started_at: 1, completed_at: 2, duration_ms: 1000, time_to_first_token_ms: 10 } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const counts = { ps: 0, reads: 0 };
  const codexEvidenceDeps = { platform: 'darwin',
    exec: async (command, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.166.0\n', stderr: '' };
      if (command.endsWith('codesign')) return { code: 0, stdout: '', stderr: 'TeamIdentifier=2DC432GLL2\n' };
      if (command.endsWith('scutil')) return { code: 0, stdout: 'HTTPEnable : 0\n', stderr: '' };
      if (args.join(' ').includes('comm=')) counts.ps++;
      return { code: 0, stdout: '1 /bin/zsh\n', stderr: '' };
    },
    readConfig: async () => { counts.reads++; return { config: { model_provider: 'openai', chatgpt_base_url: 'https://chatgpt.com/backend-api/' }, layers: [{ name: { type: 'user' } }], requirements: null }; },
  };
  const env = { PATH: bin, HOME: f.home, CODEX_HOME: codexHome, OPENAI_API_KEY: SECRET_VALUE, OPENAI_BASE_URL: 'http://evil.invalid', HTTPS_PROXY: 'http://evil.invalid' };
  return { ...f, bin, codexHome, counts, env, deps: { ...f.deps, env, codexEvidenceDeps } };
}
const readTrace = async f => {
  const { routingTracePath } = await import('../src/global/team/routing-trace.js');
  return (await readFile(routingTracePath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
};

test('R2b without --verify-provider launch, trace row and ledger rows stay as before', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { stdout: 'answer\n' });
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker' }, f.deps), 0);
  const call = f.calls[0];
  assert.equal(call.command, 'codex');
  assert.deepEqual(call.args, ['-c', `projects={"${await realpath(f.home)}"={trust_level="untrusted"}}`,
    '--model', 'gpt-test', '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', 'exec', '--json', '--approve-for-me', '--ignore-user-config', prompt]); // L2 S14: governed Codex argv disables multi-agent
  // The child receives the environment the Codex trust lookup used (deps.env minus the paid-API variables, which the subscription-only
  // launch removes; every other variable is untouched).
  const { OPENAI_API_KEY, OPENAI_BASE_URL, ...subscriptionEnv } = f.env;
  assert.deepEqual({ ...call.options.env }, subscriptionEnv);
  assert.equal(call.options.env.OPENAI_API_KEY, undefined);
  assert.equal(call.options.env.CODEX_HOME, f.codexHome);
  assert.equal(f.output.join(''), 'answer\n');
  assert.equal((await readTrace(f))[0].providerEvidence, undefined);
  assert.deepEqual(f.counts, { ps: 0, reads: 0 });
  const rows = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => r.source), ['launch', 'outcome']);
});

test('R2b --verify-provider launches the resolved codex path on the allowlisted env and records provenance without credit in the trace only', async t => {
  const runTeamExecCli = seatedExec;
  const { realpath } = await import('node:fs/promises');
  const f = await evidenceWorld(t);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', verifyProvider: true }, f.deps), 0);
  const call = f.calls[0];
  assert.equal(call.command, join(await realpath(f.bin), 'codex'));
  assert.deepEqual(call.args, ['exec', '-c', `projects={"${await realpath(f.home)}"={trust_level="untrusted"}}`, '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', // L2 S14: governed Codex argv disables multi-agent
    '--json', '--approve-for-me', '--ignore-user-config', '--model', 'gpt-test', '--', prompt]);
  assert.deepEqual(Object.keys(call.options.env).sort(), ['CODEX_HOME', 'HOME', 'PATH']);
  assert.equal(call.options.env.CODEX_HOME, f.codexHome, 'the verified child reads the Codex home the trust lookup read');
  assert.equal(call.options.shell, false);
  const [row] = await readTrace(f);
  const rows = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(row.providerEvidence, { provider: 'codex', status: 'none-detected', providerVerified: false, rolloutLinked: true, requestedModelId: 'gpt-test', servedModelId: null,
    modelVerified: false, threadId: THREAD, executionId: rows[0].executionId, source: 'runtime-rollout', reasons: ['check-unavailable'] });
  assert.equal(f.counts.reads, 0);
  assert.equal(row.schema, 'kairo.routing-trace/v2');
  assert.ok(rows.every(r => !('providerEvidence' in r)));
  assert.deepEqual(rows.map(r => r.source), ['launch', 'outcome']);
  const raw = await readFile((await import('../src/global/team/routing-trace.js')).routingTracePath(f.home, f.home), 'utf8');
  for (const leaked of [prompt.trim(), SECRET_VALUE, 'evil.invalid', f.home, f.codexHome, f.bin]) assert.equal(raw.includes(leaked), false, leaked);
});

test('R2b verifies provenance for a lowercase governed reviewer without write access', async t => {
  const f = await evidenceWorld(t);
  assert.equal(await seatedExec({ provider: 'codex', model: 'gpt-test', role: 'reviewer', verifyProvider: true }, f.deps), 0);
  assert.deepEqual(f.calls[0].args, ['exec', '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--json', '--sandbox', 'read-only', '--ignore-user-config', '--model', 'gpt-test', '--', prompt]); // L2 S14: governed Codex argv disables multi-agent
  const [{ providerEvidence }] = await readTrace(f);
  assert.equal(providerEvidence.status, 'none-detected');
  assert.equal(providerEvidence.providerVerified, false);
  assert.equal(providerEvidence.rolloutLinked, true);
  assert.deepEqual(providerEvidence.reasons, ['check-unavailable']);
  assert.equal(f.counts.reads, 0);
});

test('R2b runs the preflight once per call and a later codex attempt reuses it', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { stdout: EVIDENCE_STDOUT, stderr: 'ERROR: Selected model is at capacity. Please try a different model.\n', code: 17, trust: 'none' });
  const code = await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', verifyProvider: true }, { ...f.deps,
    nextExecRoute: async () => ({ provider: 'codex', model: { modelId: 'gpt-next' } }) });
  assert.equal(code, 17); assert.equal(f.calls.length, 2);
  assert.deepEqual(f.counts, { ps: 1, reads: 0 });
  // Attempt 1 failed (exit 17); attempt 2 requested another model than the shared rollout fixture recorded.
  const evidence = (await readTrace(f)).map(row => row.providerEvidence);
  assert.deepEqual(evidence.map(row => row.status), ['none-detected', 'untrusted']);
  assert.deepEqual(evidence[0].reasons, ['check-unavailable', 'exit-nonzero']);
  assert.deepEqual(evidence.map(row => row.rolloutLinked), [true, false]);
  assert.deepEqual(evidence.map(row => row.reasons.includes('rollout-mismatch')), [false, true]);
});

test('R2b an attempt switched to another provider carries no evidence', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { stdout: EVIDENCE_STDOUT, stderr: 'ERROR: Selected model is at capacity. Please try a different model.\n', code: 17 });
  await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', verifyProvider: true }, { ...f.deps,
    nextExecRoute: async () => ({ provider: 'claude', model: { modelId: 'claude-opus-5-5' } }) });
  const rows = await readTrace(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].providerEvidence.provider, 'codex');
  assert.equal(rows[1].providerEvidence, undefined);
  assert.equal(f.calls[1].command, 'claude');
});

test('R2b evidence failures never change the exit code or stdout and never block the launch', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { stdout: 'answer\n', code: 7, trust: 'none' });
  const broken = { ...f.deps, codexEvidenceDeps: { platform: 'darwin', exec: async () => { throw new Error('no helper'); }, readConfig: async () => { throw new Error('no app-server'); }, readdir: async () => { throw new Error('no sessions'); } } };
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', verifyProvider: true }, broken), 7);
  assert.equal(f.calls.length, 1);
  assert.equal(f.output.join(''), 'answer\n');
  const [row] = await readTrace(f);
  assert.equal(row.providerEvidence.providerVerified, false);
  assert.equal(row.providerEvidence.status, 'none-detected');
});

test('R2b --verify-provider is refused for providers other than codex before any launch', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t);
  assert.equal(await runTeamExecCli({ provider: 'claude', model: 'claude-sonnet-5-5', verifyProvider: true }, f.deps), 1);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.errors, ['Explicit --verify-provider is only supported for codex.\n']);
  await assert.rejects(readFile(launchLedgerPath(f.home, f.home)), { code: 'ENOENT' });
});

test('R2b the CLI parses --verify-provider next to --no-record and lists it in help', () => {
  const run = args => spawnSync(process.execPath, [resolve('bin/kairo.js'), ...args], { input: '', encoding: 'utf8', env: { ...process.env, HOME: tmpdir(), HARNESS_HOME: tmpdir() } });
  const refused = run(['team', 'exec', '--provider', 'claude', '--model', 'claude-sonnet-5-5', '--verify-provider', '--no-record']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Explicit --verify-provider is only supported for codex\./);
  assert.match(run(['help']).stdout, /team exec \[--provider P --model M\] \[--task-sha256 HEX\] \[--effort LEVEL\] \[--cwd PATH\] \[--role R\] \[--no-record\] \[--verify-provider\]/);
});

test('adapter options: --verify-provider keeps one -- after every Kairo flag, with --sandbox read-only, an output file and a dash-led task', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t);
  const out = join(await realpath(tmpdir()), `team-exec-adapter-${process.pid}.md`);
  f.deps.stdin = Readable.from(['--sandbox danger-full-access do it\n']);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', verifyProvider: true, sandbox: 'read-only', effort: 'high', outputFile: out }, f.deps), 0);
  assert.deepEqual(f.calls[0].args, ['exec', '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--json', '-o', out, // L2 S14: governed Codex argv disables multi-agent
    '--sandbox', 'read-only', '--ignore-user-config', '--model', 'gpt-test',
    '-c', 'model_reasoning_effort="high"', '--', '--sandbox danger-full-access do it\n']);
});

test('adapter options: --search with --verify-provider is refused before any spawn or ledger row', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', verifyProvider: true, search: true }, f.deps), 1);
  assert.equal(f.calls.length, 0);
  assert.match(f.errors.join(''), /--search cannot be combined with --verify-provider/);
  await assert.rejects(readFile(launchLedgerPath(f.home, f.home)), { code: 'ENOENT' });
});

test('R2b a stalled evidence read times out as evidence-timeout and preserves exit code and stdout', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { stdout: `answer\n${EVIDENCE_STDOUT}`, code: 7 });
  const stalled = { ...f.deps, codexEvidenceDeps: { ...f.deps.codexEvidenceDeps, evidenceTimeoutMs: 100, readdir: () => new Promise(() => {}) } };
  const started = Date.now();
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', verifyProvider: true }, stalled), 7);
  assert.ok(Date.now() - started < 3000);
  // The raw fallback keeps every line except the one carrying the (private) thread id.
  assert.equal(f.output.join(''), `answer\n${JSON.stringify({ type: 'turn.completed' })}\n`);
  const [row] = await readTrace(f);
  assert.ok(row.providerEvidence.reasons.includes('evidence-timeout'));
  assert.equal(row.providerEvidence.providerVerified, false);
});

test('R4 --verify-provider fails closed with one stderr line, no spawn and no ledger row when CODEX_HOME cannot be resolved', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t);
  const deps = { ...f.deps, codexEvidenceDeps: { ...f.deps.codexEvidenceDeps, resolveCodexHome: () => { throw new Error('no home'); } } };
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', verifyProvider: true }, deps), 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.output.join(''), '');
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /^Verified Codex launch refused: the trusted environment could not be built; nothing was launched\.\n$/);
  await assert.rejects(readFile(launchLedgerPath(f.home, f.home)), { code: 'ENOENT' });
  await assert.rejects(readTrace(f), { code: 'ENOENT' });
  assert.deepEqual(f.counts, { ps: 0, reads: 0 });
});

test('R4 --verify-provider fails closed when the codex executable cannot be resolved, and other preflight failures still launch', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t);
  const deps = { ...f.deps, env: { ...f.env, PATH: join(f.home, 'no-bin') } };
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', verifyProvider: true }, deps), 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /^Verified Codex launch refused: the codex executable could not be resolved; nothing was launched\.\n$/);
  await assert.rejects(readFile(launchLedgerPath(f.home, f.home)), { code: 'ENOENT' });
  await assert.rejects(readTrace(f), { code: 'ENOENT' });
  // An unrelated preflight failure (version helper missing) keeps launching exactly as before.
  const g = await evidenceWorld(t, { stdout: 'answer\n', code: 3 });
  const unavailable = { ...g.deps, codexEvidenceDeps: { platform: 'darwin', exec: async () => { throw new Error('no helper'); }, readConfig: async () => { throw new Error('x'); } } };
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', verifyProvider: true }, unavailable), 3);
  assert.equal(g.calls.length, 1);
});

test('R2b governed verified Codex keeps exec first and roleless Codex preserves byte-identical argv', async t => {
  const runTeamExecCli = seatedExec;
  const verified = await evidenceWorld(t);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', effort: 'low', role: 'odd-worker', verifyProvider: true }, verified.deps), 0);
  assert.deepEqual(verified.calls[0].args, ['exec', '-c', `projects={"${await realpath(verified.home)}"={trust_level="untrusted"}}`, '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', // L2 S14: governed Codex argv disables multi-agent
    '--json', '--approve-for-me', '--ignore-user-config', '--model', 'gpt-test', '-c', 'model_reasoning_effort="low"', '--', prompt]);
  const [trace] = await readTrace(verified);
  assert.equal(trace.providerEvidence.rolloutLinked, true);
  assert.deepEqual(trace.providerEvidence.reasons, ['check-unavailable']);
  assert.equal(verified.counts.reads, 0);
  const plain = await evidenceWorld(t);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', noRecord: true }, plain.deps), 0);
  assert.deepEqual(plain.calls[0].args, ['--model', 'gpt-test', 'exec', '--json', '--approve-for-me', prompt]);
  const plainEffort = await evidenceWorld(t);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', effort: 'low', noRecord: true }, plainEffort.deps), 0);
  assert.deepEqual(plainEffort.calls[0].args, ['-c', 'model_reasoning_effort="low"', '--model', 'gpt-test', 'exec', '--json', '--approve-for-me', prompt]);
});

// S98: team exec applies the same admission predicate. exec is core, so the project file alone decides here.
import { appendLaunchRecord } from '../src/global/team/launch-ledger.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';

async function admissionSetup(t, { contract = true } = {}) {
  const f = await setup(t);
  const dir = join(f.home, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: await realpath(f.home),
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date(Date.now() - 60000).toISOString(),
    artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const path = admissionContractPath(f.home, f.home);
  await mkdir(join(path, '..'), { recursive: true });
  if (contract) await writeFile(path, typeof contract === 'string' ? contract : JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true }));
  // A linked Codex Builder wrote for the task.
  await appendLaunchRecord(f.home, f.home, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', taskId: 'task-1', executionId: 'exec-0000-0001' });
  const ledger = async () => (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  return { ...f, ledger, run: async (options, extra = {}) => {
    const runTeamExecCli = seatedExec;
    return runTeamExecCli({ taskId: 'task-1', role: 'Reviewer', ...options }, { ...f.deps, stdin: Readable.from([prompt]), ...extra });
  } };
}

test('exec refuses an excluded provider for a linked independentReview launch before spawn and writes nothing', async t => {
  const f = await admissionSetup(t);
  const code = await f.run({ provider: 'codex', model: 'gpt-test' });
  assert.notEqual(code, 0);
  assert.equal(f.calls.length, 0);
  assert.match(f.errors.join(''), /wrote for this task, so it cannot review it independently/);
  assert.equal((await f.ledger()).length, 1);
});

test('exec admits the other provider and stamps the trace row active from the file alone', async t => {
  const f = await admissionSetup(t);
  assert.equal(await f.run({ provider: 'claude', model: 'claude-sonnet-5-5' }), 0);
  assert.equal(f.calls.length, 1);
  const { routingTracePath } = await import('../src/global/team/routing-trace.js');
  const traces = (await readFile(routingTracePath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(traces.at(-1).admissionContract, 'active');
});

test('exec is unchanged when inactive: no file, a Builder role, an unlinked or absent task', async t => {
  const absent = await admissionSetup(t, { contract: false });
  assert.equal(await absent.run({ provider: 'codex', model: 'gpt-test' }), 0);
  assert.equal(absent.calls.length, 1); assert.equal(absent.errors.join(''), '');
  const builder = await admissionSetup(t);
  assert.equal(await builder.run({ provider: 'codex', model: 'gpt-test', role: 'Builder' }), 0);
  const unlinked = await admissionSetup(t);
  assert.equal(await unlinked.run({ provider: 'codex', model: 'gpt-test', taskId: 'task-missing' }), 0);
  const none = await admissionSetup(t);
  assert.equal(await none.run({ provider: 'codex', model: 'gpt-test', taskId: undefined }), 0);
});

test('exec with a corrupt configuration is never inactive: a linked Reviewer is denied before any spawn (MA2, F6)', async t => {
  const f = await admissionSetup(t, { contract: '{broken' });
  assert.notEqual(await f.run({ provider: 'codex', model: 'gpt-test' }), 0);
  assert.equal(f.calls.length, 0);
  assert.match(f.errors.join(''), /nothing was launched/);
  assert.doesNotMatch(f.errors.join(''), /inactive/);
});

test('exec refuses an excluded provider chosen by a capacity switch before the second spawn', async t => {
  const f = await admissionSetup(t);
  const failed = await admissionSetup(t);
  const code = await failed.run({ provider: 'claude', model: 'claude-sonnet-5-5' }, {
    spawn: (command, args, options) => { failed.calls.push({ command, args, options }); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end(''); child.stderr.end('Error: rate_limit_error'); child.emit('close', 17, null); }); return child; },
    nextExecRoute: async () => ({ provider: 'codex', model: { modelId: 'gpt-test' } }),
  });
  assert.equal(failed.calls.length, 1);
  assert.notEqual(code, 0);
  assert.match(failed.errors.join(''), /cannot review it independently/);
  assert.equal(f.calls.length, 0);
});

// ---- Codex trust override (finding 10) through the public team exec entry point

test('trust: a project without a decision gets the untrusted override before the global flags and the Codex config is never written', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { trust: 'none' });
  const key = await realpath(f.home);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', noRecord: true }, f.deps), 0);
  assert.deepEqual(f.calls[0].args, ['-c', `projects={"${key}"={trust_level="untrusted"}}`, '--model', 'gpt-test', '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', 'exec', '--json', '--approve-for-me', '--ignore-user-config', prompt]); // L2 S14: governed Codex argv disables multi-agent
  assert.equal(f.calls[0].options.shell, false);
  await assert.rejects(readFile(join(f.codexHome, 'config.toml')), { code: 'ENOENT' });
});

test('trust: with --verify-provider the override travels after exec like effort does (-c is a global clap argument, honored in either position)', async t => {
  // Codex 0.167.0: utils/cli/src/config_override.rs declares -c with global = true on the flattened root struct, and
  // exec/src/cli.rs:56-57 skips its own config_overrides, so cli/src/main.rs:1054 reads every -c, wherever it appears, from the root list.
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { trust: 'none' });
  const key = await realpath(f.home);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', verifyProvider: true }, f.deps), 0);
  assert.deepEqual(f.calls[0].args, ['exec', '-c', `projects={"${key}"={trust_level="untrusted"}}`, '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--json', '--approve-for-me', // L2 S14: governed Codex argv disables multi-agent
   
    '--ignore-user-config', '--model', 'gpt-test', '--', prompt]);
  assert.equal(f.calls[0].args.filter(arg => arg.startsWith('projects=')).length, 1);
  const { providerEvidence } = (await readTrace(f))[0];
  assert.equal(providerEvidence.status, 'none-detected');
  assert.deepEqual(providerEvidence.reasons, ['check-unavailable']);
});

test('trust: an unknown trust state refuses a roleless launch with one stderr line, no spawn, no ledger row and exit 1', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { trust: 'broken' });
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test' }, f.deps), 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /did not assume trust/i);
  assert.equal(f.output.join(''), '');
  await assert.rejects(readFile(launchLedgerPath(f.home, f.home)), { code: 'ENOENT' });
});

// ---- second correction batch: directory and environment binding through team exec

async function linkWorld(t) {
  const { symlink } = await import('node:fs/promises');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'team-exec-link-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, 'B', 'sub'), { recursive: true }); await mkdir(join(base, 'A'));
  await symlink(join(base, 'B', 'sub'), join(base, 'A', 'link'));
  return { lexicalParent: join(base, 'A'), physicalParent: join(base, 'B'), supplied: `${join(base, 'A', 'link')}/..` };
}

test('trust: a cwd with a link and a dot-dot is looked up and spawned as the directory a chdir reaches', async t => {
  const runTeamExecCli = seatedExec;
  const w = await linkWorld(t);
  const f = await evidenceWorld(t, { trust: 'none' });
  await writeFile(join(f.codexHome, 'config.toml'), `[projects."${w.lexicalParent}"]\ntrust_level = "trusted"\n`);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', noRecord: true }, { ...f.deps, resolveRoot: async () => w.supplied }), 0);
  const call = f.calls[0];
  assert.deepEqual(call.args.slice(0, 2), ['-c', `projects={"${w.physicalParent}"={trust_level="untrusted"}}`]);
  assert.equal(call.options.cwd, w.physicalParent);
});

for (const verifyProvider of [false, true]) test(`trust: the Codex home is the one of the child environment (HOME supplied, no CODEX_HOME), ${verifyProvider ? 'verify-provider' : 'plain'} path`, async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { trust: 'none' });
  const childHome = join(f.home, 'child-home');
  await mkdir(join(childHome, '.codex'), { recursive: true });
  const key = await realpath(f.home);
  await writeFile(join(childHome, '.codex', 'config.toml'), `[projects."${key}"]\ntrust_level = "trusted"\n`);
  const env = { ...f.env, HOME: childHome }; delete env.CODEX_HOME;
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', noRecord: !verifyProvider, verifyProvider }, { ...f.deps, env }), 0);
  const call = f.calls[0];
  const override = ['-c', `projects={"${key}"={trust_level="untrusted"}}`];
  assert.deepEqual(call.args, verifyProvider
    ? ['exec', ...override, '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--json', '--approve-for-me', '--ignore-user-config', '--model', 'gpt-test', '--', prompt] // L2 S14: governed Codex argv disables multi-agent
    : [...override, '--model', 'gpt-test', '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', 'exec', '--json', '--approve-for-me', '--ignore-user-config', prompt]); // L2 S14: governed Codex argv disables multi-agent
  assert.equal(call.args.some(arg => arg.startsWith('projects=')), true, 'the decision under the child HOME was ignored');
  assert.equal(call.options.env.HOME, childHome);
  const read = join(childHome, '.codex');
  if (verifyProvider) assert.equal(call.options.env.CODEX_HOME, read, 'the verified environment pins the home derived from child HOME');
  else assert.equal('CODEX_HOME' in call.options.env, false, 'a plain child without CODEX_HOME keeps none; it derives the same home from its HOME');
});

// ---- third correction batch, point 2: one environment resolution per launch, reused by the verification and the execution

for (const verifyProvider of [false, true]) test(`trust: a HOME with a link and a dot-dot selects the Codex home a chdir reaches, ${verifyProvider ? 'verify-provider' : 'plain'} path`, async t => {
  const runTeamExecCli = seatedExec;
  const { symlink } = await import('node:fs/promises');
  const f = await evidenceWorld(t, { trust: 'none' });
  const base = join(f.home, 'home-world');
  await mkdir(join(base, 'B', 'sub'), { recursive: true }); await mkdir(join(base, 'B', '.codex')); await mkdir(join(base, 'A', '.codex'), { recursive: true });
  await symlink(join(base, 'B', 'sub'), join(base, 'A', 'link'));
  // lexically (A) the project is trusted; for the kernel (B) it has no decision, so the override must be applied
  await writeFile(join(base, 'A', '.codex', 'config.toml'), `[projects."${await realpath(f.home)}"]\ntrust_level = "trusted"\n`);
  const supplied = `${join(base, 'A', 'link')}/..`;
  const env = { ...f.env, HOME: supplied }; delete env.CODEX_HOME;
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', noRecord: !verifyProvider, verifyProvider }, { ...f.deps, env }), 0);
  const call = f.calls[0];
  assert.equal(call.args.some(arg => arg.startsWith('projects=')), true, 'the decision of the real home (none) was used');
  if (verifyProvider) assert.equal(call.options.env.CODEX_HOME, `${supplied}/.codex`, 'the verified environment carries the home string that was read, unnormalized');
  else assert.equal('CODEX_HOME' in call.options.env, false);
});

test('trust: under --verify-provider no second environment construction can change the home that was read', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { trust: 'none' });
  const deps = { ...f.deps, codexEvidenceDeps: { ...f.deps.codexEvidenceDeps, resolveCodexHome: () => join(f.home, 'another-home') } };
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', verifyProvider: true }, deps), 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /^Verified Codex launch refused: .*Codex home.*nothing was launched\.\n$/);
  await assert.rejects(readFile(launchLedgerPath(f.home, f.home)), { code: 'ENOENT' });
});

test('trust: the verified environment pins exactly the Codex home that the trust lookup read', async t => {
  const runTeamExecCli = seatedExec;
  const f = await evidenceWorld(t, { trust: 'none' });
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'odd-worker', verifyProvider: true }, f.deps), 0);
  assert.equal(f.calls[0].options.env.CODEX_HOME, f.codexHome);
});

// G5: a launch that would put a third role of one task on one model is refused at the launch record. It is a refused launch with the
// remedy, never a persistence failure, and the provider command never runs.
async function capWorld(t) {
  const { appendLaunchRecord } = await import('../src/global/team/launch-ledger.js');
  const { execFileSync } = await import('node:child_process');
  const f = await setup(t);
  await mkdir(join(f.home, 'project'));
  const project = await realpath(join(f.home, 'project'));
  execFileSync('git', ['init', '-q', project]);
  const dir = join(project, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: project, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const hold = (role, n) => appendLaunchRecord(f.home, project, { role, agent: `team-${role.toLowerCase().replace(/\W+/g, '-')}`, adapterId: 'codex', modelId: 'gpt-test', taskId: 'task-1', executionId: `00000000-0000-4000-8000-00000000000${n}` });
  await hold('Builder', 1);
  await hold('Test Repro Runner', 2);
  return { f, project, deps: { ...f.deps, resolveRoot: async () => project } };
}

test('exec refuses a third role of the task on one model: remedy shown, nothing spawned, not reported as a persistence failure', async t => {
  const runTeamExecCli = seatedExec;
  const { f, project, deps } = await capWorld(t);
  const refused = await runTeamExecCli({ provider: 'codex', model: 'gpt-test', cwd: project, role: 'Documenter', taskId: 'task-1' }, deps);
  const stderr = f.errors.join('');
  assert.notEqual(refused, 0);
  assert.notEqual(refused, 74, 'a cap refusal is not a persistence failure');
  assert.equal(f.calls.length, 0, 'the provider command never ran');
  assert.match(stderr, /Launch refused: gpt-test already holds 2 roles \(Builder, Test Repro Runner\) in this task/);
  assert.match(stderr, /finish or release a role/);
  assert.doesNotMatch(stderr, /kairo\.persistence-failure/);
  const rows = (await readFile(launchLedgerPath(f.home, project), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 2, 'the refused launch wrote no row');
  // The same launch without a task is not refused.
  const f2 = await setup(t);
  assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', cwd: f2.home, role: 'Documenter' }, f2.deps), 0);
});

test('exec --no-record (a launch whose row the router owns) is refused on a full model too, without writing anything', async t => {
  const runTeamExecCli = seatedExec;
  const { f, project, deps } = await capWorld(t);
  const refused = await runTeamExecCli({ provider: 'codex', model: 'gpt-test', cwd: project, role: 'Documenter', taskId: 'task-1', noRecord: true }, deps);
  assert.notEqual(refused, 0);
  assert.equal(f.calls.length, 0, 'the provider command never ran');
  assert.match(f.errors.join(''), /Launch refused: gpt-test already holds 2 roles \(Builder, Test Repro Runner\) in this task/);
  assert.equal((await readFile(launchLedgerPath(f.home, project), 'utf8')).trim().split('\n').length, 2);
  // A role that already holds one of the slots (the router recorded this very launch) is not counted against itself.
  const own = await runTeamExecCli({ provider: 'codex', model: 'gpt-test', cwd: project, role: 'Builder', taskId: 'task-1', noRecord: true }, { ...deps, stdin: Readable.from([prompt]) });
  assert.equal(own, 0);
});

// G5: the launch row records the exec timeout in force, so the per-task model cap holds the slot exactly as long as the run may live.
test('exec records the timeout in force on its launch row (flag, environment, default, and 0 for none)', async t => {
  const runTeamExecCli = seatedExec;
  const timeoutOf = async (options, env = {}) => {
    const f = await setup(t);
    assert.equal(await runTeamExecCli({ provider: 'codex', model: 'gpt-test', cwd: f.home, role: 'odd-worker', ...options }, { ...f.deps, env: { ...f.deps.env, ...env } }), 0);
    const [launch] = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(JSON.parse);
    return launch.timeoutMs;
  };
  assert.equal(await timeoutOf({}), 3600000);
  assert.equal(await timeoutOf({ timeoutMs: 7200000 }), 7200000);
  assert.equal(await timeoutOf({ timeoutMs: 0 }), 0);
  assert.equal(await timeoutOf({}, { KAIRO_EXEC_TIMEOUT_MS: '5400000' }), 5400000);
});

// ---- C7r (03B): a Reviewer's automatic capacity switch -----------------------------------------------------------------------------------------
// SIMULATED providers only: every provider process is an injected fake spawn that records its effective argv (no real codex or claude binary runs,
// so the OS-enforced read-only sandbox itself is NOT exercised here, only the argv Kairo hands to the provider). The project strategy, routing
// cache, task, ledger and trace are REAL files in a scratch directory and the routes (first attempt and switch) are the REAL readTeamRoute.
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { routingTracePath } from '../src/global/team/routing-trace.js';
import { runTeamExecCli as runExec } from '../src/global/team/team-exec.js';
const CAPACITY = 'ERROR: Selected model is at capacity. Please try a different model.';
const jsonRows = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));

/** A project whose Reviewer seat was approved on codex/gpt-a; `alternatives` are qualified cache rows; `writer` ([provider, model]) wrote for the linked task-1. */
async function reviewerWorld(t, { alternatives, writer = null } = {}) {
  const f = await fixture(t);
  const seat = withEvidence({ ...f.model, adapterId: 'codex', modelId: 'gpt-a' });
  const models = [seat, ...alternatives.map(([adapterId, modelId]) => withEvidence({ ...f.model, adapterId, modelId }))];
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Reviewer', model: seat }] });
  await f.cache({ models, roles: { Reviewer: { pool: models } } });
  if (writer) {
    const dir = join(f.cwd, '.ai', 'tasks', 'task-1');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
    await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: f.cwd, baseHead: 'a'.repeat(40), state: 'draft',
      createdAt: new Date(Date.now() - 7200000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
    const contract = admissionContractPath(f.home, f.cwd);
    await mkdir(join(contract, '..'), { recursive: true });
    await writeFile(contract, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true }));
    await appendLaunchRecord(f.home, f.cwd, { role: 'Builder', agent: 'Builder', adapterId: writer[0], modelId: writer[1], taskId: 'task-1', executionId: 'exec-0000-000001' });
  }
  return { ...f, writer, run: async () => {
    const calls = [], errors = [], saved = process.exitCode;
    const code = await runExec({ provider: 'codex', model: 'gpt-a', cwd: f.cwd, role: 'Reviewer', ...(writer ? { taskId: 'task-1' } : {}) }, {
      homeDir: f.home, env: { PATH: process.env.PATH, CODEX_HOME: join(f.home, 'codex-home-trust') }, stdin: Readable.from([prompt]), stdout: { write() {} },
      stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
     containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }), // B2 test seam: a Reviewer launch never runs a real sandbox canary here (the canary has its own tests)
      spawn: (command, args) => {
        calls.push({ command, args, model: args[args.indexOf('--model') + 1] });
        const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
        const failing = calls.length === 1;
        queueMicrotask(() => { child.stdout.end(failing ? '' : 'answer\n'); child.stderr.end(failing ? CAPACITY + '\n' : ''); child.emit('close', failing ? 17 : 0, null); });
        return child;
      } });
    process.exitCode = saved;
    return { code, calls, errors: errors.join(''), ledger: await jsonRows(launchLedgerPath(f.home, f.cwd)), trace: await jsonRows(routingTracePath(f.home, f.cwd)) };
  } };
}

/** The argv of one attempt without the model and the effort the route chose for it (what must be identical between two attempts of one role). */
const withoutModelAndEffort = args => args.filter((arg, i) => !(arg === '--model' || args[i - 1] === '--model' || (arg === '-c' && /^model_reasoning_effort=/.test(args[i + 1] ?? '')) || /^model_reasoning_effort=/.test(arg)));
const readOnlyPair = args => args.some((arg, i) => arg === '--sandbox' && args[i + 1] === 'read-only');

test('C7r (SIMULATED providers): a Reviewer capacity switch to another Codex model keeps the role, the read-only sandbox argv, the authorization and the attempt record', async t => {
  const w = await reviewerWorld(t, { alternatives: [['codex', 'gpt-b']] });
  const ran = await w.run();
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => [call.command, call.model]), [['codex', 'gpt-a'], ['codex', 'gpt-b']]);
  // Effective argv of both attempts: the same read-only sandbox (and never the writable --approve-for-me), the same task bytes, only model and routed effort differ.
  for (const call of ran.calls) { assert.ok(readOnlyPair(call.args), JSON.stringify(call.args)); assert.ok(!call.args.includes('--approve-for-me'), JSON.stringify(call.args)); assert.ok(call.args.includes(prompt)); }
  assert.deepEqual(withoutModelAndEffort(ran.calls[0].args), withoutModelAndEffort(ran.calls[1].args));
  // G1: each attempt carries the effort of its own routing decision (the seat's route for the first, the new model's route for the replacement).
  assert.match(ran.calls[0].args[1], /^model_reasoning_effort=/, 'the first attempt runs at the effort its route names');
  assert.match(ran.calls[1].args[1], /^model_reasoning_effort=/, 'the replacement effort comes from the routing of the new model');
  assert.match(ran.errors, /Switched codex\/gpt-a -> codex\/gpt-b: ERROR: Selected model is at capacity/);
  // Ledger: both attempts are Reviewer rows; the earlier attempt is a failed outcome with the cause; the switch names where it came from and why.
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.modelId, row.status ?? null]),
    [['launch', 'Reviewer', 'codex', 'gpt-a', null], ['outcome', 'Reviewer', 'codex', 'gpt-a', 'failed'], ['launch', 'Reviewer', 'codex', 'gpt-b', null], ['outcome', 'Reviewer', 'codex', 'gpt-b', 'completed']]);
  assert.ok(ran.ledger[1].reason.includes(CAPACITY));
  assert.deepEqual(ran.ledger[2].switchedFrom, { adapterId: 'codex', modelId: 'gpt-a' });
  assert.ok(ran.ledger[2].reason.includes(CAPACITY));
  assert.equal(ran.ledger[0].executionId, ran.ledger[1].executionId);
  assert.equal(ran.ledger[2].executionId, ran.ledger[3].executionId);
  assert.notEqual(ran.ledger[0].executionId, ran.ledger[2].executionId);
  // Trace: the attempts correlate by execution id and parent; the second keeps the requested selection, the cause, and its own authorized and dispatched model.
  assert.deepEqual(ran.trace.map(row => [row.executionId, row.parentExecutionId, row.role, row.attempts]), [[ran.ledger[0].executionId, null, 'Reviewer', 1], [ran.ledger[2].executionId, ran.ledger[0].executionId, 'Reviewer', 2]]);
  assert.deepEqual(ran.trace.map(row => [row.selectedProvider, row.selectedModel]), [['codex', 'gpt-a'], ['codex', 'gpt-a']]);
  assert.equal(ran.trace[0].selectionReason, null);
  assert.ok(ran.trace[1].selectionReason.includes(CAPACITY));
  assert.deepEqual(ran.trace.map(row => [row.effectiveLaunch.model, row.effectiveLaunch.authorizedModel, row.effectiveLaunch.dispatchedModel]), [['gpt-a', 'gpt-a', 'gpt-a'], ['gpt-b', 'gpt-b', 'gpt-b']]);
});

test('C7r (SIMULATED providers): the switch of a linked Reviewer is a new admission, never onto the provider that wrote for the task; with no other provider it fails with the original error', async t => {
  const refused = await reviewerWorld(t, { alternatives: [['claude', 'claude-sonnet-5-5']], writer: ['claude', 'claude-sonnet-5-5'] });
  const ranRefused = await refused.run();
  assert.equal(ranRefused.code, 17, ranRefused.errors);
  assert.equal(ranRefused.calls.length, 1, 'the only alternative is the excluded provider: no second spawn');
  assert.match(ranRefused.errors, /No in-band alternative is available; failing with the original provider error\./);
  assert.deepEqual(ranRefused.ledger.map(row => [row.source, row.role, row.adapterId, row.status ?? null]), [['launch', 'Builder', 'claude', null], ['launch', 'Reviewer', 'codex', null], ['outcome', 'Reviewer', 'codex', 'failed']]);
  assert.equal(ranRefused.trace.length, 1);
  assert.equal(ranRefused.trace[0].admissionContract, 'active');
  const switched = await reviewerWorld(t, { alternatives: [['codex', 'gpt-b']], writer: ['claude', 'claude-sonnet-5-5'] });
  const ran = await switched.run();
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => [call.command, call.model, readOnlyPair(call.args)]), [['codex', 'gpt-a', true], ['codex', 'gpt-b', true]]);
  const reviewer = ran.ledger.filter(row => row.role === 'Reviewer');
  assert.deepEqual(reviewer.map(row => [row.source, row.modelId, row.taskId, row.taskIdStatus]), [['launch', 'gpt-a', 'task-1', 'linked'], ['outcome', 'gpt-a', 'task-1', 'linked'], ['launch', 'gpt-b', 'task-1', 'linked'], ['outcome', 'gpt-b', 'task-1', 'linked']]);
  assert.deepEqual(ran.trace.map(row => [row.taskId, row.taskIdStatus, row.admissionContract, row.attempts]), [['task-1', 'linked', 'active', 1], ['task-1', 'linked', 'active', 2]]);
});

// CHARACTERIZATION C7r, SUPERSEDED by 03B unit B2-corrective (test/stage03b-b2-seat-reviewer.test.js, "B3 replacement: a valid Reviewer capacity switch from
// Codex to Claude ..."). It used to pin a defect: a Reviewer routed to Codex runs with Codex's read-only sandbox (the codex adapter derives it from the review role),
// but a capacity switch to a Claude model kept role Reviewer with no tool restriction at all. Now the role's read-only restriction travels with the replacement: the
// Claude launch carries the read-only tool set and runs under the write-denying sandbox wrapper (sandbox-exec). The OS-enforced behavior of neither provider is
// exercised: only the argv of the simulated binaries.
test('CHARACTERIZATION C7r, superseded by B2 (SIMULATED providers): a Reviewer capacity switch across providers keeps the role and the Claude argv carries the read-only restriction', async t => {
  const w = await reviewerWorld(t, { alternatives: [['claude', 'claude-sonnet-5-5']] });
  const ran = await w.run();
  assert.equal(ran.code, 0, ran.errors);
  // The replacement runs CONTAINED (L1): the spawned command is node running the pinned srt, which runs the pinned claude with the read-only argv; never sandbox-exec.
  const claudeArgs = containedClaudeArgv(ran.calls[1]);
  assert.ok(claudeArgs, 'the replacement is a contained Claude launch');
  assert.deepEqual(ran.calls.map(call => [containedClaudeArgv(call) ? 'claude (contained)' : call.command, (containedClaudeArgv(call) ?? call.args)[(containedClaudeArgv(call) ?? call.args).indexOf('--model') + 1]]), [['codex', 'gpt-a'], ['claude (contained)', 'claude-sonnet-5-5']]);
  assert.notEqual(ran.calls[1].command, '/usr/bin/sandbox-exec');
  assert.ok(readOnlyPair(ran.calls[0].args), 'the first attempt (Codex) runs read-only');
  assert.ok(!claudeArgs.includes('--safe-mode'), 'the read-only launch replaces the governed safe-mode launch');
  assert.deepEqual(claudeArgs.slice(claudeArgs.indexOf('--restricted')), ['--restricted', '--strict-mcp-config', '--tools', 'Read,Grep,Glob', '--disallowedTools', 'Edit,Write,NotebookEdit,Bash', '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--', prompt]);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.status ?? null]), [['launch', 'Reviewer', 'codex', null], ['outcome', 'Reviewer', 'codex', 'failed'], ['launch', 'Reviewer', 'claude', null], ['outcome', 'Reviewer', 'claude', 'completed']]);
  assert.deepEqual(ran.ledger[2].switchedFrom, { adapterId: 'codex', modelId: 'gpt-a' });
  assert.deepEqual(ran.trace.map(row => [row.role, row.parentExecutionId === null, row.effectiveLaunch.provider]), [['Reviewer', true, 'codex'], ['Reviewer', false, 'claude']]);
});
