import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile, appendFile, stat, symlink, realpath, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  issueGrant, consumeGrant, settleGrant, revokeGrant, reconcile, releaseExpired, readAuthorityState, recoverAuthority, admitAgainstHolds,
  accountLedgerPath, authorityKeyPath, AuthorityError,
  DEFAULT_GRANT_TTL_MS, DEFAULT_MAX_RUN_MS, DEFAULT_MAX_POST_SETTLE_HOLD_MS, DEFAULT_SETTLE_LAG_MS,
} from '../src/global/team/launch-authority.js';
import {
  withLedgerTransaction, appendLaunchRecord, appendOutcomeRecord, launchLedgerPath, readLaunchLedger, readOutcomeRecords,
  readRunningLaunches, readModelDistribution, readExhaustionMarkers, readTaskOccupancy,
} from '../src/global/team/launch-ledger.js';
import { appendObservedWindows, usageSamplesPath } from '../src/global/observability/usage-samples.js';
import { estimateTaskCost } from '../src/global/intelligence/task-admission.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { admit } from '../src/global/intelligence/task-admission.js';
import { harnessHomePaths } from '../src/global/paths.js';

const MIN = 60000;
const HOUR = 3600000;
const NOW = Date.parse('2026-10-22T12:00:00Z');
const FIVE_RESET = NOW + 2 * HOUR;
const WEEK_RESET = NOW + 100 * HOUR;
const SOURCE = { codex: 'codex-app-server', claude: 'claude-statusline' };

async function tmp(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const homeFor = t => tmp(t, 'kairo-authority-home-');

/** Trusted observed windows for one provider, written through the real store. */
async function observe(home, provider, o = {}) {
  const at = o.at ?? NOW;
  return appendObservedWindows(home, provider, [
    { window: '5h', remainingPercent: o.five ?? 100, resetsAt: o.fiveResetsAt ?? FIVE_RESET, exhausted: o.exhausted },
    { window: 'weekly', remainingPercent: o.weekly ?? 100, resetsAt: o.weeklyResetsAt ?? WEEK_RESET, exhausted: o.exhausted },
  ], { now: () => at, source: SOURCE[provider], accountIdentifier: o.account });
}
const bind = (workspace, o = {}) => ({
  role: 'Builder', agent: 'kairo-builder', provider: 'codex', model: 'gpt-test', effort: 'medium', taskId: 'task-1',
  scope: 'task', permissions: ['read-only'], workspace, strategyFingerprint: 'strategy-1', ...o,
});
async function ledgerRows(home) {
  const text = await readFile(accountLedgerPath(home), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}
const reservedTotal = async (home, now, budgetKey = 'codex') =>
  (await readAuthorityState({ homeDir: home, now })).grants.filter(g => g.reservation.budgetKey === budgetKey)
    .reduce((sum, g) => sum + g.held.fiveHourPercent, 0);
const weeklyTotal = async (home, now, budgetKey = 'codex') =>
  (await readAuthorityState({ homeDir: home, now })).grants.filter(g => g.reservation.budgetKey === budgetKey)
    .reduce((sum, g) => sum + g.held.weeklyPercent, 0);
const settled = results => ({ ok: results.filter(r => r.status === 'fulfilled'), refused: results.filter(r => r.status === 'rejected') });
/**
 * Real task-cost history (stage 02 Unit 2): three isolated launches of `model` as `role` in project `ws`, each with a clean before/after
 * five-hour pair `points` apart in an earlier window instance, written through the real launch ledger and the sample store. The authority
 * then estimates `points` at the model-tier level. With `weeklyRatio` (default 100) the same readings carry the weekly window, so the
 * observed weekly/5h ratio is `weeklyRatio` weekly points per full five-hour window; `weeklyRatio: null` records no weekly readings (no
 * observed ratio). The rows are attributable and carry no observedAt, so they never prove availability.
 */
// The registered, attributable probe sources; rows without observedAt never prove availability.
const HISTORY_SOURCE = { codex: 'codex-app-server', claude: 'claude-usage' };
async function seedHistory(home, ws, { provider = 'codex', model = 'gpt-test', role = 'Builder', points = 30, at = NOW, weeklyRatio = 100 } = {}) {
  const rows = [];
  let weekly = 100;
  for (const start of [at - 12 * HOUR, at - 9 * HOUR, at - 6 * HOUR]) {
    for (const [offset, remaining] of [[-MIN, 100], [MIN, 100 - points]]) {
      rows.push({ provider, window: '5h', remainingPercent: remaining, resetsAt: start + 2 * HOUR, timestamp: start + offset, source: HISTORY_SOURCE[provider] });
      if (weeklyRatio) {
        if (offset > 0) weekly -= points * weeklyRatio / 100;
        rows.push({ provider, window: 'weekly', remainingPercent: Math.max(0, weekly), resetsAt: at + 50 * HOUR, timestamp: start + offset, source: HISTORY_SOURCE[provider] });
      }
    }
    await appendLaunchRecord(home, ws, { role, agent: 'kairo-history', adapterId: provider, modelId: model }, { now: () => start });
  }
  const path = usageSamplesPath(home, provider);
  await mkdir(join(path, '..'), { recursive: true });
  await appendFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}
async function fixture(t, observed = {}, { history = true } = {}) {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  if (history) await seedHistory(home, ws);
  await observe(home, 'codex', observed);
  return { home, ws };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// D1: the shared transactional primitive and the account ledger location.

test('D1 accountLedgerPath is one account-scope file beside the project ledgers, never inside one', async t => {
  const home = await homeFor(t);
  assert.equal(accountLedgerPath(home), join(harnessHomePaths(home).sessionsDir, '_account', 'authority-ledger.jsonl'));
  assert.notEqual(accountLedgerPath(home), launchLedgerPath(home, home));
});

test('D1 withLedgerTransaction writes every row in one write, closes a torn tail and releases the lock', async t => {
  const home = await homeFor(t), path = join(home, 'tx', 'ledger.jsonl');
  await mkdir(join(home, 'tx'), { recursive: true });
  await writeFile(path, '{"a":1}\n{"torn":');
  const writes = [];
  const seen = await withLedgerTransaction(path, async rows => {
    assert.deepEqual(rows, [{ a: 1 }]);
    return { append: [{ b: 2 }, { c: 3 }], result: 'done' };
  }, { fsOps: { open: async (p, flags) => {
    const handle = await open(p, flags);
    return { write: async data => { writes.push(data); return handle.write(data); }, sync: () => handle.sync(), truncate: n => handle.truncate(n), close: () => handle.close() };
  } } });
  assert.equal(seen, 'done');
  assert.equal(writes.length, 1, 'one write call for the whole transaction');
  assert.equal(await readFile(path, 'utf8'), '{"a":1}\n{"torn":\n{"b":2}\n{"c":3}\n');
  await assert.rejects(stat(path + '.lock'), { code: 'ENOENT' });
});

test('D1 withLedgerTransaction serializes concurrent transactions and appends nothing when the callback throws', async t => {
  const home = await homeFor(t), path = join(home, 'tx2', 'ledger.jsonl');
  await Promise.all(Array.from({ length: 12 }, (_, i) => withLedgerTransaction(path, async rows => ({ append: [{ n: rows.length, i }] }))));
  const counts = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line).n);
  assert.deepEqual(counts, Array.from({ length: 12 }, (_, i) => i), 'each transaction saw every earlier row');
  await assert.rejects(withLedgerTransaction(path, async () => { throw new Error('boom'); }), /boom/);
  assert.equal((await readFile(path, 'utf8')).split('\n').filter(Boolean).length, 12);
  await assert.rejects(stat(path + '.lock'), { code: 'ENOENT' });
});

test('D1 the account ledger rows are invisible to every reader of the project ledger', async t => {
  const { home, ws } = await fixture(t);
  const grant = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await consumeGrant({ homeDir: home, grantId: grant.grantId, request: bind(ws), now: NOW + MIN });
  const project = await tmp(t, 'kairo-authority-proj-');
  const path = launchLedgerPath(home, project);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, await readFile(accountLedgerPath(home), 'utf8'));
  assert.deepEqual(await readLaunchLedger(home, project, 'Builder'), []);
  assert.deepEqual(await readOutcomeRecords(home, project), []);
  assert.deepEqual(await readRunningLaunches(home, project, { now: () => NOW }), { running: [], abandoned: [] });
  assert.deepEqual(await readModelDistribution(home, project, { now: () => NOW }), { today: [], last7Days: [] });
  assert.deepEqual(await readExhaustionMarkers(home, project, { now: () => NOW }), {});
  assert.deepEqual(await readTaskOccupancy(home, project, 'task-1', { now: () => NOW }), []);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 16: appendLedgerRecord stays byte-identical.

test('16 appendLedgerRecord output is byte-identical to the pre-change base (launch, outcome, torn tail)', async t => {
  const home = await homeFor(t), root = await tmp(t, 'kairo-authority-root-');
  const now = () => Date.parse('2026-10-22T12:00:00Z');
  await appendLaunchRecord(home, root, { role: 'Builder', agent: 'kairo-builder', adapterId: 'claude', modelId: 'm1', executionId: 'exec-00000001', taskId: undefined }, { now });
  await appendOutcomeRecord(home, root, { role: 'Builder', agent: 'kairo-builder', adapterId: 'claude', modelId: 'm1', status: 'completed', executionId: 'exec-00000001' }, { now });
  const path = launchLedgerPath(home, root);
  await writeFile(path, (await readFile(path, 'utf8')) + '{"torn":');
  await appendLaunchRecord(home, root, { role: 'Builder', agent: 'kairo-builder', adapterId: 'codex', modelId: 'm2', executionId: 'exec-00000002' }, { now });
  // Captured by running the same script against the base commit 24c2aa00c before launch-ledger.js was edited.
  const expected = '{"at":"2026-10-22T12:00:00.000Z","role":"Builder","agent":"kairo-builder","adapterId":"claude","modelId":"m1","source":"launch","taskId":null,"taskIdStatus":"absent","executionId":"exec-00000001"}\n'
    + '{"at":"2026-10-22T12:00:00.000Z","role":"Builder","agent":"kairo-builder","adapterId":"claude","modelId":"m1","source":"outcome","taskId":null,"taskIdStatus":"absent","executionId":"exec-00000001","status":"completed"}\n'
    + '{"torn":\n'
    + '{"at":"2026-10-22T12:00:00.000Z","role":"Builder","agent":"kairo-builder","adapterId":"codex","modelId":"m2","source":"launch","taskId":null,"taskIdStatus":"absent","executionId":"exec-00000002"}\n';
  assert.equal(await readFile(path, 'utf8'), expected);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 17: thresholds untouched.

test('17 thresholds (stage 02 Unit 2): no constant remains; a grant reserves the observed-history estimate of its role tier', async t => {
  for (const role of ['Explorer', 'Builder', 'Architect']) assert.equal(estimateTaskCost({ role }).defaultCost.fiveHourPercent, null, role);
  const { home, ws } = await fixture(t);
  await seedHistory(home, ws, { role: 'Explorer', points: 10, at: NOW - HOUR });
  await seedHistory(home, ws, { role: 'Architect', points: 40, at: NOW - 2 * HOUR });
  const reserved = {};
  for (const role of ['Explorer', 'Builder', 'Architect']) {
    const grant = await issueGrant({ homeDir: home, binding: bind(ws, { role, taskId: `task-${role}` }), now: NOW });
    reserved[role] = [grant.reservation.fiveHourPercent, grant.reservation.costBasis, grant.reservation.estimate.level, grant.reservation.estimate.samples];
  }
  assert.deepEqual(reserved, { Explorer: [10, 'estimate', 'model-tier', 3], Builder: [30, 'estimate', 'model-tier', 3], Architect: [40, 'estimate', 'model-tier', 3] });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// D2/D3: shape of a grant and its binding.

test('D2/D3 a grant is ONE sealed row that carries its reservation, binding, workspace and evidence', async t => {
  const { home, ws } = await fixture(t);
  const grant = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  const rows = await ledgerRows(home);
  assert.equal(rows.length, 1, 'grant and reservation are one atomic row (invariant 4)');
  const [row] = rows;
  assert.equal(row.source, 'grant');
  assert.equal(row.grantId, grant.grantId);
  assert.equal(row.expiresAt - row.issuedAt, DEFAULT_GRANT_TTL_MS);
  assert.equal(DEFAULT_GRANT_TTL_MS, 5 * MIN);
  for (const [k, v] of Object.entries({ role: 'Builder', agent: 'kairo-builder', provider: 'codex', model: 'gpt-test', effort: 'medium',
    taskId: 'task-1', scope: 'task', strategyFingerprint: 'strategy-1' })) assert.equal(row[k], v, k);
  assert.deepEqual(row.permissions, ['read-only']);
  assert.equal(row.workspace, await realpath(ws));
  assert.equal(row.workspaceKey, projectKeyForPath(ws));
  assert.deepEqual({ provider: row.reservation.provider, budgetKey: row.reservation.budgetKey, fiveHourPercent: row.reservation.fiveHourPercent,
    weeklyPercentPerBurst: row.reservation.weeklyPercentPerBurst, fiveHourResetsAt: row.reservation.fiveHourResetsAt, observedAt: row.reservation.observedAt },
  { provider: 'codex', budgetKey: 'codex', fiveHourPercent: 30, weeklyPercentPerBurst: 100, fiveHourResetsAt: FIVE_RESET, observedAt: NOW });
  // Stage 02 Unit 2: the cost is an estimate from the seeded history, with its provenance; the weekly ratio is the observed one.
  assert.deepEqual([row.reservation.amount, row.reservation.costBasis, row.reservation.estimate], ['estimated', 'estimate', { level: 'model-tier', samples: 3 }]);
  assert.equal(row.evidence.fiveHour.source, 'codex-app-server');
  assert.match(row.mac, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(row), /secret|token|password/i);
});

test('D3 the HMAC key is created once with mode 0600 and a forged flag or edited row never validates', async t => {
  const { home, ws } = await fixture(t);
  await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  const key = await readFile(authorityKeyPath(home), 'utf8');
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal((await stat(authorityKeyPath(home))).mode & 0o777, 0o600);
  await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: NOW });
  assert.equal(await readFile(authorityKeyPath(home), 'utf8'), key, 'a second use never rotates the key');
});

test('D4 an incomplete binding is refused with the missing fields, before any quota read', async t => {
  const { home, ws } = await fixture(t);
  for (const field of ['role', 'agent', 'provider', 'model', 'taskId', 'scope', 'permissions', 'workspace', 'strategyFingerprint']) {
    const binding = bind(ws); delete binding[field];
    await assert.rejects(issueGrant({ homeDir: home, binding, now: NOW }), error => error instanceof AuthorityError && error.code === 'binding_incomplete' && error.fields.includes(field), field);
  }
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { permissions: [] }), now: NOW }), { code: 'binding_incomplete' });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(join(ws, 'does-not-exist')), now: NOW }), { code: 'binding_incomplete' });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ttlMs: 0 }), { code: 'ttl_invalid' });
  assert.deepEqual(await ledgerRows(home), []);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 1 and 2: competition for one budget.

test('1 two projects compete for one budget (Promise.all): exactly the grants that fit are issued, the rest refused', async t => {
  const home = await homeFor(t), projectA = await tmp(t, 'kairo-authority-a-'), projectB = await tmp(t, 'kairo-authority-b-');
  await seedHistory(home, projectA);
  await seedHistory(home, projectB);
  await observe(home, 'codex');
  const attempts = Array.from({ length: 8 }, (_, i) => issueGrant({ homeDir: home, binding: bind(i % 2 ? projectA : projectB, { taskId: `task-${i}` }), now: NOW }));
  const { ok, refused } = settled(await Promise.allSettled(attempts));
  assert.equal(ok.length, 3, '30 + 30 + 30 fits in 100, the fourth does not');
  assert.equal(refused.length, 5);
  assert.ok(refused.every(r => r.reason.code === 'admit_rejected'));
  assert.equal(await reservedTotal(home, NOW), 90);
  const owners = new Set((await readAuthorityState({ homeDir: home, now: NOW })).grants.map(g => g.workspaceKey));
  assert.ok(owners.size >= 1);
  assert.notEqual(projectKeyForPath(projectA), projectKeyForPath(projectB));
});

test('1b a reservation belongs to the account budget, not the project: project B sees what project A reserved', async t => {
  const home = await homeFor(t), a = await tmp(t, 'kairo-authority-a-'), b = await tmp(t, 'kairo-authority-b-');
  await seedHistory(home, a);
  await seedHistory(home, b);
  await observe(home, 'codex', { five: 40 });
  await issueGrant({ homeDir: home, binding: bind(a), now: NOW });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(b, { taskId: 'task-b' }), now: NOW }), { code: 'admit_rejected' });
});

test('2 many grants of one project issued concurrently: exactly the grants that fit, total reserved within the budget', async t => {
  const { home, ws } = await fixture(t);
  await seedHistory(home, ws, { role: 'Explorer', points: 10, at: NOW - HOUR });
  const results = await Promise.allSettled(Array.from({ length: 15 }, (_, i) =>
    issueGrant({ homeDir: home, binding: bind(ws, { role: 'Explorer', taskId: `task-${i}` }), now: NOW })));
  const { ok, refused } = settled(results);
  assert.equal(ok.length, 10);
  assert.equal(refused.length, 5);
  assert.equal(await reservedTotal(home, NOW), 100);
  assert.equal(new Set(ok.map(r => r.value.grantId)).size, 10);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 3: single use.

test('3 concurrent consume of the SAME grant: exactly one wins', async t => {
  const { home, ws } = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) =>
    consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN, executionId: `exec-0000000${i}` })));
  const { ok, refused } = settled(results);
  assert.equal(ok.length, 1);
  assert.ok(refused.every(r => r.reason.code === 'grant_consumed'));
  const rows = await ledgerRows(home);
  assert.equal(rows.filter(r => r.source === 'consume').length, 1);
  assert.equal(rows.filter(r => r.source === 'violation' && r.code === 'double_consume').length, 7);
  const consumed = ok[0].value;
  assert.equal(consumed.activeUntil - consumed.consumedAt, DEFAULT_MAX_RUN_MS);
  assert.equal(DEFAULT_MAX_RUN_MS, 35 * MIN);
});

test('D5 consume appends one consume row, keeps the reservation held and a sequential second consume is refused', async t => {
  const { home, ws } = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  const done = await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN, executionId: 'exec-00000001' });
  assert.equal(done.executionId, 'exec-00000001');
  const state = await readAuthorityState({ homeDir: home, now: NOW + MIN });
  assert.equal(state.grants[0].state, 'consumed');
  assert.equal(state.grants[0].holds, true);
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + 2 * MIN }), { code: 'grant_consumed' });
  await assert.rejects(consumeGrant({ homeDir: home, grantId: 'unknown-grant', request: bind(ws), now: NOW }), { code: 'grant_not_found' });
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + 3 * MIN, executionId: 'bad id' }), { code: 'execution_id_invalid' });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 4: interruption between reservation and issue.

test('4 grant and reservation are one row: a failed write leaves no valid partial grant and no phantom reservation', async t => {
  const { home, ws } = await fixture(t);
  const failingOpen = ({ tear = false, syncFails = false, rollbackFails = false }) => async (path, flags) => {
    const handle = await open(path, flags);
    return {
      write: async data => {
        if (tear) { await handle.write(data.slice(0, Math.floor(data.length / 2))); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
        return handle.write(data);
      },
      sync: async () => { if (syncFails) throw Object.assign(new Error('fsync failed'), { code: 'EIO' }); return handle.sync(); },
      truncate: async n => { if (rollbackFails) throw new Error('truncate failed'); return handle.truncate(n); },
      close: () => handle.close(),
    };
  };
  // (a) a torn write that cannot even be rolled back leaves only an unreadable tail.
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ledgerDeps: { fsOps: { open: failingOpen({ tear: true, rollbackFails: true }) } } }), /disk full/);
  assert.equal((await readAuthorityState({ homeDir: home, now: NOW })).grants.length, 0);
  assert.equal(await reservedTotal(home, NOW), 0);
  // The next transaction closes the torn tail; every grant that fits is still issuable (no phantom reservation took budget).
  const next = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { taskId: `task-${i}` }), now: NOW })));
  assert.equal(settled(next).ok.length, 3);
  // (b) a failed fsync is rolled back: the row is not left behind.
  const home2 = await homeFor(t);
  await observe(home2, 'codex');
  await assert.rejects(issueGrant({ homeDir: home2, binding: bind(ws), now: NOW, ledgerDeps: { fsOps: { open: failingOpen({ syncFails: true }) } } }), /fsync failed/);
  assert.deepEqual(await ledgerRows(home2), []);
  // (c) fsync failed AND the rollback failed: the row may survive, but nobody holds its id, so it only costs budget until it expires.
  const home3 = await homeFor(t);
  await seedHistory(home3, ws);
  await observe(home3, 'codex');
  await assert.rejects(issueGrant({ homeDir: home3, binding: bind(ws), now: NOW, ledgerDeps: { fsOps: { open: failingOpen({ syncFails: true, rollbackFails: true }) } } }), /fsync failed/);
  assert.equal(await reservedTotal(home3, NOW), 30);
  assert.equal(await reservedTotal(home3, NOW + DEFAULT_GRANT_TTL_MS + 1), 0, 'derived expiry frees it without any further write');
  const report = await releaseExpired({ homeDir: home3, now: NOW + DEFAULT_GRANT_TTL_MS + 1 });
  assert.equal(report.released.length, 1);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 5: crash after consume, before launch.

test('5 crash between consume and launch: reconcile releases the reservation, idempotently, also concurrently', async t => {
  const { home, ws } = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  const { executionId, activeUntil } = await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN });
  const asked = [];
  const hasLaunchRow = async id => { asked.push(id); return false; };
  // Before activeUntil the execution may still be starting: nothing is released and the project ledger is not even asked.
  const early = await reconcile({ homeDir: home, now: activeUntil - 1, hasLaunchRow });
  assert.deepEqual(early.released, []);
  assert.deepEqual(asked, []);
  assert.equal(await reservedTotal(home, activeUntil - 1), 30);
  const late = activeUntil + MIN;
  const reports = [await reconcile({ homeDir: home, now: late, hasLaunchRow })];
  reports.push(...await Promise.all([1, 2, 3].map(() => reconcile({ homeDir: home, now: late, hasLaunchRow }))));
  reports.push(await reconcile({ homeDir: home, now: late, hasLaunchRow }));
  assert.equal(reports.flatMap(r => r.released).length, 1, 'released exactly once across five runs');
  assert.deepEqual(reports[0].released, [{ grantId, reason: 'no-launch' }]);
  assert.ok(asked.every(id => id === executionId));
  const releases = (await ledgerRows(home)).filter(r => r.source === 'release');
  assert.equal(releases.length, 1);
  assert.equal(releases[0].reason, 'no-launch');
  assert.equal((await readAuthorityState({ homeDir: home, now: late })).grants[0].state, 'released');
  await observe(home, 'codex', { at: late });
  assert.equal(settled(await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { taskId: `again-${i}` }), now: late })))).ok.length, 3);
});

test('5b an orphaned consumed grant WITH a launch row stays held (never released by a guess), and a missing or failing lookup releases nothing', async t => {
  const { home, ws } = await fixture(t, { five: 40 });
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  const { activeUntil } = await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN });
  const late = activeUntil + MIN;
  assert.deepEqual((await reconcile({ homeDir: home, now: late, hasLaunchRow: async () => true })).released, []);
  assert.deepEqual((await reconcile({ homeDir: home, now: late })).released, []);
  assert.deepEqual((await reconcile({ homeDir: home, now: late, hasLaunchRow: async () => { throw new Error('ledger unreadable'); } })).released, []);
  const state = await readAuthorityState({ homeDir: home, now: late });
  assert.equal(state.grants[0].state, 'orphaned');
  assert.equal(state.grants[0].holds, true);
  assert.deepEqual((await reconcile({ homeDir: home, now: late, hasLaunchRow: async () => true })).orphaned, [grantId]);
  // An explicit settle arrives later: the execution did run.
  const result = await settleGrant({ homeDir: home, grantId, outcome: { status: 'completed' }, now: late + MIN });
  assert.equal(result.replayed, false);
  assert.equal((await readAuthorityState({ homeDir: home, now: late + MIN })).grants[0].state, 'settled');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 6 and 7: expiry.

test('6 expiry without execution: reservation freed, grant unusable, release is idempotent', async t => {
  const { home, ws } = await fixture(t, { five: 40 });
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: NOW + MIN }), { code: 'admit_rejected' });
  const later = NOW + DEFAULT_GRANT_TTL_MS + MIN;
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: later }), { code: 'grant_expired' });
  assert.equal(await reservedTotal(home, later), 0);
  assert.equal((await readAuthorityState({ homeDir: home, now: later })).grants[0].state, 'expired');
  await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-3' }), now: later });
  const reports = [await releaseExpired({ homeDir: home, now: later }), await releaseExpired({ homeDir: home, now: later }),
    ...await Promise.all([1, 2].map(() => reconcile({ homeDir: home, now: later })))];
  assert.equal(reports.flatMap(r => r.released).length, 1);
  assert.equal((await ledgerRows(home)).filter(r => r.source === 'release' && r.reason === 'expired').length, 1);
});

test('7 grant ttl passes DURING an active execution: reservation NOT released, a second authorization cannot take it, settle later works', async t => {
  const { home, ws } = await fixture(t, { five: 40 });
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN });
  const duringRun = NOW + 10 * MIN; // ttl (5 min) is long past, the run (35 min allowance) is not
  const state = await readAuthorityState({ homeDir: home, now: duringRun });
  assert.equal(state.grants[0].state, 'consumed');
  assert.equal(state.grants[0].holds, true);
  assert.equal((await releaseExpired({ homeDir: home, now: duringRun })).released.length, 0);
  assert.equal((await reconcile({ homeDir: home, now: duringRun, hasLaunchRow: async () => false })).released.length, 0, 'not even a "no launch" guess before activeUntil');
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: duringRun }), { code: 'admit_rejected' });
  const result = await settleGrant({ homeDir: home, grantId, outcome: { status: 'completed', durationMs: 9 * MIN }, now: duringRun + 5 * MIN });
  assert.equal(result.settle.outcome.status, 'completed');
  assert.equal((await readAuthorityState({ homeDir: home, now: duringRun + 5 * MIN })).grants[0].state, 'settled');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 8: revocation.

test('8 revoke an issued grant (budget available again) and refuse to revoke a consumed one', async t => {
  const { home, ws } = await fixture(t, { five: 40 });
  const first = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: NOW }), { code: 'admit_rejected' });
  const revoked = await revokeGrant({ homeDir: home, grantId: first.grantId, reason: 'operator changed the plan', now: NOW + MIN });
  assert.equal(revoked.replayed, false);
  assert.equal((await revokeGrant({ homeDir: home, grantId: first.grantId, reason: 'again', now: NOW + 2 * MIN })).replayed, true);
  assert.equal((await ledgerRows(home)).filter(r => r.source === 'revoke').length, 1);
  await assert.rejects(consumeGrant({ homeDir: home, grantId: first.grantId, request: bind(ws), now: NOW + 3 * MIN }), { code: 'grant_revoked' });
  const second = await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: NOW + 3 * MIN });
  await consumeGrant({ homeDir: home, grantId: second.grantId, request: bind(ws, { taskId: 'task-2' }), now: NOW + 4 * MIN });
  await assert.rejects(revokeGrant({ homeDir: home, grantId: second.grantId, reason: 'too late', now: NOW + 5 * MIN }), { code: 'grant_consumed' });
  await assert.rejects(revokeGrant({ homeDir: home, grantId: 'missing', reason: 'x', now: NOW }), { code: 'grant_not_found' });
  assert.equal((await readAuthorityState({ homeDir: home, now: NOW + 5 * MIN })).grants.find(g => g.grantId === second.grantId).holds, true);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 9: window reset.

test('9 when BOTH windows of a reservation have reset, the reservation is void', async t => {
  const { home, ws } = await fixture(t, { weeklyResetsAt: NOW + 3 * HOUR });
  const ttlMs = 4 * HOUR;
  for (let i = 0; i < 3; i++) await issueGrant({ homeDir: home, binding: bind(ws, { taskId: `old-${i}` }), now: NOW, ttlMs });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'old-3' }), now: NOW, ttlMs }), { code: 'admit_rejected' });
  const after = NOW + 3.5 * HOUR; // five-hour window ended at +2h and the weekly one at +3h; the 4h grants are not expired
  assert.equal(await reservedTotal(home, NOW + HOUR), 90);
  assert.equal(await reservedTotal(home, after), 0);
  assert.equal(await weeklyTotal(home, after), 0);
  await observe(home, 'codex', { at: after, fiveResetsAt: after + 4 * HOUR, weeklyResetsAt: after + 100 * HOUR });
  const fresh = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { taskId: `new-${i}` }), now: after })));
  assert.equal(settled(fresh).ok.length, 3, 'the whole new window is available');
  const state = await readAuthorityState({ homeDir: home, now: after });
  assert.equal(state.grants.filter(g => g.state === 'issued' && !g.holds).length, 3);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 10: untrusted observations fail closed.

test('10 unknown, legacy-only, stale and exhausted observations refuse issue, never use a default quota', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws), now: NOW }), { code: 'quota_unknown' });
  // Legacy rows: no source, prove nothing.
  const path = usageSamplesPath(home, 'codex');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, ['5h', 'weekly'].map(window => JSON.stringify({ provider: 'codex', window, remainingPercent: 100, resetsAt: window === '5h' ? FIVE_RESET : WEEK_RESET, timestamp: NOW - MIN })).join('\n') + '\n');
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws), now: NOW }), error => error.code === 'quota_unknown' && error.reason === 'legacy-only');
  // Stale: the trusted row outlived its validity.
  const staleHome = await homeFor(t);
  await observe(staleHome, 'codex');
  await assert.rejects(issueGrant({ homeDir: staleHome, binding: bind(ws), now: NOW + 31 * MIN }), { code: 'quota_stale' });
  // Exhausted.
  const exhaustedHome = await homeFor(t);
  await observe(exhaustedHome, 'codex', { exhausted: true });
  await assert.rejects(issueGrant({ homeDir: exhaustedHome, binding: bind(ws), now: NOW }), { code: 'quota_exhausted' });
  for (const dir of [home, staleHome, exhaustedHome]) assert.deepEqual((await ledgerRows(dir)).filter(r => r.source === 'grant'), []);
});

test('10b consume refuses on stale, unknown, legacy-only and exhausted quota, leaves the grant intact and its reservation held', async t => {
  const { home, ws } = await fixture(t, { five: 40 });
  const ttlMs = 2 * HOUR;
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ttlMs });
  const stale = NOW + 40 * MIN;
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: stale }), { code: 'quota_stale' });
  const intact = async (now, label) => {
    const [grant] = (await readAuthorityState({ homeDir: home, now })).grants;
    assert.equal(grant.state, 'issued', label);
    assert.equal(grant.holds, true, label);
  };
  await intact(stale, 'stale');
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: stale }), { code: 'quota_stale' });
  // Unknown: the sample store is gone.
  await rm(usageSamplesPath(home, 'codex'), { force: true });
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: stale }), { code: 'quota_unknown' });
  await intact(stale, 'unknown');
  // Legacy-only.
  const path = usageSamplesPath(home, 'codex');
  await writeFile(path, ['5h', 'weekly'].map(window => JSON.stringify({ provider: 'codex', window, remainingPercent: 100, resetsAt: window === '5h' ? FIVE_RESET : WEEK_RESET, timestamp: stale - MIN })).join('\n') + '\n');
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: stale }), { code: 'quota_unknown' });
  // Exhausted.
  await observe(home, 'codex', { at: stale, exhausted: true });
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: stale }), { code: 'quota_exhausted' });
  await intact(stale, 'exhausted');
  const codes = (await ledgerRows(home)).filter(r => r.source === 'violation').map(r => r.code);
  assert.deepEqual(codes, ['quota_stale', 'quota_unknown', 'quota_unknown', 'quota_exhausted']);
  // The grant is still good once the evidence is trusted again.
  await rm(usageSamplesPath(home, 'codex'), { force: true });
  await observe(home, 'codex', { at: stale + MIN, five: 40 });
  const done = await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: stale + MIN });
  assert.equal(done.grantId, grantId);
});

test('10c consume re-runs admit against fresh windows: a budget spent by others refuses it, the grant stays intact', async t => {
  const { home, ws } = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ttlMs: HOUR });
  await observe(home, 'codex', { at: NOW + 5 * MIN, five: 10 });
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + 5 * MIN }), { code: 'admit_rejected' });
  assert.equal((await readAuthorityState({ homeDir: home, now: NOW + 5 * MIN })).grants[0].state, 'issued');
  assert.equal((await ledgerRows(home)).filter(r => r.source === 'violation').length, 0, 'a legitimate capacity refusal is not a violation');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 11: reconciliation without double counting.

test('11 F2/F3 an ACTIVE reservation is never dropped because an observation exists: unchanged, lower or newer', async t => {
  // A fresh, UNCHANGED observation across an active run still blocks a second grant (40% covers one 30% task, not two).
  const a = await fixture(t, { five: 40 });
  const g1 = await issueGrant({ homeDir: a.home, binding: bind(a.ws), now: NOW });
  await consumeGrant({ homeDir: a.home, grantId: g1.grantId, request: bind(a.ws), now: NOW + MIN });
  await observe(a.home, 'codex', { at: NOW + 10 * MIN, five: 40 });
  await assert.rejects(issueGrant({ homeDir: a.home, binding: bind(a.ws, { taskId: 'n-1' }), now: NOW + 10 * MIN }), { code: 'admit_rejected' });
  assert.equal((await readAuthorityState({ homeDir: a.home, now: NOW + 10 * MIN })).grants[0].holds, true);
  // A LOWER observation after consume does not release it either: the observed 70 is still held 30 against (one more fits, not two).
  const b = await fixture(t);
  const h1 = await issueGrant({ homeDir: b.home, binding: bind(b.ws), now: NOW });
  await consumeGrant({ homeDir: b.home, grantId: h1.grantId, request: bind(b.ws), now: NOW + MIN });
  await observe(b.home, 'codex', { at: NOW + 5 * MIN, five: 70 });
  const afterLower = await Promise.allSettled([1, 2, 3].map(i => issueGrant({ homeDir: b.home, binding: bind(b.ws, { taskId: `n-${i}` }), now: NOW + 5 * MIN })));
  assert.equal(settled(afterLower).ok.length, 1, '70 - 30 held leaves room for one 30 only; the observation may not contain spend that is still to happen');
  // An ISSUED grant is subtracted no matter how new the observation is.
  const c = await fixture(t);
  await issueGrant({ homeDir: c.home, binding: bind(c.ws), now: NOW, ttlMs: HOUR });
  await observe(c.home, 'codex', { at: NOW + 10 * MIN, five: 70 });
  const issuedOnly = await Promise.allSettled([1, 2].map(i => issueGrant({ homeDir: c.home, binding: bind(c.ws, { taskId: `n-${i}` }), now: NOW + 10 * MIN })));
  assert.equal(settled(issuedOnly).ok.length, 1);
  // An ORPHANED grant keeps holding too, observation or not.
  const d = await fixture(t, { five: 40 });
  const k1 = await issueGrant({ homeDir: d.home, binding: bind(d.ws), now: NOW });
  const { activeUntil } = await consumeGrant({ homeDir: d.home, grantId: k1.grantId, request: bind(d.ws), now: NOW + MIN });
  await observe(d.home, 'codex', { at: activeUntil + 2 * MIN, five: 40, fiveResetsAt: FIVE_RESET + 2 * HOUR });
  const orphanState = await readAuthorityState({ homeDir: d.home, now: activeUntil + 2 * MIN });
  assert.equal(orphanState.grants[0].state, 'orphaned');
  assert.equal(orphanState.grants[0].held.weeklyPercent, 30, 'the weekly charge does not depend on a five-hour observation');
});

test('11b F2/F3 after settle the hold stays until a proven drop, the reset or the cap', async t => {
  const settleAt = NOW + 5 * MIN;
  const run = async (t, { five = 100, weekly = 100, fiveResetsAt } = {}) => {
    const f = await fixture(t, { five, weekly, fiveResetsAt });
    const g = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW });
    await consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(f.ws), now: NOW + MIN });
    await settleGrant({ homeDir: f.home, grantId: g.grantId, outcome: { status: 'completed' }, now: settleAt });
    return f;
  };
  const fits = async (f, at, n = 4) => settled(await Promise.allSettled(Array.from({ length: n }, (_, i) =>
    issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: `probe-${i}` }), now: at })))).ok.length;
  // Settle, then NO observation: the hold remains (40% covers no second 30% while 30% is held).
  const noObservation = await run(t, { five: 40 });
  await assert.rejects(issueGrant({ homeDir: noObservation.home, binding: bind(noObservation.ws, { taskId: 'next' }), now: settleAt + MIN }), { code: 'admit_rejected' });
  assert.equal(await reservedTotal(noObservation.home, settleAt + MIN), 30);
  // Settle, then a LOWER trusted observation after the settle lag: the proven drop releases the hold (70 left, two 30s fit).
  const lower = await run(t);
  await observe(lower.home, 'codex', { at: settleAt + 5 * MIN, five: 70 });
  assert.equal(await reservedTotal(lower.home, settleAt + 5 * MIN), 0);
  assert.equal(await fits(lower, settleAt + 5 * MIN), 2);
  // A smaller drop releases only that part: 85 observed (15 proven) leaves 15 held, so 70 free and two fit.
  const partial = await run(t);
  await observe(partial.home, 'codex', { at: settleAt + 5 * MIN, five: 85 });
  assert.equal(await reservedTotal(partial.home, settleAt + 5 * MIN), 15);
  // Settle, then an observation inside the settle lag proves nothing yet.
  const early = await run(t);
  await observe(early.home, 'codex', { at: settleAt + 30000, five: 70 });
  assert.equal(await reservedTotal(early.home, settleAt + 30000), 30);
  // Settle, then an EQUAL or HIGHER observation keeps the hold until the cap.
  const equal = await run(t, { five: 40 });
  await observe(equal.home, 'codex', { at: settleAt + 10 * MIN, five: 40 });
  assert.equal(await reservedTotal(equal.home, settleAt + 10 * MIN), 30);
  const higher = await run(t, { five: 40 });
  await observe(higher.home, 'codex', { at: settleAt + 10 * MIN, five: 45 });
  assert.equal(await reservedTotal(higher.home, settleAt + 10 * MIN), 30);
  assert.equal(await fits(higher, settleAt + 10 * MIN), 0);
  // ... and the cap (30 minutes by default) is the explicit bound on that residual uncertainty.
  const capped = settleAt + DEFAULT_MAX_POST_SETTLE_HOLD_MS + MIN;
  await observe(equal.home, 'codex', { at: capped, five: 40 });
  assert.equal(await reservedTotal(equal.home, capped), 0);
  assert.equal(await fits(equal, capped, 2), 1);
  // A window reset ends THAT window's part of the hold (still inside the cap); the weekly part stays.
  const reset = await run(t, { five: 40, fiveResetsAt: NOW + 10 * MIN });
  await observe(reset.home, 'codex', { at: NOW + 11 * MIN, five: 100, fiveResetsAt: NOW + 5 * HOUR });
  assert.equal(await reservedTotal(reset.home, NOW + 11 * MIN), 0);
  assert.equal(await weeklyTotal(reset.home, NOW + 11 * MIN), 30);
  // An observation of ANOTHER window instance proves nothing for this reservation.
  const other = await run(t);
  await observe(other.home, 'codex', { at: settleAt + 5 * MIN, five: 70, fiveResetsAt: FIVE_RESET + MIN });
  assert.equal(await reservedTotal(other.home, settleAt + 5 * MIN), 30);
});

test('11c F2/F3 the observed drop is one quantity: two settled grants cannot both claim it', async t => {
  const f = await fixture(t);
  const ids = [];
  for (const task of ['task-1', 'task-2']) {
    const g = await issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: task }), now: NOW });
    await consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(f.ws, { taskId: task }), now: NOW + MIN });
    ids.push(g.grantId);
  }
  for (const id of ids) await settleGrant({ homeDir: f.home, grantId: id, outcome: { status: 'completed' }, now: NOW + 5 * MIN });
  await observe(f.home, 'codex', { at: NOW + 10 * MIN, five: 70 });
  // Both baselines were 100; the observed drop is 30 in total. Two 30-point reservations are held minus 30 proven, not minus 60.
  assert.equal(await reservedTotal(f.home, NOW + 10 * MIN), 30);
  const next = await Promise.allSettled([1, 2, 3].map(i => issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: `n-${i}` }), now: NOW + 10 * MIN })));
  assert.equal(settled(next).ok.length, 1, '70 - 30 still held leaves room for one');
});

test('11d F2/F3 a clean bracketed delta shrinks the five-hour hold of its own grant, never below zero', async t => {
  const f = await fixture(t);
  const g = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW });
  await consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(f.ws), now: NOW + MIN });
  await observe(f.home, 'codex', { at: NOW + 8 * MIN, five: 70 });
  const done = await settleGrant({ homeDir: f.home, grantId: g.grantId, outcome: { status: 'completed' }, now: NOW + 9 * MIN,
    observed: { before: { remainingPercent: 100, observedAt: NOW, resetsAt: FIVE_RESET }, after: { remainingPercent: 70, observedAt: NOW + 8 * MIN, resetsAt: FIVE_RESET } } });
  assert.equal(done.settle.attribution, 'bracketed');
  const state = (await readAuthorityState({ homeDir: f.home, now: NOW + 10 * MIN })).grants[0];
  assert.equal(state.held.fiveHourPercent, 0, 'the 30 points are proven reflected');
  assert.equal(state.held.weeklyPercent, 30, 'a five-hour reading proves nothing about the weekly part');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 12: providers do not share reservations.

test('12 provider isolation: codex reservations never reduce the claude budget and vice versa', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(home, ws);
  await seedHistory(home, ws, { provider: 'claude', model: 'opus-test' });
  await observe(home, 'codex');
  await observe(home, 'claude');
  const codex = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { taskId: `c-${i}` }), now: NOW })));
  assert.equal(settled(codex).ok.length, 3);
  const claude = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { provider: 'claude', model: 'opus-test', taskId: `l-${i}` }), now: NOW })));
  assert.equal(settled(claude).ok.length, 3);
  assert.equal(await reservedTotal(home, NOW, 'codex'), 90);
  assert.equal(await reservedTotal(home, NOW, 'claude'), 90);
});

test('12b two verified accounts have separate budgets: reservations of account one never reduce account two', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(home, ws);
  await observe(home, 'codex', { account: 'account-one' });
  const first = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ttlMs: 4 * HOUR });
  assert.match(first.reservation.budgetKey, /^codex:/);
  const keyOne = first.reservation.budgetKey;
  await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: NOW, ttlMs: 4 * HOUR });
  await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-3' }), now: NOW, ttlMs: 4 * HOUR });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-4' }), now: NOW, ttlMs: 4 * HOUR }), { code: 'admit_rejected' });
  // Account one's evidence ages out while ONLY account two reports: a different budgetKey, not reduced by account one's grants.
  const later = NOW + 31 * MIN;
  await observe(home, 'codex', { at: later, account: 'account-two' });
  const second = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { taskId: `two-${i}` }), now: later })));
  assert.equal(settled(second).ok.length, 3, 'account two has its own full budget');
  const keyTwo = settled(second).ok[0].value.reservation.budgetKey;
  assert.match(keyTwo, /^codex:/);
  assert.notEqual(keyTwo, keyOne);
  assert.equal(await reservedTotal(home, later, keyOne), 90);
  assert.equal(await reservedTotal(home, later, keyTwo), 90);
});

test('12c the provider-shared key overlaps every account key of that provider (conservative)', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(home, ws);
  await observe(home, 'codex'); // unknown account: budgetKey "codex"
  for (let i = 0; i < 3; i++) await issueGrant({ homeDir: home, binding: bind(ws, { taskId: `shared-${i}` }), now: NOW, ttlMs: 4 * HOUR });
  await observe(home, 'codex', { at: NOW + 31 * MIN, account: 'account-one' });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'verified' }), now: NOW + 31 * MIN }), { code: 'admit_rejected' });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 13: workspace without Git.

test('13 a workspace without Git: issue and consume work, the key is stable, another directory cannot consume', async t => {
  const home = await homeFor(t), plain = await tmp(t, 'kairo-authority-plain-'), other = await tmp(t, 'kairo-authority-other-');
  await seedHistory(home, plain);
  await observe(home, 'codex');
  const one = await issueGrant({ homeDir: home, binding: bind(plain), now: NOW });
  const two = await issueGrant({ homeDir: home, binding: bind(plain, { taskId: 'task-2' }), now: NOW });
  assert.equal(one.grant.workspaceKey, two.grant.workspaceKey);
  assert.equal(one.grant.workspaceKey, projectKeyForPath(plain));
  await assert.rejects(stat(join(plain, '.git')), { code: 'ENOENT' });
  await assert.rejects(consumeGrant({ homeDir: home, grantId: one.grantId, request: bind(other), now: NOW + MIN }), error => error.code === 'binding_mismatch' && error.fields.includes('workspace'));
  const link = join(await tmp(t, 'kairo-authority-link-'), 'alias');
  await symlink(plain, link);
  const done = await consumeGrant({ homeDir: home, grantId: one.grantId, request: bind(link), now: NOW + MIN });
  assert.equal(done.grantId, one.grantId, 'a symlink to the same directory is the same workspace');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 14: binding, integrity, replay.

test('14 every binding field is compared at consume: a mismatch is refused, recorded as a violation and burns nothing', async t => {
  const { home, ws } = await fixture(t);
  const other = await tmp(t, 'kairo-authority-other-');
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ttlMs: HOUR });
  const mismatches = { role: 'Reviewer', agent: 'someone-else', provider: 'claude', model: 'other-model', effort: 'high', taskId: 'task-9',
    scope: 'project', permissions: ['repo-write'], workspace: other, strategyFingerprint: 'strategy-2' };
  let violations = 0;
  for (const [field, value] of Object.entries(mismatches)) {
    await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws, { [field]: value }), now: NOW + MIN }),
      error => error.code === 'binding_mismatch' && error.fields.length === 1 && error.fields[0] === field, field);
    const rows = (await ledgerRows(home)).filter(r => r.source === 'violation');
    assert.equal(rows.length, ++violations, field);
    assert.equal(rows.at(-1).code, 'binding_mismatch');
    assert.deepEqual(rows.at(-1).fields, [field]);
    assert.equal(rows.at(-1).grantId, grantId);
  }
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws, { permissions: ['read-only', 'repo-write'] }), now: NOW + MIN }), { code: 'binding_mismatch' });
  const state = (await readAuthorityState({ homeDir: home, now: NOW + MIN })).grants[0];
  assert.equal(state.state, 'issued');
  const done = await consumeGrant({ homeDir: home, grantId, request: bind(ws, { permissions: ['read-only'] }), now: NOW + 2 * MIN });
  assert.equal(done.grantId, grantId);
});

test('14b F5 a tampered row freezes every mutation: typed refusal, nothing written; reads report the condition', async t => {
  const { home, ws } = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ttlMs: HOUR });
  const text = await readFile(accountLedgerPath(home), 'utf8');
  const tampered = text.replace('"permissions":["read-only"]', '"permissions":["repo-write"]');
  await writeFile(accountLedgerPath(home), tampered);
  const state = await readAuthorityState({ homeDir: home, now: NOW });
  assert.equal(state.grants.length, 0, 'the forged grant does not exist');
  assert.equal(state.invalidRows, 1);
  assert.equal(state.condition, 'ledger_unauthenticated');
  const attempts = [
    () => consumeGrant({ homeDir: home, grantId, request: bind(ws, { permissions: ['repo-write'] }), now: NOW + MIN }),
    () => issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: NOW }),
    () => settleGrant({ homeDir: home, grantId, outcome: { status: 'failed' }, now: NOW }),
    () => revokeGrant({ homeDir: home, grantId, reason: 'x', now: NOW }),
    () => reconcile({ homeDir: home, now: NOW + HOUR }),
  ];
  for (const attempt of attempts) await assert.rejects(attempt(), { code: 'ledger_unauthenticated' });
  assert.equal(await readFile(accountLedgerPath(home), 'utf8'), tampered, 'a refused mutation writes nothing, not even a violation');
});

test('14c F5 a row copied from another home (another key) freezes the ledger the same way', async t => {
  const a = await fixture(t), b = await fixture(t);
  await issueGrant({ homeDir: a.home, binding: bind(a.ws), now: NOW });
  const copied = await readFile(accountLedgerPath(a.home), 'utf8');
  await issueGrant({ homeDir: b.home, binding: bind(b.ws, { taskId: 'real' }), now: NOW }); // creates b's own key and ledger
  const own = await readFile(accountLedgerPath(b.home), 'utf8');
  await writeFile(accountLedgerPath(b.home), own + copied);
  await assert.rejects(issueGrant({ homeDir: b.home, binding: bind(b.ws, { taskId: 'next' }), now: NOW }), { code: 'ledger_unauthenticated' });
  assert.equal((await readAuthorityState({ homeDir: b.home, now: NOW })).condition, 'ledger_unauthenticated');
});

test('14d a replayed consume row is ignored: no second activation, no resurrection after settle', async t => {
  const { home, ws } = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN, executionId: 'exec-00000001' });
  const consumeLine = (await readFile(accountLedgerPath(home), 'utf8')).split('\n').filter(Boolean).find(l => JSON.parse(l).source === 'consume');
  const replay = async () => { const handle = await open(accountLedgerPath(home), 'a'); await handle.write(consumeLine + '\n'); await handle.close(); };
  await replay();
  let state = await readAuthorityState({ homeDir: home, now: NOW + 2 * MIN });
  assert.equal(state.grants.length, 1);
  assert.equal(state.grants[0].executionId, 'exec-00000001');
  assert.equal(await reservedTotal(home, NOW + 2 * MIN), 30, 'counted once, not twice');
  await settleGrant({ homeDir: home, grantId, outcome: { status: 'completed' }, now: NOW + 3 * MIN });
  await replay();
  state = await readAuthorityState({ homeDir: home, now: NOW + 4 * MIN });
  assert.equal(state.grants[0].state, 'settled');
  assert.equal(state.grants[0].executionId, 'exec-00000001');
  const afterCap = NOW + 3 * MIN + DEFAULT_MAX_POST_SETTLE_HOLD_MS + MIN;
  assert.equal((await readAuthorityState({ homeDir: home, now: afterCap })).grants[0].holds, false, 'the replay did not reopen the run');
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + 4 * MIN }), { code: 'grant_consumed' });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 15: settle.

test('15 settle is idempotent: a repeated or concurrent settle returns the first result and appends nothing', async t => {
  const { home, ws } = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await assert.rejects(settleGrant({ homeDir: home, grantId, outcome: { status: 'completed' }, now: NOW }), { code: 'grant_not_consumed' });
  await consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN });
  await assert.rejects(settleGrant({ homeDir: home, grantId, outcome: { status: 'weird' }, now: NOW + 2 * MIN }), { code: 'outcome_invalid' });
  const results = await Promise.all([1, 2, 3, 4].map(i => settleGrant({ homeDir: home, grantId, outcome: { status: i === 1 ? 'completed' : 'failed' }, now: NOW + 2 * MIN })));
  assert.equal(results.filter(r => !r.replayed).length, 1);
  assert.equal(new Set(results.map(r => r.settle.mac)).size, 1, 'everyone gets the first result');
  assert.equal((await ledgerRows(home)).filter(r => r.source === 'settle').length, 1);
  assert.equal(await reservedTotal(home, NOW + 3 * MIN), 30, 'settle moves the reservation to the post-settle hold, it does not vanish');
  assert.equal(await reservedTotal(home, NOW + 2 * MIN + DEFAULT_MAX_POST_SETTLE_HOLD_MS + 1), 0, 'the cap ends the hold');
  await assert.rejects(settleGrant({ homeDir: home, grantId: 'missing', outcome: { status: 'failed' }, now: NOW }), { code: 'grant_not_found' });
});

test('15b observedDelta is "bracketed" only in the clean case; any overlap, window change or missing reading gives attribution none', async t => {
  const reading = (remainingPercent, observedAt, resetsAt = FIVE_RESET) => ({ remainingPercent, observedAt, resetsAt });
  // Clean: one consumed grant on the budget, readings bracket its consumption.
  const clean = await fixture(t);
  const c1 = await issueGrant({ homeDir: clean.home, binding: bind(clean.ws), now: NOW });
  await consumeGrant({ homeDir: clean.home, grantId: c1.grantId, request: bind(clean.ws), now: NOW + MIN });
  const done = await settleGrant({ homeDir: clean.home, grantId: c1.grantId, outcome: { status: 'completed' }, now: NOW + 9 * MIN,
    observed: { before: reading(100, NOW), after: reading(70, NOW + 8 * MIN) } });
  assert.equal(done.settle.attribution, 'bracketed');
  assert.deepEqual(done.settle.observedDelta, { window: '5h', beforePercent: 100, afterPercent: 70, deltaPercent: 30, from: NOW, to: NOW + 8 * MIN });
  // Overlap: a second grant of the same budget was active in the interval.
  const busy = await fixture(t);
  const [b1, b2] = [await issueGrant({ homeDir: busy.home, binding: bind(busy.ws), now: NOW }), await issueGrant({ homeDir: busy.home, binding: bind(busy.ws, { taskId: 'task-2' }), now: NOW })];
  await consumeGrant({ homeDir: busy.home, grantId: b1.grantId, request: bind(busy.ws), now: NOW + MIN });
  await consumeGrant({ homeDir: busy.home, grantId: b2.grantId, request: bind(busy.ws, { taskId: 'task-2' }), now: NOW + 2 * MIN });
  const overlapped = await settleGrant({ homeDir: busy.home, grantId: b1.grantId, outcome: { status: 'completed' }, now: NOW + 9 * MIN,
    observed: { before: reading(100, NOW), after: reading(40, NOW + 8 * MIN) } });
  assert.equal(overlapped.settle.attribution, 'none');
  assert.equal('observedDelta' in overlapped.settle, false);
  // Not bracketing, another window instance, missing readings, or a refill: none.
  const none = async (observed, label) => {
    const f = await fixture(t);
    const g = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW });
    await consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(f.ws), now: NOW + MIN });
    const result = await settleGrant({ homeDir: f.home, grantId: g.grantId, outcome: { status: 'failed' }, now: NOW + 9 * MIN, observed });
    assert.equal(result.settle.attribution, 'none', label);
    assert.equal('observedDelta' in result.settle, false, label);
  };
  await none(undefined, 'no readings');
  await none({ before: reading(100, NOW) }, 'one reading');
  await none({ before: reading(100, NOW + 2 * MIN), after: reading(70, NOW + 8 * MIN) }, 'before reading after the consume');
  await none({ before: reading(100, NOW), after: reading(70, NOW + MIN) }, 'after reading not after the consume');
  await none({ before: reading(100, NOW), after: reading(70, NOW + 8 * MIN, FIVE_RESET + MIN) }, 'window changed');
  await none({ before: reading(70, NOW), after: reading(100, NOW + 8 * MIN) }, 'refill');
  await none({ before: reading('100', NOW), after: reading(70, NOW + 8 * MIN) }, 'malformed reading');
});

test('15c a global quota change is never attributed to a grant on its own (invariant 10)', async t => {
  const { home, ws } = await fixture(t);
  const g = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await consumeGrant({ homeDir: home, grantId: g.grantId, request: bind(ws), now: NOW + MIN });
  await observe(home, 'codex', { at: NOW + 8 * MIN, five: 20 }); // someone else burned 80 points
  const done = await settleGrant({ homeDir: home, grantId: g.grantId, outcome: { status: 'completed' }, now: NOW + 9 * MIN });
  assert.equal(done.settle.attribution, 'none');
  assert.equal(JSON.stringify(done.settle).includes('"observedDelta"'), false);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Retention.

test('retention: closed grants older than eight days are pruned with their rows; live and recent grants are untouched', async t => {
  const { home, ws } = await fixture(t);
  const old = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  await revokeGrant({ homeDir: home, grantId: old.grantId, reason: 'done', now: NOW + MIN });
  const later = NOW + 9 * 86400000;
  await observe(home, 'codex', { at: later, fiveResetsAt: later + HOUR, weeklyResetsAt: later + 100 * HOUR });
  const recent = await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'task-2' }), now: later });
  const rows = await ledgerRows(home);
  assert.deepEqual(rows.map(r => `${r.source}:${r.grantId}`), [`grant:${recent.grantId}`]);
});

// =================================================================================================================================
// Slice A.1: corrective cut (findings F1-F13 of the independent review).

/** An fs `open` seam whose handle fails in a chosen way. */
const faultyOpen = ({ tear = false, short = false, syncFails = false, rollbackFails = false }) => async (path, flags) => {
  const handle = await open(path, flags);
  return {
    write: async data => {
      if (tear) { await handle.write(data.slice(0, Math.floor(data.length / 2))); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
      if (short) { const half = Buffer.from(data).subarray(0, Math.floor(Buffer.byteLength(data) / 2)); await handle.write(half); return { bytesWritten: half.length }; }
      return handle.write(data);
    },
    sync: async () => { if (syncFails) throw Object.assign(new Error('fsync failed'), { code: 'EIO' }); return handle.sync(); },
    truncate: async n => { if (rollbackFails) throw new Error('truncate failed'); return handle.truncate(n); },
    close: () => handle.close(),
  };
};

test('F1 work still running after the five-hour reset keeps holding the WEEKLY budget, and only the weekly part', async t => {
  const f = await fixture(t);
  const g = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW, ttlMs: HOUR });
  await consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(f.ws), now: NOW + MIN, maxRunMs: 3 * HOUR });
  const after = NOW + 2.5 * HOUR; // the five-hour window (reset at +2h) is over; the run (allowance 3h) is not
  await observe(f.home, 'codex', { at: after, five: 100, weekly: 100, fiveResetsAt: after + 4 * HOUR });
  const [state] = (await readAuthorityState({ homeDir: f.home, now: after })).grants;
  assert.equal(state.state, 'consumed');
  assert.deepEqual(state.held, { fiveHourPercent: 0, weeklyPercent: 30 });
  assert.equal(state.holds, true);
  const next = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: `n-${i}` }), now: after })));
  assert.equal(settled(next).ok.length, 2, 'the new five-hour window is free, the weekly budget has 100 - 30 held: two 30s fit, a third does not');
  const refused = settled(next).refused[0].reason;
  assert.equal(refused.code, 'admit_rejected');
  assert.match(refused.message, /weekly/);
});

test('F1 the weekly part holds the weekly conversion exactly as admit converts it, and ends at the weekly reset', async t => {
  const f = await fixture(t);
  const g = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW, ttlMs: 4 * HOUR, internalTestSeams: { estimate: { fiveHourPercent: 30, weeklyPercentPerBurst: 50 } } });
  assert.equal(g.reservation.weeklyPercentPerBurst, 50);
  assert.equal(await weeklyTotal(f.home, NOW), 15, '30 burst points at 50 weekly points per burst');
  assert.equal(await weeklyTotal(f.home, WEEK_RESET + 1), 0);
  assert.equal(await reservedTotal(f.home, FIVE_RESET + 1), 0);
});

test('F1 differential: held points subtracted from the windows decide exactly like admit with one reservedCosts entry', () => {
  const now = NOW;
  const windows = (five, weekly) => [{ kind: '5h', remainingPercent: five, resetsAtIso: new Date(now + 2 * HOUR).toISOString() },
    { kind: 'weekly', remainingPercent: weekly, resetsAtIso: new Date(now + 100 * HOUR).toISOString() }];
  const levels = [0, 5, 10, 29, 30, 31, 40, 59, 60, 61, 69, 70, 100];
  let compared = 0;
  for (const five of levels) for (const weekly of levels) for (const cost of [10, 30, 40]) for (const conv of [null, 50, 100, 200]) {
    for (const [reserved, reservedConv] of [[10, null], [30, null], [40, 50], [30, 200], [30, 100]]) {
      const own = { fiveHourPercent: cost, weeklyPercentPerBurst: conv };
      const viaReserved = admit({ candidate: { adapterId: 'codex' }, cost: own, capacity: { quotaWindows: windows(five, weekly) }, now,
        reservedCosts: [{ fiveHourPercent: reserved, weeklyPercentPerBurst: reservedConv }] });
      const viaHeld = admitAgainstHolds({ candidate: { adapterId: 'codex' }, cost: own, quotaWindows: windows(five, weekly), now,
        // Stage 02 Unit 2: a reservation without an observed weekly/5h ratio holds no weekly points (no 1:1 charge).
        held: { five: reserved, weekly: reserved / 100 * (reservedConv ?? 0) } });
      assert.equal(viaHeld.admitted, viaReserved.admitted, JSON.stringify({ five, weekly, cost, conv, reserved, reservedConv }));
      compared++;
    }
    // No reservation: admit unchanged, reason included.
    const own = { fiveHourPercent: cost, weeklyPercentPerBurst: conv };
    assert.deepEqual(admitAgainstHolds({ candidate: { adapterId: 'codex' }, cost: own, quotaWindows: windows(five, weekly), now, held: { five: 0, weekly: 0 } }),
      admit({ candidate: { adapterId: 'codex' }, cost: own, capacity: { quotaWindows: windows(five, weekly) }, now, reservedCosts: [] }));
  }
  assert.ok(compared > 10000);
});

// ---------------------------------------------------------------------------------------------------------------------------------

test('F4 hasLaunchRow runs OUTSIDE the lock: the ledger is usable while a lookup is pending, and a grant settled meanwhile is not released', async t => {
  const f = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW });
  const { activeUntil } = await consumeGrant({ homeDir: f.home, grantId, request: bind(f.ws), now: NOW + MIN });
  const late = activeUntil + MIN;
  await observe(f.home, 'codex', { at: late });
  let open, asked;
  const gate = new Promise(resolve => { open = resolve; }), started = new Promise(resolve => { asked = resolve; });
  const pending = reconcile({ homeDir: f.home, now: late, hasLaunchRow: async () => { asked(); await gate; return false; } });
  await started;
  await assert.rejects(stat(accountLedgerPath(f.home) + '.lock'), { code: 'ENOENT' }); // nothing holds the lock while the lookup waits
  const other = await issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'meanwhile' }), now: late });
  assert.ok(other.grantId);
  await settleGrant({ homeDir: f.home, grantId, outcome: { status: 'completed' }, now: late });
  open();
  const report = await pending;
  assert.deepEqual(report.released, [], 'the lookup said false, but the fenced re-check finds the grant settled');
  assert.equal((await readAuthorityState({ homeDir: f.home, now: late })).grants.find(g => g.grantId === grantId).state, 'settled');
});

test('F4 a lookup that says false releases only after the re-fold; true, a throw and a timeout release nothing', async t => {
  const f = await fixture(t, { five: 40 });
  const { grantId } = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW });
  const { activeUntil } = await consumeGrant({ homeDir: f.home, grantId, request: bind(f.ws), now: NOW + MIN });
  const late = activeUntil + MIN;
  assert.deepEqual((await reconcile({ homeDir: f.home, now: late, hasLaunchRow: () => new Promise(() => {}), lookupTimeoutMs: 30 })).released, [], 'a lookup that never answers is unknown');
  assert.deepEqual((await reconcile({ homeDir: f.home, now: late, hasLaunchRow: async () => 'maybe' })).released, []);
  assert.deepEqual((await reconcile({ homeDir: f.home, now: late, hasLaunchRow: async () => false })).released, [{ grantId, reason: 'no-launch' }]);
});

test('F4 fencing: a transaction slower than the stale-lock window loses the lock and must not append', async t => {
  const f = await fixture(t);
  let open, started;
  const gate = new Promise(resolve => { open = resolve; }), running = new Promise(resolve => { started = resolve; });
  const path = accountLedgerPath(f.home);
  const slow = withLedgerTransaction(path, async () => { started(); await gate; return { append: [{ source: 'violation', who: 'displaced-writer' }], result: 'slow' }; });
  await running;
  // Another process judges the lock stale (its lock clock is a minute ahead) and takes it over, then writes through the real authority.
  const winner = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW, ledgerDeps: { now: () => Date.now() + 60000 } });
  open();
  await assert.rejects(slow, { code: 'lock_lost' });
  const rows = await ledgerRows(f.home);
  assert.deepEqual(rows.map(r => `${r.source}:${r.grantId ?? r.who}`), [`grant:${winner.grantId}`], 'only the taker wrote');
  assert.equal((await readAuthorityState({ homeDir: f.home, now: NOW })).condition, 'ok');
});

// ---------------------------------------------------------------------------------------------------------------------------------

test('F5 key loss with authority rows fails closed: every mutation refuses with key_lost and writes nothing; reads report it', async t => {
  const f = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW });
  const before = await readFile(accountLedgerPath(f.home), 'utf8');
  await rm(authorityKeyPath(f.home));
  for (const attempt of [
    () => issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'next' }), now: NOW }),
    () => consumeGrant({ homeDir: f.home, grantId, request: bind(f.ws), now: NOW + MIN }),
    () => settleGrant({ homeDir: f.home, grantId, outcome: { status: 'failed' }, now: NOW }),
    () => revokeGrant({ homeDir: f.home, grantId, reason: 'x', now: NOW }),
    () => reconcile({ homeDir: f.home, now: NOW + HOUR }),
  ]) await assert.rejects(attempt(), { code: 'key_lost' });
  assert.equal(await readFile(accountLedgerPath(f.home), 'utf8'), before);
  await assert.rejects(stat(authorityKeyPath(f.home)), { code: 'ENOENT' }); // a lost key is never silently replaced
  const state = await readAuthorityState({ homeDir: f.home, now: NOW });
  assert.equal(state.condition, 'key_lost');
  assert.equal(state.grants.length, 0);
  // A malformed key is the same condition; with NO rows it is key_unusable, not a silent re-key.
  await writeFile(authorityKeyPath(f.home), 'not a key');
  await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'next' }), now: NOW }), { code: 'key_lost' });
  const empty = await fixture(t);
  await mkdir(join(authorityKeyPath(empty.home), '..'), { recursive: true });
  await writeFile(authorityKeyPath(empty.home), 'not a key');
  await assert.rejects(issueGrant({ homeDir: empty.home, binding: bind(empty.ws), now: NOW }), { code: 'key_unusable' });
});

test('F5 recoverAuthority archives the ledger and key, issues a fresh key, and freezes issuing until a lost running grant must have ended', async t => {
  const f = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW });
  await consumeGrant({ homeDir: f.home, grantId, request: bind(f.ws), now: NOW + MIN });
  const oldLedger = await readFile(accountLedgerPath(f.home), 'utf8'), oldKey = await readFile(authorityKeyPath(f.home), 'utf8');
  await rm(authorityKeyPath(f.home));
  await assert.rejects(recoverAuthority({ homeDir: f.home, now: NOW + 2 * MIN }), { code: 'confirmation_required' });
  assert.equal(await readFile(accountLedgerPath(f.home), 'utf8'), oldLedger, 'nothing moved without confirmation');
  const at = NOW + 2 * MIN;
  const recovered = await recoverAuthority({ homeDir: f.home, confirm: true, now: at });
  assert.equal(recovered.freezeUntil, at + DEFAULT_MAX_RUN_MS + DEFAULT_GRANT_TTL_MS);
  assert.equal(await readFile(recovered.archivedLedger, 'utf8'), oldLedger);
  assert.equal(recovered.archivedKey, null, 'the key was already gone');
  assert.deepEqual(await readdir(join(accountLedgerPath(f.home), '..')).then(names => names.filter(n => n.includes('.lost-')).length), 1);
  const newKey = await readFile(authorityKeyPath(f.home), 'utf8');
  assert.notEqual(newKey, oldKey);
  assert.equal((await stat(authorityKeyPath(f.home))).mode & 0o777, 0o600);
  const state = await readAuthorityState({ homeDir: f.home, now: at });
  assert.equal(state.condition, 'ok');
  assert.equal(state.grants.length, 0);
  assert.equal(state.freezeUntil, recovered.freezeUntil);
  assert.deepEqual((await ledgerRows(f.home)).map(r => r.source), ['freeze']);
  // Frozen: no new grant (a lost consumed grant might still be running and holding budget nobody can see).
  await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'frozen' }), now: at + MIN }),
    error => error.code === 'authority_frozen' && error.waitUntil === recovered.freezeUntil);
  await assert.rejects(consumeGrant({ homeDir: f.home, grantId, request: bind(f.ws), now: at + MIN }), { code: 'grant_not_found' });
  await observe(f.home, 'codex', { at: recovered.freezeUntil - MIN });
  await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'frozen' }), now: recovered.freezeUntil - 1 }), { code: 'authority_frozen' });
  await observe(f.home, 'codex', { at: recovered.freezeUntil });
  const resumed = await issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'after-freeze' }), now: recovered.freezeUntil });
  assert.ok(resumed.grantId);
  // The same recovery also handles an unauthenticated ledger and keeps the old key archived.
  const g = await fixture(t);
  await issueGrant({ homeDir: g.home, binding: bind(g.ws), now: NOW });
  await writeFile(accountLedgerPath(g.home), (await readFile(accountLedgerPath(g.home), 'utf8')).replace('read-only', 'repo-write'));
  const again = await recoverAuthority({ homeDir: g.home, confirm: true, now: NOW });
  assert.ok(again.archivedKey);
  assert.match(await readFile(again.archivedLedger, 'utf8'), /repo-write/);
});

test('F5 retention is bounded for open consumed grants but never prunes one that still holds; overdue ones are reported', async t => {
  const f = await fixture(t, { weeklyResetsAt: NOW + 30 * 86400000 });
  const open = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW });
  await consumeGrant({ homeDir: f.home, grantId: open.grantId, request: bind(f.ws), now: NOW + MIN });
  const ended = await fixture(t, { weeklyResetsAt: NOW + 3 * HOUR });
  const old = await issueGrant({ homeDir: ended.home, binding: bind(ended.ws), now: NOW });
  await consumeGrant({ homeDir: ended.home, grantId: old.grantId, request: bind(ended.ws), now: NOW + MIN });
  const later = NOW + 10 * 86400000;
  for (const [home, ws] of [[f.home, f.ws], [ended.home, ended.ws]]) {
    await observe(home, 'codex', { at: later, fiveResetsAt: later + HOUR, weeklyResetsAt: later + 100 * HOUR });
  }
  // The grant of the first home still holds its weekly part (30 days), so it stays; the one whose windows ended long ago goes.
  const report = await reconcile({ homeDir: f.home, now: later, hasLaunchRow: async () => true });
  assert.deepEqual(report.orphaned, [open.grantId]);
  assert.deepEqual(report.overdue, [open.grantId], 'reported instead of pruned');
  assert.ok((await ledgerRows(f.home)).some(r => r.grantId === open.grantId));
  await issueGrant({ homeDir: ended.home, binding: bind(ended.ws, { taskId: 'later' }), now: later });
  assert.ok(!(await ledgerRows(ended.home)).some(r => r.grantId === old.grantId), 'nothing of it can still be held, so it is pruned');
});

// ---------------------------------------------------------------------------------------------------------------------------------

test('F6 the cost is derived inside the authority: a caller-supplied estimate is ignored', async t => {
  const f = await fixture(t);
  const g = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW, estimate: { fiveHourPercent: 1, weeklyPercentPerBurst: 1 } });
  assert.equal(g.reservation.fiveHourPercent, 30);
  assert.equal(g.reservation.costBasis, 'estimate');
  // The only way in is the clearly named test seam.
  const seam = await issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'seam' }), now: NOW, internalTestSeams: { estimate: { fiveHourPercent: 5, weeklyPercentPerBurst: null } } });
  assert.equal(seam.reservation.fiveHourPercent, 5);
});

test('F6 the cost comes from the REAL project history and samples when there are three isolated observations', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  const samples = [], runs = [NOW - 12 * HOUR, NOW - 9 * HOUR, NOW - 6 * HOUR];
  for (const at of runs) {
    for (const [offset, remaining] of [[-MIN, 80], [MIN, 70]]) samples.push({ provider: 'codex', window: '5h', remainingPercent: remaining, resetsAt: at + 2 * HOUR, timestamp: at + offset, source: 'codex-app-server' });
    await appendLaunchRecord(home, ws, { role: 'Builder', agent: 'kairo-builder', adapterId: 'codex', modelId: 'gpt-test' }, { now: () => at });
  }
  const path = usageSamplesPath(home, 'codex');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, samples.map(row => JSON.stringify(row)).join('\n') + '\n');
  await observe(home, 'codex');
  const g = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  assert.equal(g.reservation.fiveHourPercent, 10, 'median of three 10-point runs');
  assert.equal(g.reservation.costBasis, 'estimate');
  assert.equal(g.reservation.amount, 'estimated');
  assert.deepEqual(g.reservation.estimate, { level: 'model-tier', samples: 3 });
  // Another tier has no history of its own: an unknown amount, never a default percentage (stage 02 Unit 2).
  const other = await issueGrant({ homeDir: home, binding: bind(ws, { role: 'Architect', taskId: 'other' }), now: NOW });
  assert.equal(other.reservation.fiveHourPercent, null);
  assert.equal(other.reservation.amount, 'unknown');
});

test('F7 consume refuses account_changed (with a violation) instead of migrating to another budget', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home, 'codex', { account: 'account-one' });
  const g = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ttlMs: HOUR });
  // A newer observation of another account makes the provider budget shared; the grant reserved account one's budget.
  await observe(home, 'codex', { at: NOW + 5 * MIN, account: 'account-two' });
  await assert.rejects(consumeGrant({ homeDir: home, grantId: g.grantId, request: bind(ws), now: NOW + 5 * MIN }), { code: 'account_changed' });
  assert.deepEqual((await ledgerRows(home)).filter(r => r.source === 'violation').map(r => r.code), ['account_changed']);
  assert.equal((await readAuthorityState({ homeDir: home, now: NOW + 5 * MIN })).grants[0].state, 'issued');
  // Only account two is live later: still not the budget this grant reserved.
  await observe(home, 'codex', { at: NOW + 31 * MIN, account: 'account-two' });
  await assert.rejects(consumeGrant({ homeDir: home, grantId: g.grantId, request: bind(ws), now: NOW + 31 * MIN }), { code: 'account_changed' });
  // The same account still consumes normally.
  const same = await homeFor(t);
  await observe(same, 'codex', { account: 'account-one' });
  const ok = await issueGrant({ homeDir: same, binding: bind(ws), now: NOW });
  assert.ok((await consumeGrant({ homeDir: same, grantId: ok.grantId, request: bind(ws), now: NOW + MIN })).executionId);
});

test('F8 the clock is sampled while the lock is held, for every operation; a clock before the issue is refused', async t => {
  const f = await fixture(t);
  const lock = accountLedgerPath(f.home) + '.lock';
  const calls = [];
  const probe = label => () => { calls.push([label, existsSync(lock)]); return NOW + MIN; };
  const a = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: probe('issue'), ttlMs: HOUR });
  const b = await issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'task-2' }), now: NOW, ttlMs: HOUR });
  await consumeGrant({ homeDir: f.home, grantId: a.grantId, request: bind(f.ws), now: probe('consume') });
  await settleGrant({ homeDir: f.home, grantId: a.grantId, outcome: { status: 'completed' }, now: probe('settle') });
  await revokeGrant({ homeDir: f.home, grantId: b.grantId, reason: 'x', now: probe('revoke') });
  await reconcile({ homeDir: f.home, now: probe('reconcile'), hasLaunchRow: async () => true });
  await readAuthorityState({ homeDir: f.home, now: probe('state') });
  assert.deepEqual([...new Set(calls.map(([label]) => label))], ['issue', 'consume', 'settle', 'revoke', 'reconcile', 'state']);
  assert.ok(calls.every(([, held]) => held), JSON.stringify(calls.filter(([, held]) => !held)));
  const rows = await ledgerRows(f.home);
  assert.equal(rows.find(r => r.source === 'grant' && r.grantId === a.grantId).issuedAt, NOW + MIN, 'the stored time is the one sampled under the lock');
  // consumedAt can never precede issuedAt.
  const c = await issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 'task-3' }), now: NOW + 2 * MIN });
  await assert.rejects(consumeGrant({ homeDir: f.home, grantId: c.grantId, request: bind(f.ws, { taskId: 'task-3' }), now: () => NOW }), { code: 'clock_regression' });
});

test('F12 a short write is a failed write: rolled back, typed, and nothing readable is left', async t => {
  const f = await fixture(t);
  await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW, ledgerDeps: { fsOps: { open: faultyOpen({ short: true }) } } }), { code: 'short_write' });
  assert.equal(await readFile(accountLedgerPath(f.home), 'utf8').catch(() => ''), '');
  // Even when the rollback fails, the torn half-row is not a grant.
  await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW, ledgerDeps: { fsOps: { open: faultyOpen({ short: true, rollbackFails: true }) } } }), { code: 'short_write' });
  assert.equal((await readAuthorityState({ homeDir: f.home, now: NOW })).grants.length, 0);
  assert.equal((await readAuthorityState({ homeDir: f.home, now: NOW })).condition, 'ok');
});

test('F12 an uncertain issue retried with the same requestId yields exactly one reservation', async t => {
  // fsync fails and the rollback works: the retry creates the one grant.
  const a = await fixture(t);
  await assert.rejects(issueGrant({ homeDir: a.home, binding: bind(a.ws), now: NOW, requestId: 'req-1', ledgerDeps: { fsOps: { open: faultyOpen({ syncFails: true }) } } }), /fsync failed/);
  const retry = await issueGrant({ homeDir: a.home, binding: bind(a.ws), now: NOW, requestId: 'req-1' });
  assert.equal(retry.replayed, undefined);
  assert.equal(await reservedTotal(a.home, NOW), 30);
  // fsync fails and the rollback fails too: the row survived, the retry returns it instead of reserving twice.
  const b = await fixture(t, { five: 40 });
  await assert.rejects(issueGrant({ homeDir: b.home, binding: bind(b.ws), now: NOW, requestId: 'req-2', ledgerDeps: { fsOps: { open: faultyOpen({ syncFails: true, rollbackFails: true }) } } }), /fsync failed/);
  const again = await issueGrant({ homeDir: b.home, binding: bind(b.ws), now: NOW, requestId: 'req-2' });
  assert.equal(again.replayed, true, 'returned the existing grant even though a second 30 would not fit in 40');
  assert.equal(await reservedTotal(b.home, NOW), 30);
  assert.equal((await ledgerRows(b.home)).filter(r => r.source === 'grant').length, 1);
  // A third retry changes nothing, and the same id with another binding is refused.
  assert.equal((await issueGrant({ homeDir: b.home, binding: bind(b.ws), now: NOW, requestId: 'req-2' })).grantId, again.grantId);
  await assert.rejects(issueGrant({ homeDir: b.home, binding: bind(b.ws, { taskId: 'other-task' }), now: NOW, requestId: 'req-2' }), { code: 'request_id_conflict' });
  await assert.rejects(issueGrant({ homeDir: b.home, binding: bind(b.ws), now: NOW, requestId: '' }), { code: 'request_id_invalid' });
  assert.equal((await ledgerRows(b.home)).filter(r => r.source === 'grant').length, 1);
});

test('F13 bindings are never truncated: an over-long or malformed field is binding_invalid and names the field', async t => {
  const f = await fixture(t);
  const cases = {
    role: 'x'.repeat(201), agent: 7, model: ['gpt'], taskId: 'y'.repeat(201), scope: {}, strategyFingerprint: 'z'.repeat(201),
    effort: 'e'.repeat(81), permissions: ['read-only', 'p'.repeat(81)], provider: 'Codex!',
  };
  for (const [field, value] of Object.entries(cases)) {
    await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(f.ws, { [field]: value }), now: NOW }),
      error => error.code === 'binding_invalid' && error.fields.includes(field), field);
  }
  await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(f.ws, { permissions: 'read-only' }), now: NOW }), { code: 'binding_invalid' });
  await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(f.ws, { permissions: [''] }), now: NOW }), { code: 'binding_invalid' });
  assert.deepEqual(await ledgerRows(f.home), []);
  // At the limit is fine and is stored verbatim.
  const exact = await issueGrant({ homeDir: f.home, binding: bind(f.ws, { taskId: 't'.repeat(200), effort: 'e'.repeat(80) }), now: NOW });
  assert.equal(exact.grant.taskId.length, 200);
  assert.equal(exact.grant.effort.length, 80);
});

test('F13 an unresolvable workspace fails closed on issue and on consume, with no lexical fallback', async t => {
  const f = await fixture(t);
  const ghost = join(f.ws, 'does-not-exist');
  await assert.rejects(issueGrant({ homeDir: f.home, binding: bind(ghost), now: NOW }), error => error.code === 'binding_incomplete' && error.fields.includes('workspace'));
  const g = await issueGrant({ homeDir: f.home, binding: bind(f.ws), now: NOW, ttlMs: HOUR });
  await assert.rejects(consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(ghost), now: NOW + MIN }), error => error.code === 'binding_mismatch' && error.fields.includes('workspace'));
  await assert.rejects(consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(undefined), now: NOW + MIN }), error => error.code === 'binding_mismatch' && error.fields.includes('workspace'));
  // An over-long request field is compared as it is and mismatches.
  await assert.rejects(consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(f.ws, { role: 'Builder'.padEnd(500, '!') }), now: NOW + MIN }), error => error.code === 'binding_mismatch' && error.fields.includes('role'));
  assert.ok((await consumeGrant({ homeDir: f.home, grantId: g.grantId, request: bind(`${f.ws}/./`), now: NOW + MIN })).executionId, 'a different spelling of the same real directory is the same workspace');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Stage 02 Unit 2 (odd/tasks/runtime-stage-02.md S2, owner decision of 2026-11-30): estimate provenance and unknown-amount reservations.

test('U2 rule 1: the grant records the estimate level and sample count; a newer model of the family uses the family history', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(home, ws, { model: 'gpt-6-astra', points: 12 });
  await observe(home, 'codex');
  const family = await issueGrant({ homeDir: home, binding: bind(ws, { model: 'gpt-6.2-astra' }), now: NOW });
  assert.equal(family.reservation.fiveHourPercent, 12);
  assert.deepEqual(family.reservation.estimate, { level: 'family-tier', samples: 3 });
  assert.equal(family.reservation.costBasis, 'estimate');
  assert.doesNotMatch(JSON.stringify(family.reservation), /observed consumption|"history"|default-tier/);
  // Another family of the same provider: the provider and tier level, labelled as such.
  const provider = await issueGrant({ homeDir: home, binding: bind(ws, { model: 'gpt-6-luna', taskId: 'luna' }), now: NOW });
  assert.deepEqual([provider.reservation.fiveHourPercent, provider.reservation.estimate], [12, { level: 'provider-tier', samples: 3 }]);
});

test('U2 rule 3: an unknown-amount grant records "unknown", holds no points and is capped at one open per provider', async t => {
  const { home, ws } = await fixture(t, {}, { history: false });
  await observe(home, 'claude');
  const first = await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'u-1' }), now: NOW });
  assert.deepEqual({ amount: first.reservation.amount, fiveHourPercent: first.reservation.fiveHourPercent, costBasis: first.reservation.costBasis, estimate: first.reservation.estimate },
    { amount: 'unknown', fiveHourPercent: null, costBasis: 'unknown-amount', estimate: { level: 'none', samples: 0 } });
  const [state] = (await readAuthorityState({ homeDir: home, now: NOW })).grants;
  assert.deepEqual([state.amount, state.unknownAmountOpen, state.held], ['unknown', true, { fiveHourPercent: 0, weeklyPercent: 0 }]);
  const second = issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'u-2' }), now: NOW });
  await assert.rejects(second, error => error.code === 'unknown_amount_open' && error.openGrantId === first.grantId && error.waitUntil === null
    && /Another launch with an unknown task cost is already open on codex .*at most one unknown-amount reservation per provider, wait until it settles\./.test(error.message));
  assert.equal((await ledgerRows(home)).filter(row => row.source === 'grant').length, 1, 'a refused unknown-amount issue writes nothing');
  // Another provider has its own cap.
  const claude = await issueGrant({ homeDir: home, binding: bind(ws, { provider: 'claude', model: 'opus-test', taskId: 'u-claude' }), now: NOW });
  assert.equal(claude.reservation.amount, 'unknown');
  // Consume, settle, then a trusted observation taken after the settle lag shows the spend: the cap is free again.
  await consumeGrant({ homeDir: home, grantId: first.grantId, request: bind(ws, { taskId: 'u-1' }), now: NOW + MIN });
  await settleGrant({ homeDir: home, grantId: first.grantId, outcome: { status: 'completed' }, now: NOW + 10 * MIN });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'u-3' }), now: NOW + 10 * MIN }), { code: 'unknown_amount_open' });
  await observe(home, 'codex', { at: NOW + 12 * MIN, five: 80 });
  const third = await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'u-3' }), now: NOW + 12 * MIN });
  assert.equal(third.reservation.amount, 'unknown');
  // A revoked unknown-amount grant frees the cap at once.
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'u-4' }), now: NOW + 13 * MIN }), { code: 'unknown_amount_open' });
  await revokeGrant({ homeDir: home, grantId: third.grantId, now: NOW + 13 * MIN });
  assert.equal((await issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'u-4' }), now: NOW + 13 * MIN })).reservation.amount, 'unknown');
});

test('U2 rule 3: concurrent unknown-amount issues on one provider (Promise.all): exactly one is granted, the rest wait with the reason', async t => {
  const { home, ws } = await fixture(t, {}, { history: false });
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => issueGrant({ homeDir: home, binding: bind(ws, { taskId: `c-${i}` }), now: NOW })));
  const { ok, refused } = settled(results);
  assert.equal(ok.length, 1);
  assert.equal(refused.length, 5);
  assert.ok(refused.every(r => r.reason.code === 'unknown_amount_open'));
  assert.equal((await ledgerRows(home)).filter(row => row.source === 'grant').length, 1);
});

test('U2 rule 2: an unknown amount is admitted by trusted availability only; unknown or empty quota refuses it', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws), now: NOW }), { code: 'quota_unknown' });
  await observe(home, 'codex', { five: 0 });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws), now: NOW }), error => error.code === 'admit_rejected' && /5h 0% left: no quota available/.test(error.message));
  // A new five-hour window instance with 16% left (remaining only falls inside one instance, so it is a new instance).
  await observe(home, 'codex', { at: NOW + MIN, five: 16, weekly: 16, fiveResetsAt: NOW + 3 * HOUR });
  const granted = await issueGrant({ homeDir: home, binding: bind(ws, { role: 'Reviewer' }), now: NOW + MIN });
  assert.equal(granted.reservation.amount, 'unknown');
});

test('U2 rule 4: without an observed weekly/5h ratio a grant holds no weekly points; the weekly window is checked for availability only', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(home, ws, { weeklyRatio: null });
  await observe(home, 'codex', { weekly: 16 });
  // Before stage 02 the 30 five-hour points were charged 1:1 to the weekly window: "weekly 16% left cannot cover 30% task cost".
  const grant = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  assert.equal(grant.reservation.fiveHourPercent, 30);
  assert.equal(grant.reservation.weeklyPercentPerBurst, null);
  assert.equal(await weeklyTotal(home, NOW), 0);
  assert.equal(await reservedTotal(home, NOW), 30);
  await consumeGrant({ homeDir: home, grantId: grant.grantId, request: bind(ws), now: NOW + MIN });
  // An empty weekly window still refuses (availability), with the reason.
  const empty = await homeFor(t), ws2 = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(empty, ws2, { weeklyRatio: null });
  await observe(empty, 'codex', { weekly: 0 });
  await assert.rejects(issueGrant({ homeDir: empty, binding: bind(ws2), now: NOW }),
    error => error.code === 'admit_rejected' && /no weekly quota available \(no observed weekly\/5h ratio, availability only\)/.test(error.message));
  // With an observed ratio (25 weekly points per full five-hour window) the weekly part is the converted points: 30 x 25 / 100 = 7.5.
  const ratio = await homeFor(t), ws3 = await tmp(t, 'kairo-authority-ws-');
  await seedHistory(ratio, ws3, { weeklyRatio: 25 });
  await observe(ratio, 'codex', { weekly: 16 });
  const converted = await issueGrant({ homeDir: ratio, binding: bind(ws3), now: NOW });
  assert.equal(converted.reservation.weeklyPercentPerBurst, 25);
  assert.equal(await weeklyTotal(ratio, NOW), 7.5);
});
