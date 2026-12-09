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
// Governed first run, step 1: a legacy (non-negotiated) role launch needs a ROUTED route on its own provider and model
// (test/exec-route-gate-repro.test.js pins that gate). These tests are about the process lifecycle, not routing, so the route read
// answers that the launched provider and model are the role's routed seat.
const seatedAs = options => async args => ({ decision: 'ROUTED', role: args.role, provider: options.provider, model: { modelId: options.model } });
const run = (f, options = {}) => import('../src/global/team/team-exec.js').then(m => {
  const launch = { provider: 'pi', model: 'gpt-test', cwd: f.home, role: 'odd-worker', ...options };
  return m.runTeamExecCli(launch, { readTeamRoute: seatedAs(launch), ...f.deps });
});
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
    readCatalogs: async () => [], env: ${JSON.stringify({ ...f.deps.env })},
    readTeamRoute: async () => ({ decision: 'ROUTED', role: 'odd-worker', provider: 'pi', model: { modelId: 'gpt-test' } }) });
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

// ---- provider session link (private traceability of a codex execution; never served-model evidence) ----
const THREAD = '0196a4c2-7b1e-7c3a-9d2f-4e5a6b7c8d9e';
const jsonl = (...events) => events.map(event => JSON.stringify(event) + '\n').join('');
const started = id => ({ type: 'thread.started', thread_id: id });
/** A fake codex child (no process, no provider): writes stdout, then exits with `code`, or stays alive until it is killed. */
function codexSpawn({ stdout = '', stderr = '', code = 0, hang = false } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
    queueMicrotask(() => { for (const chunk of [].concat(stderr)) if (chunk) child.stderr.write(chunk); child.stdout.write(stdout); if (!hang) { child.stdout.end(); child.emit('close', code, null); } });
    return child;
  };
}
const versionDep = value => () => ({ value, source: value ? 'probe' : null });
async function runCodex(f, { spawnOptions, options = {}, deps = {} } = {}) {
  const { runTeamExecCli } = await import('../src/global/team/team-exec.js');
  f.deps.requireSubscriptionSession = false;
  f.deps.resolveCliVersion = versionDep('0.170.0');
  f.deps.spawn = codexSpawn(spawnOptions);
  const launch = { provider: 'codex', model: 'gpt-test', cwd: f.home, role: 'odd-worker', ...options };
  return runTeamExecCli(launch, { readTeamRoute: seatedAs(launch), ...f.deps, ...deps });
}
const sessionOf = async f => (await f.ledger()).filter(row => row.source === 'outcome').at(-1);

test('a codex execution records its thread id and the CLI version on the outcome exec column', async t => {
  const f = await setup(t);
  assert.equal(await runCodex(f, { spawnOptions: { stdout: jsonl(started(THREAD), { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }, { type: 'turn.completed' }) } }), 0);
  const outcome = await sessionOf(f);
  assert.equal(outcome.exec.state, 'completed');
  assert.deepEqual(outcome.exec.sessionRef, { threadId: THREAD, threadIdState: 'captured', providerCliVersion: '0.170.0', providerCliVersionSource: 'probe' });
  assert.equal(outcome.exec.confirmedModel, null, 'a thread id never confirms the model');
  assert.equal(f.output.join(''), 'done\n');
  assert.equal([...f.output, ...f.errors].join('').includes(THREAD), false, 'the exec summary does not print the thread id');
});

test('the link is persisted even when the execution ends in a timeout, a signal or a nonzero exit', async t => {
  const timeout = await setup(t);
  assert.equal(await runCodex(timeout, { spawnOptions: { stdout: jsonl(started(THREAD)), hang: true }, options: { timeoutMs: 50 } }), EXEC_EXIT.timeout);
  const timedOut = await sessionOf(timeout);
  assert.equal(timedOut.exec.state, 'timed_out');
  assert.equal(timedOut.exec.sessionRef.threadId, THREAD);

  const cancel = await setup(t);
  const signals = new EventEmitter();
  const pending = runCodex(cancel, { spawnOptions: { stdout: jsonl(started(THREAD)), hang: true }, options: { timeoutMs: 0 }, deps: { signals } });
  await waitFor(() => signals.listenerCount('SIGTERM') > 0);
  await sleep(30);
  signals.emit('SIGTERM');
  assert.equal(await pending, EXEC_EXIT.cancelledSigterm);
  const cancelled = await sessionOf(cancel);
  assert.equal(cancelled.exec.state, 'cancelled');
  assert.equal(cancelled.exec.sessionRef.threadId, THREAD);

  const failed = await setup(t);
  assert.equal(await runCodex(failed, { spawnOptions: { stdout: jsonl(started(THREAD)), code: 17 } }), 17);
  const outcome = await sessionOf(failed);
  assert.equal(outcome.exec.state, 'failed');
  assert.equal(outcome.exec.sessionRef.threadId, THREAD);
});

test('no thread.started adds no sessionRef and no version probe; an invalid id keeps no raw value; two ids conflict', async t => {
  const none = await setup(t);
  assert.equal(await runCodex(none, { spawnOptions: { stdout: 'answer\n' }, deps: { resolveCliVersion: () => assert.fail('no probe without a capture') } }), 0);
  assert.equal(Object.hasOwn((await sessionOf(none)).exec, 'sessionRef'), false);

  const raw = 'raw-id-that-must-never-be-stored-0123456789';
  const invalid = await setup(t);
  assert.equal(await runCodex(invalid, { spawnOptions: { stdout: jsonl(started(raw)) } }), 0);
  const row = await sessionOf(invalid);
  assert.deepEqual([row.exec.sessionRef.threadId, row.exec.sessionRef.threadIdState], [null, 'invalid']);
  assert.equal(JSON.stringify(await invalid.ledger()).includes(raw), false);

  const conflict = await setup(t);
  assert.equal(await runCodex(conflict, { spawnOptions: { stdout: jsonl(started(THREAD), started('0196a4c2-7b1e-7c3a-9d2f-4e5a6b7c8d9f')) } }), 0);
  assert.deepEqual([(await sessionOf(conflict)).exec.sessionRef.threadId, (await sessionOf(conflict)).exec.sessionRef.threadIdState], [null, 'conflict']);
});

test('a failed version probe leaves providerCliVersion null and never fails the execution; other providers carry no link', async t => {
  const f = await setup(t);
  assert.equal(await runCodex(f, { spawnOptions: { stdout: jsonl(started(THREAD)) }, deps: { resolveCliVersion: () => { throw new Error('probe exploded'); } } }), 0);
  assert.deepEqual((await sessionOf(f)).exec.sessionRef, { threadId: THREAD, threadIdState: 'captured', providerCliVersion: null, providerCliVersionSource: null });
  const pi = await setup(t);
  assert.equal(await run(pi), 0);
  assert.equal(Object.hasOwn((await sessionOf(pi)).exec, 'sessionRef'), false);
});

test('the ledger drops a malformed sessionRef but keeps the outcome row', async t => {
  const f = await setup(t);
  const { appendOutcomeRecord } = await import('../src/global/team/launch-ledger.js');
  const base = { agent: 'kairo-codex', adapterId: 'codex', modelId: 'gpt-test', role: 'odd-worker', status: 'completed' };
  const good = { threadId: THREAD, threadIdState: 'captured', providerCliVersion: null, providerCliVersionSource: null };
  for (const bad of [{ ...good, extra: 1 }, { ...good, threadId: 'nope' }, { ...good, threadIdState: 'x' }, 'str', []]) {
    const row = await appendOutcomeRecord(f.home, f.home, { ...base, exec: { state: 'completed', sessionRef: bad } });
    assert.equal(row.status, 'completed');
    assert.equal(Object.hasOwn(row.exec, 'sessionRef'), false, JSON.stringify(bad));
  }
  const kept = await appendOutcomeRecord(f.home, f.home, { ...base, exec: { state: 'completed', sessionRef: good } });
  assert.deepEqual(kept.exec.sessionRef, good);
});

test('sessionRef is private: pending-verdict output and readers hide it, --show-session (explicit inspection) shows it', async t => {
  const f = await setup(t);
  assert.equal(await runCodex(f, { spawnOptions: { stdout: jsonl(started(THREAD)) } }), 0);
  const { runVerdictCli, readPendingVerdicts, readOutcomeRecords } = await import('../src/global/team/launch-ledger.js');
  const show = async options => { const lines = []; const rows = await runVerdictCli({ pending: true, cwd: f.home, ...options }, { homeDir: f.home, resolveRoot: async () => f.home, log: line => lines.push(line) }); return { text: lines.join('\n'), rows }; };
  for (const options of [{}, { json: true }]) {
    const hidden = await show(options);
    assert.equal(hidden.text.includes(THREAD), false, JSON.stringify(options));
    assert.equal(/sessionRef|threadId/.test(hidden.text), false);
    assert.equal(JSON.stringify(hidden.rows).includes(THREAD), false);
  }
  assert.equal(JSON.stringify(await readPendingVerdicts(f.home, f.home)).includes(THREAD), false);
  assert.equal(JSON.stringify(await readOutcomeRecords(f.home, f.home)).includes(THREAD), false);
  const inspected = await show({ showSession: true });
  assert.match(inspected.text, /Session/);
  assert.ok(inspected.text.includes(THREAD));
  const json = await show({ showSession: true, json: true });
  assert.equal(JSON.parse(json.text)[0].exec.sessionRef.threadId, THREAD);
  assert.equal((await readPendingVerdicts(f.home, f.home, { showSession: true }))[0].exec.sessionRef.threadId, THREAD);
});

test('--show-session is accepted only on `team verdict --pending` and reaches the verdict options', async () => {
  const { parseArgs } = await import('../src/cli.js');
  assert.equal(parseArgs(['team', 'verdict', '--pending', '--show-session']).options.showSession, true);
  assert.notEqual(parseArgs(['team', 'verdict', '--pending']).options.showSession, true);
  assert.throws(() => parseArgs(['team', 'exec', '--provider', 'pi', '--model', 'm', '--show-session']), /show-session/);
});

// ---- the thread id never reaches a normal output; only the private sessionRef (--show-session) keeps it ----
test('a codex child without an agent_message: the raw fallback drops the thread id lines, keeps the other lines, and the sessionRef is still persisted', async t => {
  const f = await setup(t);
  const keep = [{ type: 'turn.started' }, { type: 'item.completed', item: { type: 'reasoning', text: 'thinking' } }, { type: 'turn.completed' }];
  const lines = [started(THREAD), keep[0], { type: 'unknown', payload: { thread_id: THREAD } }, { thread_id: THREAD, type: 'other' }, keep[1], keep[2]];
  assert.equal(await runCodex(f, { spawnOptions: { stdout: jsonl(...lines) } }), 0);
  const text = [...f.output, ...f.errors].join('');
  assert.equal(text.includes(THREAD), false, 'no normal output carries the thread id');
  assert.equal(text.includes('thread_id'), false);
  assert.equal(f.output.join(''), jsonl(...keep));
  assert.equal((await sessionOf(f)).exec.sessionRef.threadId, THREAD, 'the private sessionRef is unchanged');
  assert.equal(JSON.stringify((await f.ledger()).filter(r => r.source === 'launch')).includes(THREAD), false);
});

test('the raw fallback passes non-JSON and invalid JSON lines through unchanged', async t => {
  const f = await setup(t);
  const stdout = `plain line\n{not json thread_id\n${jsonl(started(THREAD))}{"type":"turn.completed"}\ntrailing without newline`;
  assert.equal(await runCodex(f, { spawnOptions: { stdout } }), 0);
  assert.equal(f.output.join(''), 'plain line\n{not json thread_id\n{"type":"turn.completed"}\ntrailing without newline');
});

test('a codex child stderr never echoes a thread id line, split across chunks or not; other stderr lines are kept', async t => {
  const f = await setup(t);
  const line = JSON.stringify(started(THREAD));
  const stderr = ['warn one\n', line.slice(0, 20), `${line.slice(20)}\nwarn `, 'two\n', 'tail no newline'];
  assert.equal(await runCodex(f, { spawnOptions: { stdout: 'answer\n', stderr } }), 0);
  assert.equal(f.errors.join(''), 'warn one\nwarn two\ntail no newline');
});

test('a non-codex child output is byte-identical, thread.started lines included', async t => {
  const f = await setup(t);
  const stdout = jsonl(started(THREAD), { type: 'turn.completed' });
  assert.equal(await runCodex(f, { spawnOptions: { stdout }, options: { provider: 'pi' } }), 0);
  assert.equal(f.output.join(''), stdout);
  assert.equal(Object.hasOwn((await sessionOf(f)).exec, 'sessionRef'), false);
});

test('the agent_message path is unchanged: only the message is printed', async t => {
  const f = await setup(t);
  assert.equal(await runCodex(f, { spawnOptions: { stdout: jsonl(started(THREAD), { type: 'item.completed', item: { type: 'agent_message', text: 'final' } }) } }), 0);
  assert.equal(f.output.join(''), 'final\n');
});
