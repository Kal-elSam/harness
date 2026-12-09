// MA2b (reviewer blockers B1, B2 of the MA2 review): (B1) team exec re-reads exhaustion immediately before the spawn, after every awaited
// preparation step (launch-record persistence); (B2) a reusable directive is not reused while the current contract is corrupt. Public paths only:
// real runTeamExecCli, startRun and admitRunLaunch, stub spawn, real core directives. Scratch only; no model runs.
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
const { readTeamRoute } = await import(new URL('../../src/global/team/routing-input-cache.js', import.meta.url).href);
const { appendLaunchRecord } = await import(new URL('../../src/global/team/launch-ledger.js', import.meta.url).href);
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
const GIT_ONLY = mkdtempSync(join(tmpdir(), 'kairo-ma2b-path-'));
for (const tool of ['git', 'which']) symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(GIT_ONLY, tool));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
const STUBS = mkdtempSync(join(tmpdir(), 'kairo-ma2b-stubs-'));
for (const name of ['claude', 'codex']) { writeFileSync(join(STUBS, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(STUBS, name), 0o755); }
process.on('exit', () => rmSync(STUBS, { recursive: true, force: true }));
const NO_CLI = async fn => { const saved = process.env.PATH; process.env.PATH = `${STUBS}:${GIT_ONLY}`; try { return await fn(); } finally { process.env.PATH = saved; } };
function stub() {
  const spawns = [];
  return { spawns, spawnImpl: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { end() {}, write() {} };
    setImmediate(() => child.emit('close', 0)); return child; } };
}
function countingRoute() { const calls = []; return { calls, readTeamRoute: async (input, deps) => { calls.push(input); return readTeamRoute(input, deps); } }; }
const REVIEW_TASK = 'Review it.\nKairo-Task-Id: task-1\n';
async function launch(w, { task = REVIEW_TASK, role = 'Reviewer', ...extra } = {}) {
  const s = stub();
  const out = await NO_CLI(async () => {
    try {
      const r = await startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task, role, wait: true,
        resolveAdapterImpl: id => ({ ...resolveExecutionAdapter(id), preflight: async () => ({ ok: true }) }), spawnImpl: s.spawnImpl, ...extra });
      try { await r.completion; return { ok: true, runId: r.runId }; } catch (error) { return { ok: false, phase: 'spawn', error }; }
    } catch (error) { return { ok: false, phase: 'admission', error }; }
  });
  return { ...out, spawns: s.spawns };
}
const directiveFor = (w, role, attemptId, facts = {}) => runCore(w.dirs, ['team', 'route', '--role', role, '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--launch-protocol', V1,
  '--launch-facts', JSON.stringify({ role, originalProvider: 'claude', model: 'sonnet', attemptId, ...facts })]).json;
function exec(w, extra, depsExtra = {}) {
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH }, isModelExecutable: async () => true, stdin: [Buffer.from('work')], containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: VERIFIED_CONTAINMENT,
    stderr: { write: c => { err.push(String(c)); } }, stdout: { write: () => {} },
    spawn: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); }); return child; }, ...depsExtra };
  const saved = process.exitCode;
  return runTeamExecCli({ cwd: w.dirs.project, provider: 'claude', model: 'sonnet', ...extra }, deps).then(code => { const exitCode = typeof code === 'number' ? code : (process.exitCode ?? 0); process.exitCode = saved; return { code: exitCode, spawns, err }; });
}

test('1. B1: team exec, corrupt + unmarked (degraded X7), a marker written during launch-record persistence: nonzero exit, zero spawns, clear refusal', async () => {
  const w = await world('ma2b-1', { corrupt: true });
  const r = await exec(w, {}, { appendLaunchRecord: async (...args) => { await appendLaunchRecord(...args); await w.exhaust('claude', 'sonnet'); } });
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0, 'zero spawns');
  assert.match(r.err.join(''), /confirmed exhaustion/);
  assert.match(r.err.join(''), /nothing was launched/);
});

test('1b. B1: the same recheck covers a directive-carrying (valid contract) exec launch', async () => {
  const w = await world('ma2b-1b');
  const r = await exec(w, { role: 'Builder' }, { appendLaunchRecord: async (...args) => { await appendLaunchRecord(...args); await w.exhaust('claude', 'sonnet'); } });
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0, 'zero spawns');
  assert.match(r.err.join(''), /confirmed exhaustion/);
});

test('2. B1: an unreadable marker source at that point does not refuse (MA1d): exactly one spawn', async () => {
  const w = await world('ma2b-2', { corrupt: true });
  let persisted = false;
  const r = await exec(w, {}, {
    appendLaunchRecord: async (...args) => { await appendLaunchRecord(...args); persisted = true; },
    readExhaustionMarkers: async () => { if (persisted) throw new Error('EIO unreadable'); return {}; } });
  assert.equal(r.code, 0, r.err.join(''));
  assert.equal(r.spawns.length, 1, 'exactly one spawn');
});

test('3. B2: a valid task-bound Reviewer directive, then a corrupt contract: reuse is refused, X3, zero spawns, no credit', async () => {
  const w = await world('ma2b-3'); await w.writer('codex', 'sol');
  const directive = directiveFor(w, 'Reviewer', 'att-3', { task: { id: 'task-1' } });
  assert.notEqual(directive.action, 'deny', directive.row);
  await w.setContract(CORRUPT);
  const route = countingRoute();
  const result = await launch(w, { launchDirective: directive, attemptId: 'att-3', admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.match(result.error.message, /ADMISSION_STATE_UNKNOWN, X3/);
  assert.equal(route.calls.length, 1, 'the directive was discarded and the core asked again');
  assert.equal(result.spawns.length, 0, 'zero spawns');
});

test('4. B2: an unmarked directive, then a corrupt contract: degraded X7, no credit, one spawn', async () => {
  const w = await world('ma2b-4');
  const directive = directiveFor(w, 'Builder', 'att-4');
  assert.notEqual(directive.action, 'deny', directive.row);
  await w.setContract(CORRUPT);
  const route = countingRoute();
  const result = await launch(w, { task: 'x', role: 'Builder', launchDirective: directive, attemptId: 'att-4', admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(route.calls.length, 1, 'fresh core read');
  assert.equal(result.spawns.length, 1);
  const run = await readRunState(w.dirs.harness, result.runId);
  assert.equal(run.admission.kind, 'degraded');
  assert.equal(run.admission.row, 'X7');
  assert.deepEqual(run.admission.credit, { selection: 'none', independence: 'none' });
  assert.equal(run.admission.directive, undefined);
});

test('5. previous behaviour: a valid contract still reuses a valid directive with zero fresh core reads', async () => {
  const w = await world('ma2b-5'); await w.writer('codex', 'sol');
  const directive = directiveFor(w, 'Reviewer', 'att-5', { task: { id: 'task-1' } });
  assert.notEqual(directive.action, 'deny', directive.row);
  const route = countingRoute();
  const result = await launch(w, { launchDirective: directive, attemptId: 'att-5', admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(route.calls.length, 0, 'zero fresh core reads');
  assert.equal(result.spawns.length, 1);
});

test('6b. no contract file, no verified write containment: the Reviewer exec is refused fail-closed and nothing is spawned', async () => {
  const w = await world('ma2b-6b', { activate: false });
  await rm(w.contractPath, { force: true });
  const refused = await exec(w, { role: 'Reviewer', taskId: 'task-1' }, { verifyClaudeReadOnlySandbox: UNSUPPORTED_PLATFORM });
  assert.notEqual(refused.code, 0);
  assert.equal(refused.spawns.length, 0, 'zero spawns');
  const text = refused.err.join('');
  assert.match(text, /read-only isolation cannot be guaranteed/);
  assert.match(text, /no verified write containment/);
  assert.match(text, /Nothing was launched/);
});

test('6. previous behaviour: team exec with no contract file runs legacy unchanged (even with a marker appearing during record persistence)', async () => {
  const w = await world('ma2b-6', { activate: false });
  await rm(w.contractPath, { force: true });
  const plain = await exec(w, { role: 'Reviewer', taskId: 'task-1' });
  assert.equal(plain.code, 0, plain.err.join(''));
  assert.equal(plain.spawns.length, 1);
  const marked = await exec(w, {}, { appendLaunchRecord: async (...args) => { await appendLaunchRecord(...args); await w.exhaust('claude', 'sonnet'); } });
  assert.equal(marked.code, 0, marked.err.join(''));
  assert.equal(marked.spawns.length, 1);
});
