// Real child processes against one shared HOME: the account ledger lock and the single-row grant must hold across processes, not just promises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendObservedWindows, usageSamplesPath } from '../src/global/observability/usage-samples.js';
import { appendLaunchRecord } from '../src/global/team/launch-ledger.js';
import { consumeGrant, issueGrant, readAuthorityState } from '../src/global/team/launch-authority.js';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'launch-authority-worker.js');
const MIN = 60000;
const HOUR = 3600000;
// Real time: the lock clock is always real, and the logical clock is realistic too (the workers do not receive a fake one).
const NOW = Date.now();

async function tmp(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function observe(home, five = 100) {
  await appendObservedWindows(home, 'codex', [
    { window: '5h', remainingPercent: five, resetsAt: NOW + 2 * HOUR },
    { window: 'weekly', remainingPercent: 100, resetsAt: NOW + 100 * HOUR },
  ], { now: () => NOW, source: 'codex-app-server' });
}
/** Real task-cost history (stage 02 Unit 2): three isolated launches of `role` in `ws`, `points` apart, so the authority estimates `points`
 * (model-tier level). Attributable rows without observedAt: they never prove availability. */
async function seedHistory(home, ws, { role = 'Builder', points = 30, at = NOW } = {}) {
  const rows = [];
  for (const start of [at - 12 * HOUR, at - 9 * HOUR, at - 6 * HOUR]) {
    for (const [offset, remaining] of [[-MIN, 100], [MIN, 100 - points]]) {
      rows.push({ provider: 'codex', window: '5h', remainingPercent: remaining, resetsAt: start + 2 * HOUR, timestamp: start + offset, source: 'codex-app-server' });
    }
    await appendLaunchRecord(home, ws, { role, agent: 'kairo-history', adapterId: 'codex', modelId: 'gpt-test' }, { now: () => start });
  }
  const path = usageSamplesPath(home, 'codex');
  await mkdir(join(path, '..'), { recursive: true });
  await appendFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}
const bind = (workspace, o = {}) => ({
  role: 'Builder', agent: 'kairo-builder', provider: 'codex', model: 'gpt-test', effort: 'medium', taskId: 'task-1',
  scope: 'task', permissions: ['read-only'], workspace, strategyFingerprint: 'strategy-1', ...o,
});
function run(operation) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, JSON.stringify(operation)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      try { resolve(JSON.parse(out.trim().split('\n').at(-1))); }
      catch { reject(new Error(`worker exited ${code} without a result: ${err.slice(0, 300)}`)); }
    });
  });
}

test('1 (processes) eight processes of two projects compete for one budget: exactly three fit, total reserved never exceeds it', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), a = await tmp(t, 'kairo-authority-a-'), b = await tmp(t, 'kairo-authority-b-');
  await seedHistory(home, a);
  await seedHistory(home, b);
  await observe(home);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    run({ op: 'issue', homeDir: home, binding: bind(i % 2 ? a : b, { taskId: `task-${i}` }) })));
  assert.equal(results.filter(r => r.ok).length, 3, JSON.stringify(results));
  assert.ok(results.filter(r => !r.ok).every(r => r.code === 'admit_rejected'), JSON.stringify(results));
  const state = await readAuthorityState({ homeDir: home, now: Date.now() });
  const reserved = state.grants.reduce((sum, g) => sum + g.held.fiveHourPercent, 0);
  assert.equal(reserved, 90);
  assert.ok(reserved <= 100);
  assert.equal(state.invalidRows, 0);
});

test('2 (processes) many small grants of one project across processes fill the budget exactly', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(home, ws, { role: 'Explorer', points: 10 });
  await observe(home);
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    run({ op: 'issue', homeDir: home, binding: bind(ws, { role: 'Explorer', taskId: `task-${i}` }) })));
  assert.equal(results.filter(r => r.ok).length, 10, JSON.stringify(results));
  const state = await readAuthorityState({ homeDir: home, now: Date.now() });
  assert.equal(state.grants.reduce((sum, g) => sum + g.held.fiveHourPercent, 0), 100);
});

test('3 (processes) six processes consume the SAME grant: exactly one wins', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws) });
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    run({ op: 'consume', homeDir: home, grantId, request: bind(ws), executionId: `exec-0000000${i}` })));
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
  assert.ok(results.filter(r => !r.ok).every(r => r.code === 'grant_consumed'), JSON.stringify(results));
  const [grant] = (await readAuthorityState({ homeDir: home, now: Date.now() })).grants;
  assert.equal(grant.state, 'consumed');
});

test('5 (processes) concurrent reconcile of an interrupted consume releases the reservation exactly once, with a slow lookup outside the lock', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws) });
  const { activeUntil } = await consumeGrant({ homeDir: home, grantId, request: bind(ws) });
  const late = activeUntil + MIN;
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => run({ op: 'reconcile', homeDir: home, now: late, launch: false, delayMs: i * 150 })));
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.equal(results.reduce((sum, r) => sum + r.released, 0), 1, 'released exactly once across five processes');
  const { grants } = await readAuthorityState({ homeDir: home, now: late });
  assert.equal(grants[0].state, 'released');
  assert.equal(grants[0].releaseReason, 'no-launch');
});

test('4 (processes) a slow launch-row lookup in one process never blocks the others, and a grant settled meanwhile is not released', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(home, ws);
  await observe(home);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws) });
  const { activeUntil } = await consumeGrant({ homeDir: home, grantId, request: bind(ws) });
  const late = activeUntil + MIN;
  await appendObservedWindows(home, 'codex', [{ window: '5h', remainingPercent: 100, resetsAt: NOW + 2 * HOUR }, { window: 'weekly', remainingPercent: 100, resetsAt: NOW + 100 * HOUR }],
    { now: () => late, source: 'codex-app-server' });
  const slow = run({ op: 'reconcile', homeDir: home, now: late, launch: false, delayMs: 2500 });
  await new Promise(resolve => setTimeout(resolve, 400)); // the slow process is now waiting on its lookup, holding no lock
  const issued = await run({ op: 'issue', homeDir: home, now: late, binding: bind(ws, { taskId: 'meanwhile' }) });
  const settledResult = await run({ op: 'settle', homeDir: home, now: late, grantId, outcome: { status: 'completed' } });
  assert.ok(issued.ok && settledResult.ok, JSON.stringify([issued, settledResult]));
  const slowResult = await slow;
  assert.ok(issued.finishedAt < slowResult.finishedAt && settledResult.finishedAt < slowResult.finishedAt, 'the others finished while the lookup was still pending');
  assert.equal(slowResult.released, 0);
  assert.equal((await readAuthorityState({ homeDir: home, now: late })).grants.find(g => g.grantId === grantId).state, 'settled');
});

test('7 (processes) settle from many processes closes the run exactly once', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws) });
  await consumeGrant({ homeDir: home, grantId, request: bind(ws) });
  const results = await Promise.all(Array.from({ length: 5 }, () => run({ op: 'settle', homeDir: home, grantId, outcome: { status: 'completed' } })));
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.equal(results.filter(r => !r.replayed).length, 1);
});

test('U2 rule 3 (processes) six processes issue unknown-amount grants on one provider: exactly one is granted, the others wait with the reason', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), a = await tmp(t, 'kairo-authority-a-'), b = await tmp(t, 'kairo-authority-b-');
  await observe(home); // no task-cost history anywhere: every issue is an unknown amount
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    run({ op: 'issue', homeDir: home, binding: bind(i % 2 ? a : b, { taskId: `unknown-${i}` }) })));
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
  const refused = results.filter(r => !r.ok);
  assert.ok(refused.every(r => r.code === 'unknown_amount_open' && /at most one unknown-amount reservation per provider/.test(r.message)), JSON.stringify(refused));
  const state = await readAuthorityState({ homeDir: home, now: Date.now() });
  assert.equal(state.grants.length, 1);
  assert.deepEqual([state.grants[0].amount, state.grants[0].unknownAmountOpen, state.grants[0].reservation.fiveHourPercent], ['unknown', true, null]);
  assert.equal(state.invalidRows, 0);
});
