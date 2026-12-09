// The quota view (odd/tasks/runtime-stage-02.md S2): available, unknown, reserved, observed consumption and the per-task estimate stay
// apart, and unknown is never reported as available or as exhausted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendObservedWindows } from '../src/global/observability/usage-samples.js';
import { accountLedgerPath, authorityKeyPath, issueGrant } from '../src/global/team/launch-authority.js';
import { paceQuotaWindows, quotaPressure } from '../src/global/intelligence/quota-pacing.js';
import { quotaViewFromRows, readQuotaView, readReservedQuota, taskEstimate, trustedCapacity } from '../src/global/team/quota-view.js';

const MIN = 60000;
const HOUR = 3600000;
const NOW = Date.parse('2026-11-30T12:00:00Z');
const FIVE_RESET = NOW + 2 * HOUR;
const WEEK_RESET = NOW + 100 * HOUR;

async function home(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kairo-quota-view-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const trusted = (window, remainingPercent, o = {}) => ({ provider: 'codex', window, remainingPercent, resetsAt: window === '5h' ? FIVE_RESET : WEEK_RESET,
  timestamp: o.at ?? NOW - MIN, source: 'codex-app-server', kind: 'observed', observedAt: o.at ?? NOW - MIN, validUntil: (o.at ?? NOW - MIN) + 30 * MIN,
  account: { identity: 'unknown' }, ...(o.exhausted ? { exhausted: true } : {}) });
const legacy = (window, remainingPercent) => ({ provider: 'codex', window, remainingPercent, resetsAt: window === '5h' ? FIVE_RESET : WEEK_RESET, timestamp: NOW - MIN });

test('trusted live observations of both windows are available, with the observed consumption kept apart', () => {
  const view = quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 70), trusted('weekly', 16)], now: NOW });
  assert.equal(view.availability, 'available');
  assert.deepEqual(view.consumption.windows, { '5h': 30, weekly: 84 });
  assert.equal(view.consumption.history.length, 2);
  assert.deepEqual(view.reserved, { state: 'not-read' });
  assert.equal(view.reason, null);
});

test('legacy rows, a missing window or nothing at all are unknown: never available and never exhausted', () => {
  for (const rows of [[], [legacy('5h', 90), legacy('weekly', 90)], [trusted('5h', 90)], [legacy('5h', 0), legacy('weekly', 0)]]) {
    const view = quotaViewFromRows({ provider: 'codex', rows, now: NOW });
    assert.equal(view.availability, 'unknown', JSON.stringify(rows));
    assert.ok(view.reason, 'an unknown view says why');
  }
  assert.match(quotaViewFromRows({ provider: 'codex', rows: [legacy('5h', 90), legacy('weekly', 90)], now: NOW }).reason, /legacy-only/);
  // A stale trusted observation is unknown again, not available.
  assert.equal(quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 90), trusted('weekly', 90)], now: NOW + 45 * MIN }).availability, 'unknown');
});

test('a trusted denial or a trusted 0% is exhausted', () => {
  assert.equal(quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 40, { exhausted: true }), trusted('weekly', 40, { exhausted: true })], now: NOW }).availability, 'exhausted');
  assert.equal(quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 0), trusted('weekly', 50)], now: NOW }).availability, 'exhausted');
});

test('the per-task estimate is reported apart from availability, with its basis', () => {
  const view = quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 70), trusted('weekly', 16)], now: NOW });
  const estimate = taskEstimate(view, { role: 'Reviewer' });
  // Stage 02 Unit 2: without history the amount is unknown (no 40% default), and the estimate names its level.
  assert.equal(estimate.basis, 'unknown-amount');
  assert.equal(estimate.fiveHourPercent, null);
  assert.equal(estimate.withoutHistory, true);
  assert.equal(estimate.observations, 0);
  assert.deepEqual(estimate.provenance, { kind: 'estimate', level: 'none', samples: 0, tier: 'demanding' });
  assert.equal(view.availability, 'available', 'computing an estimate does not change availability');
});

test('reserved quota is read from live grants, read only, and nothing is created when no authority ledger exists', async t => {
  const dir = await home(t);
  assert.deepEqual(await readReservedQuota(dir, 'codex', { now: NOW }), { state: 'none', fiveHourPercent: 0, weeklyPercent: 0, grants: 0, unknownAmountGrants: 0 });
  assert.equal(existsSync(join(accountLedgerPath(dir), '..')), false, 'no authority directory is created');
  assert.equal(existsSync(authorityKeyPath(dir)), false, 'no authority key is created');

  await appendObservedWindows(dir, 'codex', [{ window: '5h', remainingPercent: 100, resetsAt: FIVE_RESET }, { window: 'weekly', remainingPercent: 100, resetsAt: WEEK_RESET }],
    { now: () => NOW, source: 'codex-app-server' });
  const grant = await issueGrant({ homeDir: dir, now: NOW, binding: { role: 'Builder', agent: 'kairo-builder', provider: 'codex', model: 'm-test', effort: 'medium',
    taskId: 'task-1', scope: 'task', permissions: ['read-only'], workspace: dir, strategyFingerprint: 'strategy-1' } });
  const before = await readFile(accountLedgerPath(dir), 'utf8');
  const reserved = await readReservedQuota(dir, 'codex', { now: NOW + MIN });
  assert.equal(reserved.state, 'held');
  assert.equal(reserved.grants, 1);
  // No history: an unknown-amount reservation, counted apart and holding no points (stage 02 Unit 2).
  assert.equal(grant.reservation.amount, 'unknown');
  assert.equal(reserved.fiveHourPercent, 0);
  assert.equal(reserved.unknownAmountGrants, 1);
  assert.equal(await readFile(accountLedgerPath(dir), 'utf8'), before, 'reading the reservation writes nothing');
  assert.equal(existsSync(`${accountLedgerPath(dir)}.lock`), false);
  assert.deepEqual(await readReservedQuota(dir, 'claude', { now: NOW + MIN }), { state: 'none', grants: 0, fiveHourPercent: 0, weeklyPercent: 0, unknownAmountGrants: 0 });

  const view = await readQuotaView(dir, 'codex', { now: () => NOW + MIN, includeReserved: true });
  assert.equal(view.availability, 'available');
  assert.equal(view.reserved.state, 'held');
  assert.equal((await readQuotaView(dir, 'codex', { now: () => NOW + MIN })).reserved.state, 'not-read');
});

test('trustedCapacity fills a snapshot that says unknown and keeps a newer snapshot and an unknown view unchanged', () => {
  const view = quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 70), trusted('weekly', 16)], now: NOW });
  const filled = trustedCapacity({ codex: { quotaRemainingPercent: null } }, { codex: view }, { now: NOW, generatedAt: NOW - 5 * MIN });
  assert.deepEqual(filled.codex.quotaWindows.map(w => [w.kind, w.remainingPercent]), [['5h', 70], ['weekly', 16]]);
  assert.equal(filled.codex.quotaRemainingPercent, 16);
  assert.equal(filled.codex.quotaSource, 'trusted-observation');

  const snapshot = { codex: { quotaRemainingPercent: 60, quotaWindows: [{ kind: '5h', remainingPercent: 60, resetsAtIso: new Date(FIVE_RESET).toISOString() },
    { kind: 'weekly', remainingPercent: 60, resetsAtIso: new Date(WEEK_RESET).toISOString() }] } };
  assert.deepEqual(trustedCapacity(snapshot, { codex: view }, { now: NOW, generatedAt: NOW }), snapshot, 'a snapshot newer than the observation stands');
  assert.equal(trustedCapacity(snapshot, { codex: view }, { now: NOW, generatedAt: NOW - 5 * MIN }).codex.quotaRemainingPercent, 16, 'a newer trusted observation wins');
  const unknown = quotaViewFromRows({ provider: 'codex', rows: [legacy('5h', 1), legacy('weekly', 1)], now: NOW });
  assert.deepEqual(trustedCapacity(snapshot, { codex: unknown }, { now: NOW, generatedAt: NOW - 5 * MIN }), snapshot, 'unknown never replaces a snapshot');
  assert.deepEqual(trustedCapacity({ codex: {} }, { codex: unknown }, { now: NOW }), { codex: {} }, 'unknown is never turned into available or exhausted');

  const denied = quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 40, { exhausted: true }), trusted('weekly', 40, { exhausted: true })], now: NOW });
  const exhausted = trustedCapacity({ codex: {} }, { codex: denied }, { now: NOW }).codex;
  assert.equal(exhausted.quotaRemainingPercent, 0);
  assert.equal(exhausted.exhaustion.expiresAt, WEEK_RESET);
});

test('F2: trustedCapacity keeps a fresh 5h window\'s pressure when its weekly sibling is stale, never treating the stale window as available', () => {
  const view = quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 20), trusted('weekly', 88, { at: NOW - 40 * MIN })], now: NOW });
  assert.equal(view.availability, 'unknown');
  const partial = trustedCapacity({}, { codex: view }, { now: NOW }).codex;
  assert.deepEqual(partial.quotaWindows.map(w => [w.kind, w.remainingPercent]), [['5h', 20]]);
  assert.equal(partial.quotaRemainingPercent, null, 'no known remaining percent: the provider is never ranked as known-healthy quota');
  assert.deepEqual(partial.unknownWindows.map(w => w.window), ['weekly']);
  // A snapshot newer than the partial view's observations stands as it was.
  const snapshot = { codex: { quotaRemainingPercent: 60, quotaWindows: [{ kind: '5h', remainingPercent: 60 }, { kind: 'weekly', remainingPercent: 60 }] } };
  assert.deepEqual(trustedCapacity(snapshot, { codex: view }, { now: NOW, generatedAt: NOW }), snapshot);
});

// Correction (2026-12-07, second recheck of F2): the earlier pin here kept the cached snapshot whenever it held both windows, even when the
// partial view held a NEWER observed window, so a cached 60% hid a fresh 20% 5h window. Per-window freshness replaces that precedence.
test('F2: a fresh observed window of a partial view replaces the same snapshot window; the stale sibling keeps the snapshot row and is never known-healthy', () => {
  const view = quotaViewFromRows({ provider: 'codex', rows: [trusted('5h', 20), trusted('weekly', 88, { at: NOW - 40 * MIN })], now: NOW });
  const paced = paceQuotaWindows({ windows: [{ name: '5h', remainingPercent: 60, resetsAt: FIVE_RESET / 1000, windowDurationMins: 300 },
    { name: 'weekly', remainingPercent: 60, resetsAt: WEEK_RESET / 1000, windowDurationMins: 10080 }] }, NOW);
  const snapshot = { codex: { quotaRemainingPercent: 60, quotaWindows: paced } };
  const merged = trustedCapacity(snapshot, { codex: view }, { now: NOW, generatedAt: NOW - 5 * MIN }).codex;
  assert.deepEqual(merged.quotaWindows.map(w => [w.kind, w.remainingPercent]), [['5h', 20], ['weekly', 60]]);
  assert.equal(merged.quotaRemainingPercent, null, 'a stale sibling in the merged set: never known-healthy');
  assert.deepEqual(merged.unknownWindows.map(w => w.window), ['weekly']);
  assert.ok(quotaPressure(merged, { now: NOW }).pressure > quotaPressure(snapshot.codex, { now: NOW }).pressure, 'the fresh 20% 5h window produces pressure the cached 60% hid');
  // Neither window fresher than the snapshot: the snapshot stands untouched.
  assert.deepEqual(trustedCapacity(snapshot, { codex: view }, { now: NOW, generatedAt: NOW }), snapshot);
});
