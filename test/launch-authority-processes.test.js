// Real child processes against one shared HOME: the account ledger lock and the single-row grant must hold across processes, not just promises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendObservedWindows } from '../src/global/observability/usage-samples.js';
import { consumeGrant, issueGrant, readAuthorityState } from '../src/global/team/launch-authority.js';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'launch-authority-worker.js');
const MIN = 60000;
const HOUR = 3600000;
const NOW = Date.parse('2026-10-22T12:00:00Z');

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
  await observe(home);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    run({ op: 'issue', homeDir: home, now: NOW, binding: bind(i % 2 ? a : b, { taskId: `task-${i}` }) })));
  assert.equal(results.filter(r => r.ok).length, 3, JSON.stringify(results));
  assert.ok(results.filter(r => !r.ok).every(r => r.code === 'admit_rejected'), JSON.stringify(results));
  const state = await readAuthorityState({ homeDir: home, now: NOW });
  const reserved = state.grants.filter(g => g.holds).reduce((sum, g) => sum + g.reservation.fiveHourPercent, 0);
  assert.equal(reserved, 90);
  assert.ok(reserved <= 100);
  assert.equal(state.invalidRows, 0);
});

test('2 (processes) many small grants of one project across processes fill the budget exactly', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home);
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    run({ op: 'issue', homeDir: home, now: NOW, binding: bind(ws, { role: 'Explorer', taskId: `task-${i}` }) })));
  assert.equal(results.filter(r => r.ok).length, 10, JSON.stringify(results));
  const state = await readAuthorityState({ homeDir: home, now: NOW });
  assert.equal(state.grants.filter(g => g.holds).reduce((sum, g) => sum + g.reservation.fiveHourPercent, 0), 100);
});

test('3 (processes) six processes consume the SAME grant: exactly one wins', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    run({ op: 'consume', homeDir: home, now: NOW + MIN, grantId, request: bind(ws), executionId: `exec-0000000${i}` })));
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
  assert.ok(results.filter(r => !r.ok).every(r => r.code === 'grant_consumed'), JSON.stringify(results));
  const [grant] = (await readAuthorityState({ homeDir: home, now: NOW + MIN })).grants;
  assert.equal(grant.state, 'consumed');
});

test('5 (processes) concurrent reconcile of an interrupted consume releases the reservation exactly once', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  const { activeUntil } = await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN });
  const results = await Promise.all(Array.from({ length: 5 }, () => run({ op: 'reconcile', homeDir: home, now: activeUntil + MIN, launch: false })));
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  const { grants } = await readAuthorityState({ homeDir: home, now: activeUntil + MIN });
  assert.equal(grants[0].state, 'released');
  assert.equal(grants[0].releaseReason, 'no-launch');
});

test('7 (processes) settle from many processes closes the reservation exactly once', async t => {
  const home = await tmp(t, 'kairo-authority-home-'), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN });
  const results = await Promise.all(Array.from({ length: 5 }, () => run({ op: 'settle', homeDir: home, now: NOW + 5 * MIN, grantId, outcome: { status: 'completed' } })));
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.equal(results.filter(r => !r.replayed).length, 1);
});
