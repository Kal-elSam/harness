// MA2 (F5, F6): a corrupt admission contract is never "inactive". S12 (owner decision, supersedes MA2 F5): the degraded X7 continuity for an unmarked launch is
// RETIRED: every launch under a corrupt contract is denied (X6 with a confirmed current exhaustion marker, X3 otherwise), marked or not, and nothing is spawned;
// task-marked or linked launches were already denied (X3). A project with NO contract
// file at all is truly inactive and keeps its legacy behaviour. Public paths only: real startRun gate and supervisor, real runTeamExecCli,
// stub spawn, real core directives. Scratch only; no model runs.
import test from 'node:test';
import { containmentFake } from '../helpers/containment-fake.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, symlinkSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matrixWorld, V1, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const { startRun } = await import(new URL('../../src/global/runtime/run-manager.js', import.meta.url).href);
const { resolveExecutionAdapter } = await import(new URL('../../src/global/runtime/execution-adapters/index.js', import.meta.url).href);
const { readRunState } = await import(new URL('../../src/global/runtime/run-store.js', import.meta.url).href);
const { admitRunLaunch } = await import(new URL('../../src/global/team/launch-gate.js', import.meta.url).href);
const { runTeamExecCli } = await import(new URL('../../src/global/team/team-exec.js', import.meta.url).href);
const { verifyClaudeReadOnlySandbox } = await import(new URL('../../src/global/runtime/readonly-containment.js', import.meta.url).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
const CORRUPT = '{not json';
// A Reviewer is read-only, so team exec asks the transport canary for verified write containment before it launches. The canary has its own tests
// (readonly-containment.test.js); the subject of these tests must not depend on the host platform, so the existing B2 seam supplies a verified canary.
const VERIFIED_CONTAINMENT = async () => ({ verified: true });
// The same seam wired to the REAL canary on a platform without a verified write sandbox: the fail-closed refusal, on every host.
const UNSUPPORTED_PLATFORM = options => verifyClaudeReadOnlySandbox({ ...options, platform: 'linux' });
async function world(label, { corrupt = false, activate = true } = {}) {
  const w = await matrixWorld(label);
  await w.setContract(ENABLED);
  if (activate) {
    const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
    assert.equal(r.status, 0, r.stderr);
  }
  if (corrupt) await w.setContract(CORRUPT);
  return w;
}
const GIT_ONLY = mkdtempSync(join(tmpdir(), 'kairo-ma2-path-'));
for (const tool of ['git', 'which']) symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(GIT_ONLY, tool));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
const STUBS = mkdtempSync(join(tmpdir(), 'kairo-ma2-stubs-'));
for (const name of ['claude', 'codex']) { writeFileSync(join(STUBS, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(STUBS, name), 0o755); }
process.on('exit', () => rmSync(STUBS, { recursive: true, force: true }));
const NO_CLI = async fn => { const saved = process.env.PATH; process.env.PATH = `${STUBS}:${GIT_ONLY}`; try { return await fn(); } finally { process.env.PATH = saved; } };
function stub() {
  const spawns = [];
  return { spawns, spawnImpl: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { end() {}, write() {} };
    setImmediate(() => child.emit('close', 0)); return child; } };
}
async function launch(w, { preflight, ...extra } = {}) {
  const s = stub();
  const adapter = id => ({ ...resolveExecutionAdapter(id), preflight: async () => { await preflight?.(); return { ok: true }; } });
  const out = await NO_CLI(async () => {
    try {
      const r = await startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'x', role: 'Builder', wait: true, resolveAdapterImpl: adapter, spawnImpl: s.spawnImpl, ...extra });
      await r.completion; return { ok: true, runId: r.runId };
    } catch (error) { return { ok: false, error }; }
  });
  return { ...out, spawns: s.spawns };
}
function exec(w, extra, depsExtra = {}) {
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH }, isModelExecutable: async () => true, stdin: [Buffer.from('work')], containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: VERIFIED_CONTAINMENT,
    stderr: { write: c => { err.push(String(c)); } }, stdout: { write: () => {} },
    spawn: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); }); return child; }, ...depsExtra };
  const saved = process.exitCode;
  return runTeamExecCli({ noRecord: true, cwd: w.dirs.project, ...extra }, deps).then(code => { const exitCode = typeof code === 'number' ? code : (process.exitCode ?? 0); process.exitCode = saved; return { code: exitCode, spawns, err }; });
}

test('1. F5: startRun unmarked + corrupt contract + current exhaustion marker for the original provider: refused, zero spawns', async () => {
  const w = await world('ma2-1', { corrupt: true });
  await w.exhaust('claude', 'sonnet');
  const result = await launch(w);
  assert.equal(result.ok, false, 'the launch is refused');
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.match(result.error.message, /WAIT_FOR_AVAILABLE_PROVIDER/);
  assert.equal(result.spawns.length, 0, 'zero spawns');
});

test('2. S12 (supersedes MA2 F5): startRun unmarked + corrupt contract, no restriction: denied X3, zero spawns, no degraded admission', async () => {
  const w = await world('ma2-2', { corrupt: true });
  const refused = await NO_CLI(() => admitRunLaunch({ homeDir: w.dirs.harness, cwd: w.dirs.project, agentId: 'claude', model: 'sonnet', role: 'Builder', task: 'x' })).then(() => null, error => error);
  assert.ok(refused, 'the admission refuses; it is never degraded');
  assert.match(refused.message, /ADMISSION_STATE_UNKNOWN, X3/);
  assert.match(refused.message, /Fix: run `kairo team admission status --json`/);
  const result = await launch(w);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.match(result.error.message, /ADMISSION_STATE_UNKNOWN, X3/);
  assert.equal(result.spawns.length, 0, 'zero spawns');
});

test('3. F6: runTeamExecCli linked Reviewer + corrupt contract, no launchProtocol: nonzero exit, zero spawns, no "inactive" diagnostic', async () => {
  const w = await world('ma2-3', { corrupt: true });
  const r = await exec(w, { provider: 'claude', model: 'sonnet', role: 'Reviewer', taskId: 'task-1' });
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0, 'zero spawns');
  assert.doesNotMatch(r.err.join(''), /inactive/);
  assert.match(r.err.join(''), /nothing was launched/);
});

test('4. previous behaviour: a project with NO contract file at all still runs legacy, unchanged', async () => {
  const w = await world('ma2-4', { activate: false });
  await rm(w.contractPath, { force: true });
  const admitted = await NO_CLI(() => admitRunLaunch({ homeDir: w.dirs.harness, cwd: w.dirs.project, agentId: 'claude', model: 'sonnet', role: 'Builder', task: 'x' }));
  assert.equal(admitted.decided.kind, 'legacy');
  assert.equal(admitted.admission, undefined);
  const result = await launch(w);
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.spawns.length, 1);
  const e = await exec(w, { provider: 'claude', model: 'sonnet', role: 'Reviewer', taskId: 'task-1' });
  assert.equal(e.code, 0);
  assert.equal(e.spawns.length, 1);
});

test('4b. no contract file, no verified write containment: the Reviewer exec is refused fail-closed, nothing is spawned and no launch is recorded', async () => {
  const w = await world('ma2-4b', { activate: false });
  await rm(w.contractPath, { force: true });
  const e = await exec(w, { provider: 'claude', model: 'sonnet', role: 'Reviewer', taskId: 'task-1' }, { verifyClaudeReadOnlySandbox: UNSUPPORTED_PLATFORM });
  assert.notEqual(e.code, 0);
  assert.equal(e.spawns.length, 0, 'zero spawns');
  const text = e.err.join('');
  assert.match(text, /read-only isolation cannot be guaranteed/);
  assert.match(text, /no verified write containment/);
  assert.match(text, /Nothing was launched/);
});

test('5. previous behaviour: a valid effective contract still admits a Builder launch with a directive and one spawn', async () => {
  const w = await world('ma2-5');
  const admitted = await NO_CLI(() => admitRunLaunch({ homeDir: w.dirs.harness, cwd: w.dirs.project, agentId: 'claude', model: 'sonnet', role: 'Builder', task: 'x' }));
  assert.equal(admitted.decided.kind, 'proceed');
  assert.equal(admitted.admission.kind, 'proceed');
  assert.ok(admitted.admission.directive);
  const result = await launch(w);
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.spawns.length, 1);
});

test('6. S12 (supersedes MA2 F5): a refused startRun under a corrupt contract leaves no run record that claims a degraded X7 admission', async () => {
  const w = await world('ma2-6', { corrupt: true });
  const result = await launch(w);
  assert.equal(result.ok, false);
  assert.equal(result.runId, undefined, 'no run was created');
  assert.equal(result.spawns.length, 0);
});

test('7. S12 (supersedes MA2 F5): a marker appearing during preflight changes nothing: the launch was already denied before any spawn', async () => {
  const w = await world('ma2-7', { corrupt: true });
  let preflightRan = false;
  const result = await launch(w, { preflight: async () => { preflightRan = true; await w.exhaust('claude', 'sonnet'); } });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.match(result.error.message, /ADMISSION_STATE_UNKNOWN, X3/);
  assert.equal(preflightRan, false, 'the denial comes before the adapter preflight');
  assert.equal(result.spawns.length, 0, 'zero spawns');
});

// S12 supersedes MA2 F5 (F6 core route): the unmarked answer used to be a ROUTED legacy route flagged degraded X7; it is now the denial the gate gives (X3 with the remedy,
// X6 while a confirmed exhaustion marker restricts the provider), through the same wait(...) shape. No degraded answer remains in core.
test('8. F6 (service route, S12): a corrupt contract is not legacy: X3 for a task-marked launch and X3 with a remedy for an unmarked one (never ROUTED, never degraded)', async () => {
  const w = await world('ma2-8', { corrupt: true });
  const { createConversationService } = await import(new URL('../../src/global/team/service.js', import.meta.url).href);
  const calls = [];
  const { readTeamRoute } = await import(new URL('../../src/global/team/routing-input-cache.js', import.meta.url).href);
  const service = createConversationService({ homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, listRunRecords: async () => [], readUsageSamples: async () => [], now: () => Date.now(), teamProviders: ['codex', 'claude'], readTeamRoute: async (input, deps) => { calls.push(input); return readTeamRoute(input, deps); } });
  const marked = await service.routeProjectExecution('Reviewer', w.dirs.project, { taskId: 'task-1', originalProvider: 'claude', model: 'sonnet' });
  assert.equal(calls.length, 1, 'negotiated without being told to');
  assert.equal(marked.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.match(marked.why, /contract_corrupt/);
  assert.notEqual(marked.provider, 'claude', 'no provider is routed');
  calls.length = 0;
  const unmarked = await service.routeProjectExecution('Builder', w.dirs.project, { originalProvider: 'claude', model: 'sonnet' });
  assert.equal(calls.length, 1, 'negotiated without being told to');
  assert.equal(unmarked.decision, 'WAIT_FOR_AVAILABLE_PROVIDER', 'a denial, not a ROUTED legacy route');
  assert.equal(unmarked.degraded, undefined, 'no degraded answer remains in core');
  assert.equal(unmarked.provider, null);
  assert.match(unmarked.why, /ADMISSION_STATE_UNKNOWN, X3.*Fix: run `kairo team admission status --json`/s);
  // A confirmed exhaustion marker restricts the provider: the more specific X6, same as the gate.
  await w.exhaust('claude', 'sonnet');
  const restricted = await service.routeProjectExecution('Builder', w.dirs.project, { originalProvider: 'claude', model: 'sonnet' });
  assert.equal(restricted.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.match(restricted.why, /WAIT_FOR_AVAILABLE_PROVIDER, X6/);
  assert.equal(restricted.degraded, undefined);
});
