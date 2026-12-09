// MA1c: the spawn-time revalidation must judge the directive against a clock read AFTER the (async) exhaustion marker read, with nothing
// awaited between that judgement and the spawn. A directive that expires while the marker read is pending launches nothing.
// Public interface only: the real startRun gate and supervisor with a stub spawn and real core directives. The clock is a Date.now stand-in
// that crosses the directive expiry the moment the marker reader takes its own reading (armed only once the supervisor is running).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, symlinkSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matrixWorld, V1, WORKTREE, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const { startRun } = await import(new URL('../../src/global/runtime/run-manager.js', import.meta.url).href);
const { resolveExecutionAdapter } = await import(new URL('../../src/global/runtime/execution-adapters/index.js', import.meta.url).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
async function effective(label) {
  const w = await matrixWorld(label);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}
const GIT_ONLY = mkdtempSync(join(tmpdir(), 'kairo-ma1c-path-'));
for (const tool of ['git', 'which']) symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(GIT_ONLY, tool));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
const STUBS = mkdtempSync(join(tmpdir(), 'kairo-ma1c-stubs-'));
for (const name of ['claude', 'codex']) { writeFileSync(join(STUBS, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(STUBS, name), 0o755); }
process.on('exit', () => rmSync(STUBS, { recursive: true, force: true }));
const NO_CLI = async fn => { const saved = process.env.PATH; process.env.PATH = `${STUBS}:${GIT_ONLY}`; try { return await fn(); } finally { process.env.PATH = saved; } };
function stub() {
  const spawns = [];
  return { spawns, spawnImpl: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { end() {}, write() {} };
    setImmediate(() => child.emit('close', 0)); return child; } };
}
const builderDirective = (w, attemptId) => runCore(w.dirs, ['team', 'route', '--role', 'Builder', '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--launch-protocol', V1,
  '--launch-facts', JSON.stringify({ role: 'Builder', originalProvider: 'claude', model: 'sonnet', attemptId })]).json;

// Run one launch whose directive expires `expiresInMs` from now. `jumpMs` is added to the clock once the marker reader takes its reading
// (only after the preflight armed the clock, i.e. inside the supervisor, never at the gate).
async function launchWithClock(w, directive, attemptId, expiresInMs, jumpMs) {
  const real = Date.now.bind(Date);
  const soon = real() + expiresInMs;
  const stamped = { ...directive, stamps: { ...directive.stamps, issuedAt: new Date(soon - 60_000).toISOString(), expiresAt: new Date(soon).toISOString() } };
  const s = stub();
  let armed = false, crossed = false;
  const preflightAdapter = id => ({ ...resolveExecutionAdapter(id), preflight: async () => { armed = true; return { ok: true }; } });
  Date.now = () => {
    const at = real() + (crossed ? jumpMs : 0);
    if (armed && !crossed && /readExhaustionMarkers/.test(new Error().stack ?? '')) crossed = true;
    return at;
  };
  try {
    const out = await NO_CLI(async () => {
      try {
        const r = await startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'x', role: 'Builder', wait: true, resolveAdapterImpl: preflightAdapter,
          spawnImpl: s.spawnImpl, launchDirective: stamped, attemptId });
        await r.completion; return { ok: true };
      } catch (error) { return { ok: false, error }; }
    });
    return { ...out, spawns: s.spawns, crossed };
  } finally { Date.now = real; }
}

test('1. MA1c: a directive that expires while the marker read is pending launches nothing (LAUNCH_REFUSED, zero spawns)', async () => {
  const w = await effective('ma1c-1');
  const directive = builderDirective(w, 'att-1');
  assert.notEqual(directive.action, 'deny', directive.row);
  const result = await launchWithClock(w, directive, 'att-1', 30_000, 120_000);
  assert.equal(result.crossed, true, 'the clock crossed the expiry during the marker read');
  assert.equal(result.spawns.length, 0, 'zero launches');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.equal(result.error.reason, 'DIRECTIVE_INVALID_AT_SPAWN');
  assert.match(result.error.message, /directive expired/);
});

test('2. MA1c: a directive still valid after the marker read launches exactly once', async () => {
  const w = await effective('ma1c-2');
  const directive = builderDirective(w, 'att-2');
  assert.notEqual(directive.action, 'deny', directive.row);
  const result = await launchWithClock(w, directive, 'att-2', 120_000, 1_000);
  assert.equal(result.crossed, true, 'the clock moved during the marker read');
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.spawns.length, 1, 'exactly one launch');
});
