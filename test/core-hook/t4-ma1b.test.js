// MA1b (F3 zero tolerance for a directive issued in the future, F8 no reuse against a new current exhaustion). Public interfaces only:
// the core stamp rule, the real hook entry (register.ts through the T0 loader, recorded host launch) and the real startRun gate with a
// stub spawn and real core directives. PATH is reduced to stub CLIs and git, so no model runs. Scratch only.
// Rule (OD-MVP-MA1b): issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= 300_000.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, symlinkSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { matrixWorld, V1, WORKTREE, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, assertLaunchedUnchanged } from './live/support.js';

guardActiveCheckouts();

const { startRun } = await import(new URL('../../src/global/runtime/run-manager.js', import.meta.url).href);
const { resolveExecutionAdapter } = await import(new URL('../../src/global/runtime/execution-adapters/index.js', import.meta.url).href);
const { readTeamRoute } = await import(new URL('../../src/global/team/routing-input-cache.js', import.meta.url).href);
const core = await import(new URL('../../src/global/team/launch-decision.js', import.meta.url).href);
const hook = await import(pathToFileURL(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'launch-protocol.ts')).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}
const GIT_ONLY = mkdtempSync(join(tmpdir(), 'kairo-ma1b-path-'));
for (const tool of ['git', 'which']) symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(GIT_ONLY, tool));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
const STUBS = mkdtempSync(join(tmpdir(), 'kairo-ma1b-stubs-'));
for (const name of ['claude', 'codex']) { writeFileSync(join(STUBS, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(STUBS, name), 0o755); }
process.on('exit', () => rmSync(STUBS, { recursive: true, force: true }));
const NO_CLI = async fn => { const saved = process.env.PATH; process.env.PATH = `${STUBS}:${GIT_ONLY}`; try { return await fn(); } finally { process.env.PATH = saved; } };
const runsOn = async w => (await readdir(join(w.dirs.harness, '.harness', 'runs')).catch(() => [])).filter(name => !name.startsWith('.'));
const noopPreflight = id => ({ ...resolveExecutionAdapter(id), preflight: async () => ({ ok: true }) });
function stub() {
  const spawns = [];
  return { spawns, spawnImpl: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { end() {}, write() {} };
    setImmediate(() => child.emit('close', 0)); return child; } };
}
function countingRoute() { const calls = []; return { calls, readTeamRoute: async (input, deps) => { calls.push(input); return readTeamRoute(input, deps); } }; }

// ---- F3: the stamp rule, core and hook copy -----------------------------------------------------------------------------------
const NOW = Date.parse('2026-11-09T12:00:00.000Z');
const KEY = 'p'.repeat(64);
const stamps = (issued, expires) => ({ projectKey: KEY, sessionId: 's', attemptId: 'a', issuedAt: new Date(issued).toISOString(), expiresAt: new Date(expires).toISOString() });
const verdicts = (issued, expires) => ({
  core: core.stampBindingError(stamps(issued, expires), { projectKey: KEY, sessionId: 's', attemptId: 'a', now: NOW }),
  hook: hook.bindingError({ ...hook.newSessionState('s'), projectKey: KEY }, stamps(issued, expires), { sessionId: 's', attemptId: 'a', now: NOW }),
});

test('a. F3: the core rejects a directive issued 1 ms in the future (zero tolerance), the hook copy agrees', () => {
  const { core: c, hook: h } = verdicts(NOW + 1, NOW + 1 + 60_000);
  assert.match(c ?? '', /issued in the future/);
  assert.equal(h, c, 'the hook copy gives the same verdict and message');
});

test('b. F3: the real hook entry rejects a directive issued ahead of its own clock: nothing is applied and nothing reaches the host', async () => {
  const w = await effective('ma1b-b');
  await w.writer('codex', 'sol');
  const event = agentEvent('review-risk', { prompt: reviewPrompt() });
  // Control: the hook's clock is the real one, the core's directive is current, the launch reaches the host untouched.
  const control = drive(w, { events: [event] });
  assertLaunchedUnchanged(control, 0, event, 'control');
  // The hook's clock runs 5 s behind the core's issuance (1 ms is below the resolution of two processes): inside the removed 60 s skew.
  const w2 = await effective('ma1b-b2');
  await w2.writer('codex', 'sol');
  const out = drive(w2, { events: [{ op: 'clock', offsetMs: -5000 }, event] });
  const outcome = out.outcomes.filter(o => !o.op)[0];
  assert.equal(outcome.launchedOnHost, 0, 'zero host launches');
  assert.match(outcome.denied ?? '', /ADMISSION_UNAVAILABLE|ADMISSION_STATE_UNKNOWN/, 'the directive was not applied as valid');
  assert.deepEqual(out.launches, [], 'no launch event reached the host');
});

test('c. F3: a directive issued exactly now is accepted', () => {
  const { core: c, hook: h } = verdicts(NOW, NOW + 60_000);
  assert.equal(c, undefined);
  assert.equal(h, undefined);
});

test('d. window: expiresAt - issuedAt = 300_000 accepted, 300_001 rejected, now == expiresAt rejected', () => {
  const ok = verdicts(NOW - 1000, NOW - 1000 + 300_000);
  assert.deepEqual([ok.core, ok.hook], [undefined, undefined]);
  const long = verdicts(NOW - 1000, NOW - 1000 + 300_001);
  assert.match(long.core ?? '', /window is longer/);
  assert.equal(long.hook, long.core);
  const atExpiry = verdicts(NOW - 1000, NOW);
  assert.match(atExpiry.core ?? '', /expired/);
  assert.equal(atExpiry.hook, atExpiry.core);
});

// ---- F8: reuse never outlives a new current exhaustion --------------------------------------------------------------------------
const builderDirective = (w, attemptId) => runCore(w.dirs, ['team', 'route', '--role', 'Builder', '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--launch-protocol', V1,
  '--launch-facts', JSON.stringify({ role: 'Builder', originalProvider: 'claude', model: 'sonnet', attemptId })]).json;
async function launch(w, extra) {
  const s = stub();
  const out = await NO_CLI(async () => {
    try {
      const r = await startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'x', role: 'Builder', wait: true, resolveAdapterImpl: noopPreflight, spawnImpl: s.spawnImpl, ...extra });
      await r.completion; return { ok: true };
    } catch (error) { return { ok: false, error }; }
  });
  return { ...out, spawns: s.spawns };
}

test('e. F8: a valid reused directive is not reused after a new current exhaustion: the fresh decision denies, zero spawns', async () => {
  const w = await effective('ma1b-e');
  const directive = builderDirective(w, 'att-e');
  assert.notEqual(directive.action, 'deny', directive.row);
  await w.exhaust('claude', 'sonnet'); await w.exhaust('codex', 'sol');
  const route = countingRoute();
  const result = await launch(w, { launchDirective: directive, attemptId: 'att-e', admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.equal(route.calls.length, 1, 'the fresh decision was read once');
  assert.match(result.error.message, /Launch denied \(WAIT_FOR_AVAILABLE_PROVIDER, P16\)/, 'the core denial is preserved');
  assert.equal(result.spawns.length, 0, 'zero spawns');
  assert.deepEqual(await runsOn(w), [], 'no run was prepared');
});

test('f. previous behavior holds: a valid reuse with no new exhaustion is still reused without a second decision', async () => {
  const w = await effective('ma1b-f');
  const directive = builderDirective(w, 'att-f');
  const route = countingRoute();
  const result = await launch(w, { launchDirective: directive, attemptId: 'att-f', admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(route.calls.length, 0, 'reused: the core was not asked again');
  assert.equal(result.spawns.length, 1);
});
