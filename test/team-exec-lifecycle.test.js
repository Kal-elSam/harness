// T39 P1-B: timeout, cancellation, process-tree cleanup and durable outcome persistence of `kairo team exec`.
// Real child processes (fake provider binaries, shell scripts) in a mktemp -d HOME; no real provider is ever launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdtemp, readFile, rm, mkdir, writeFile, chmod, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { launchLedgerPath, readRunningLaunches } from '../src/global/team/launch-ledger.js';
import { readRecoveryEvidence, resolveExecTimeoutMs, resolveKillGraceMs, DEFAULT_EXEC_TIMEOUT_MS, EXEC_EXIT } from '../src/global/team/exec-lifecycle.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(25); }
  throw new Error('waitFor timed out');
}
async function waitGone(pid, ms = 5000) { await waitFor(() => !alive(pid), ms); }
const pidOf = async path => waitFor(async () => { try { const n = Number((await readFile(path, 'utf8')).trim()); return n > 1 ? n : 0; } catch { return 0; } });

async function setup(t, script) {
  const home = await mkdtemp(join(tmpdir(), 'exec-life-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'bin'), leader = join(home, 'leader.pid'), grand = join(home, 'grand.pid');
  await mkdir(bin, { recursive: true });
  const body = script?.({ leader, grand, home }) ?? 'exit 0';
  await writeFile(join(bin, 'pi'), `#!/bin/sh\n${body}\n`);
  await chmod(join(bin, 'pi'), 0o755);
  const output = [], errors = [];
  const deps = { homeDir: home, resolveRoot: async () => home,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: join(home, 'codex-home-trust'), KAIRO_EXEC_KILL_GRACE_MS: '1000' },
    stdin: Readable.from(['task\n']), stdout: { write: x => output.push(String(x)) }, stderr: { write: x => errors.push(String(x)) },
    isModelExecutable: async () => true, readCatalogs: async () => [] };
  const ledger = async () => (await readFile(launchLedgerPath(home, home), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { home, deps, output, errors, leader, grand, ledger };
}
const run = (f, options = {}) => import('../src/global/team/team-exec.js').then(m => m.runTeamExecCli({ provider: 'pi', model: 'gpt-test', cwd: f.home, role: 'odd-worker', ...options }, f.deps));
const hang = ({ leader, grand }) => `echo $$ > "${leader}"\nsleep 300 &\necho $! > "${grand}"\nwait`;
const stubborn = ({ leader, grand }) => `trap '' TERM\necho $$ > "${leader}"\n(trap '' TERM; exec sleep 300) &\necho $! > "${grand}"\nwhile :; do sleep 1; done`;

test('defaults, flag and env resolution are documented and validated', () => {
  assert.equal(DEFAULT_EXEC_TIMEOUT_MS, 3600000);
  assert.equal(resolveExecTimeoutMs(undefined, {}), 3600000);
  assert.equal(resolveExecTimeoutMs(null, { KAIRO_EXEC_TIMEOUT_MS: '250' }), 250);
  assert.equal(resolveExecTimeoutMs(900, { KAIRO_EXEC_TIMEOUT_MS: '250' }), 900, 'the flag wins over the environment');
  assert.equal(resolveExecTimeoutMs(undefined, { KAIRO_EXEC_TIMEOUT_MS: '0' }), 0, '0 disables');
  assert.throws(() => resolveExecTimeoutMs(undefined, { KAIRO_EXEC_TIMEOUT_MS: 'soon' }), /KAIRO_EXEC_TIMEOUT_MS/);
  assert.equal(resolveKillGraceMs({}), 5000);
  assert.equal(resolveKillGraceMs({ KAIRO_EXEC_KILL_GRACE_MS: '40' }), 40);
});

test('a timeout terminates the whole process tree, records timed_out and exits 124', async t => {
  const f = await setup(t, hang);
  const started = Date.now();
  const code = await run(f, { timeoutMs: 300 });
  assert.equal(code, EXEC_EXIT.timeout);
  assert.ok(Date.now() - started < 4000);
  await waitGone(await pidOf(f.leader)); await waitGone(await pidOf(f.grand));
  const [launch, outcome] = await f.ledger();
  assert.deepEqual([launch.source, outcome.source], ['launch', 'outcome']);
  assert.equal(outcome.status, 'failed');
  assert.deepEqual([outcome.exec.state, outcome.exec.reasonCode, outcome.exec.provider, outcome.exec.requestedModel, outcome.exec.confirmedModel],
    ['timed_out', 'timeout', 'pi', 'gpt-test', null]);
  assert.match(outcome.reason, /timed out after 300 ms/i);
  assert.match(f.errors.join(''), /timed out/i);
  const { running, abandoned } = await readRunningLaunches(f.home, f.home);
  assert.deepEqual([running.length, abandoned.length], [0, 0], 'no permanently pending launch after a known termination');
});

test('a child that ignores SIGTERM is killed after the grace period and leaves no orphan', async t => {
  const f = await setup(t, stubborn);
  f.deps.env.KAIRO_EXEC_KILL_GRACE_MS = '250';
  const code = await run(f, { timeoutMs: 300 });
  assert.equal(code, EXEC_EXIT.timeout);
  const leader = await pidOf(f.leader), grand = await pidOf(f.grand);
  await waitGone(leader); await waitGone(grand);
  const outcome = (await f.ledger()).at(-1);
  assert.equal(outcome.exec.state, 'timed_out');
  assert.equal(outcome.exec.forced, true, 'escalation to SIGKILL is recorded');
});

test('a graceful child is not force killed', async t => {
  const f = await setup(t, hang);
  await run(f, { timeoutMs: 300 });
  assert.equal((await f.ledger()).at(-1).exec.forced, false);
});

test('KAIRO_EXEC_TIMEOUT_MS applies when no flag is given', async t => {
  const f = await setup(t, hang);
  f.deps.env.KAIRO_EXEC_TIMEOUT_MS = '300';
  assert.equal(await run(f), EXEC_EXIT.timeout);
  await waitGone(await pidOf(f.grand));
});

test('cancellation by signal terminates the tree, records cancelled and exits 128 plus the signal', async t => {
  const f = await setup(t, hang);
  f.deps.signals = new EventEmitter();
  const pending = run(f, { timeoutMs: 0 });
  const grand = await pidOf(f.grand);
  f.deps.signals.emit('SIGTERM');
  assert.equal(await pending, EXEC_EXIT.cancelledSigterm);
  await waitGone(grand); await waitGone(await pidOf(f.leader));
  const outcome = (await f.ledger()).at(-1);
  assert.deepEqual([outcome.status, outcome.exec.state, outcome.exec.reasonCode, outcome.exec.signal], ['failed', 'cancelled', 'cancelled', 'SIGTERM']);
  assert.equal(f.deps.signals.listenerCount('SIGTERM'), 0, 'handlers are removed afterwards');
});

test('SIGINT cancellation exits 130', async t => {
  const f = await setup(t, hang);
  f.deps.signals = new EventEmitter();
  const pending = run(f, { timeoutMs: 0 });
  await pidOf(f.grand);
  f.deps.signals.emit('SIGINT');
  assert.equal(await pending, EXEC_EXIT.cancelledSigint);
});

test('a real SIGTERM to the exec process kills its provider tree and closes the record', async t => {
  const f = await setup(t, hang);
  const script = join(f.home, 'driver.mjs');
  await writeFile(script, `import { Readable } from 'node:stream';
import { runTeamExecCli } from ${JSON.stringify(new URL('../src/global/team/team-exec.js', import.meta.url).href)};
process.exitCode = await runTeamExecCli({ provider: 'pi', model: 'gpt-test', cwd: ${JSON.stringify(f.home)}, role: 'odd-worker', timeoutMs: 0 },
  { homeDir: ${JSON.stringify(f.home)}, resolveRoot: async () => ${JSON.stringify(f.home)}, stdin: Readable.from(['task\\n']), isModelExecutable: async () => true,
    readCatalogs: async () => [], env: ${JSON.stringify({ ...f.deps.env })} });
`);
  const driver = spawn(process.execPath, [script], { stdio: 'ignore' });
  const exited = new Promise(r => driver.once('exit', (code, signal) => r({ code, signal })));
  const grand = await pidOf(f.grand), leader = await pidOf(f.leader);
  driver.kill('SIGTERM');
  const result = await exited;
  assert.deepEqual(result, { code: 143, signal: null });
  await waitGone(grand); await waitGone(leader);
  assert.equal((await f.ledger()).at(-1).exec.state, 'cancelled');
});

test('a provider failure keeps the child exit code and is a provider_error, distinct from timeout', async t => {
  const f = await setup(t, () => 'echo boom >&2\nexit 3');
  assert.equal(await run(f), 3);
  const outcome = (await f.ledger()).at(-1);
  assert.deepEqual([outcome.status, outcome.exec.state, outcome.exec.reasonCode, outcome.exec.exitCode], ['failed', 'failed', 'provider_error', 3]);
});

test('a spawn failure records a provider_error and closes the launch', async t => {
  const f = await setup(t);
  f.deps.spawn = () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); queueMicrotask(() => c.emit('error', new Error('not installed'))); return c; };
  assert.equal(await run(f), 1);
  const outcome = (await f.ledger()).at(-1);
  assert.deepEqual([outcome.status, outcome.exec.state, outcome.exec.reasonCode], ['failed', 'failed', 'provider_error']);
  assert.match(outcome.reason, /not installed/);
});

test('success records provider, requested model, an explicit null confirmed model and completed', async t => {
  const f = await setup(t, () => 'echo done');
  assert.equal(await run(f), 0);
  const outcome = (await f.ledger()).at(-1);
  assert.deepEqual([outcome.status, outcome.exec.state, outcome.exec.provider, outcome.exec.requestedModel, outcome.exec.confirmedModel, outcome.exec.exitCode],
    ['completed', 'completed', 'pi', 'gpt-test', null, 0]);
  assert.equal(JSON.stringify(outcome).includes('PATH'), false, 'no environment in the record');
});

test('exit 0 with an unwritable ledger is persistence_failed: nonzero exit, stderr, evidence, never completed', async t => {
  const f = await setup(t);
  const ledger = launchLedgerPath(f.home, f.home);
  // The provider replaces the ledger file with a directory after the launch row was written, so the outcome append cannot succeed.
  await writeFile(join(f.home, 'bin', 'pi'), `#!/bin/sh\nrm -f "${ledger}"\nmkdir "${ledger}"\nexit 0\n`);
  assert.equal(await run(f), EXEC_EXIT.persistenceFailure);
  assert.match(f.errors.join(''), /kairo\.persistence-failure\/v1/);
  const evidence = await readRecoveryEvidence(ledger);
  assert.equal(evidence.length, 1);
  assert.deepEqual([evidence[0].state, evidence[0].intended.status, evidence[0].intended.exec.state], ['persistence_failed', 'completed', 'completed']);
  assert.equal((await stat(ledger)).isDirectory(), true);
});

test('an injected write failure after a zero exit reports persistence_failed with evidence and no secrets', async t => {
  const f = await setup(t, () => 'echo ok');
  f.deps.env.OPENAI_API_KEY = 'sk-secret-value';
  f.deps.appendOutcomeRecord = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  assert.equal(await run(f), EXEC_EXIT.persistenceFailure);
  const ledger = launchLedgerPath(f.home, f.home);
  const evidence = await readRecoveryEvidence(ledger);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].persistenceError.code, 'ENOSPC');
  assert.equal(JSON.stringify(evidence).includes('sk-secret-value'), false);
  assert.equal((await f.ledger()).filter(r => r.source === 'outcome').length, 0, 'no outcome row reads as a success');
});

test('a failed provider run with a persistence failure keeps the provider exit code and still reports the failure', async t => {
  const f = await setup(t, () => 'exit 5');
  f.deps.appendOutcomeRecord = async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  assert.equal(await run(f), 5);
  assert.match(f.errors.join(''), /persistence-failure/);
});

test('a transient write failure is retried once without duplicating the outcome', async t => {
  const f = await setup(t, () => 'echo ok');
  const { appendOutcomeRecord } = await import('../src/global/team/launch-ledger.js');
  let calls = 0;
  f.deps.appendOutcomeRecord = async (...args) => { if (calls++ === 0) throw new Error('Launch ledger is busy; recording skipped.'); return appendOutcomeRecord(...args); };
  assert.equal(await run(f), 0);
  assert.equal(calls, 2);
  assert.equal((await f.ledger()).filter(r => r.source === 'outcome').length, 1);
});

test('a timeout with noRecord still terminates the tree and exits 124 without ledger rows', async t => {
  const f = await setup(t, hang);
  assert.equal(await run(f, { timeoutMs: 300, noRecord: true }), EXEC_EXIT.timeout);
  await waitGone(await pidOf(f.grand));
  await assert.rejects(readFile(launchLedgerPath(f.home, f.home), 'utf8'), /ENOENT/);
});

test('--timeout SECONDS reaches the exec options as milliseconds and defaults to null (env or documented default)', async () => {
  const { parseArgs } = await import('../src/cli.js');
  assert.equal(parseArgs(['team', 'exec', '--provider', 'pi', '--model', 'm', '--timeout', '7']).options.timeoutMs, 7000);
  assert.equal(parseArgs(['team', 'exec', '--provider', 'pi', '--model', 'm']).options.timeoutMs, null);
});
