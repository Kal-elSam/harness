// MA1d: an unreadable exhaustion marker source must block REUSE of a directive, but must not refuse the spawn of a FRESH core decision
// (the core already accounts for an unreadable source: P13 keep / EXHAUSTION_UNKNOWN / continuity). A confirmed current marker for the
// provider about to run still refuses at spawn. Public interface only: real startRun gate and supervisor, stub spawn, real core directives.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, symlinkSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matrixWorld, V1, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const { startRun } = await import(new URL('../../src/global/runtime/run-manager.js', import.meta.url).href);
const { resolveExecutionAdapter } = await import(new URL('../../src/global/runtime/execution-adapters/index.js', import.meta.url).href);
const { readTeamRoute } = await import(new URL('../../src/global/team/routing-input-cache.js', import.meta.url).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
async function effective(label) {
  const w = await matrixWorld(label);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}
const GIT_ONLY = mkdtempSync(join(tmpdir(), 'kairo-ma1d-path-'));
for (const tool of ['git', 'which']) symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(GIT_ONLY, tool));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
const STUBS = mkdtempSync(join(tmpdir(), 'kairo-ma1d-stubs-'));
for (const name of ['claude', 'codex']) { writeFileSync(join(STUBS, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(STUBS, name), 0o755); }
process.on('exit', () => rmSync(STUBS, { recursive: true, force: true }));
const NO_CLI = async fn => { const saved = process.env.PATH; process.env.PATH = `${STUBS}:${GIT_ONLY}`; try { return await fn(); } finally { process.env.PATH = saved; } };
function stub() {
  const spawns = [];
  return { spawns, spawnImpl: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { end() {}, write() {} };
    setImmediate(() => child.emit('close', 0)); return child; } };
}
function countingRoute() { const calls = []; return { calls, readTeamRoute: async (input, deps) => { calls.push(input); return readTeamRoute(input, deps); } }; }
const builderDirective = (w, attemptId) => runCore(w.dirs, ['team', 'route', '--role', 'Builder', '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--launch-protocol', V1,
  '--launch-facts', JSON.stringify({ role: 'Builder', originalProvider: 'claude', model: 'sonnet', attemptId })]).json;
async function launch(w, { preflight, ...extra } = {}) {
  const s = stub();
  const adapter = id => ({ ...resolveExecutionAdapter(id), preflight: async () => { await preflight?.(); return { ok: true }; } });
  const out = await NO_CLI(async () => {
    try {
      const r = await startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'x', role: 'Builder', wait: true, resolveAdapterImpl: adapter, spawnImpl: s.spawnImpl, ...extra });
      await r.completion; return { ok: true };
    } catch (error) { return { ok: false, error }; }
  });
  return { ...out, spawns: s.spawns };
}

test('1. MA1d: an unreadable ledger with a FRESH core decision (P13 continuity) spawns exactly once and completes', async () => {
  const w = await effective('ma1d-1');
  await w.breakLedger();
  const route = countingRoute();
  const result = await launch(w, { admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(route.calls.length, 1, 'one fresh core read');
  assert.equal(result.spawns.length, 1, 'exactly one spawn');
});

test('2. MA1d: an unreadable ledger still blocks reuse of a valid directive: one fresh core read, and the launch proceeds once', async () => {
  const w = await effective('ma1d-2');
  const directive = builderDirective(w, 'att-2');
  assert.notEqual(directive.action, 'deny', directive.row);
  await w.breakLedger();
  const route = countingRoute();
  const result = await launch(w, { launchDirective: directive, attemptId: 'att-2', admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(route.calls.length, 1, 'no reuse: the core was asked again');
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.spawns.length, 1);
});

test('3. MA1d: a confirmed current marker for the provider appearing before the spawn still refuses with zero spawns', async () => {
  const w = await effective('ma1d-3');
  const result = await launch(w, { preflight: () => w.exhaust('claude', 'sonnet') });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.equal(result.error.reason, 'DIRECTIVE_INVALID_AT_SPAWN');
  assert.match(result.error.message, /confirmed exhaustion/);
  assert.equal(result.spawns.length, 0, 'zero spawns');
});
