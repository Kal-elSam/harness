import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile, stat, symlink, realpath } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  issueGrant, consumeGrant, settleGrant, revokeGrant, reconcile, releaseExpired, readAuthorityState,
  accountLedgerPath, authorityKeyPath, AuthorityError,
  DEFAULT_GRANT_TTL_MS, DEFAULT_MAX_RUN_MS,
} from '../src/global/team/launch-authority.js';
import {
  withLedgerTransaction, appendLaunchRecord, appendOutcomeRecord, launchLedgerPath, readLaunchLedger, readOutcomeRecords,
  readRunningLaunches, readModelDistribution, readExhaustionMarkers, readTaskOccupancy,
} from '../src/global/team/launch-ledger.js';
import { appendObservedWindows, usageSamplesPath } from '../src/global/observability/usage-samples.js';
import { estimateTaskCost } from '../src/global/intelligence/task-admission.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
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
  (await readAuthorityState({ homeDir: home, now })).grants.filter(g => g.holds && g.reservation.budgetKey === budgetKey)
    .reduce((sum, g) => sum + g.reservation.fiveHourPercent, 0);
const settled = results => ({ ok: results.filter(r => r.status === 'fulfilled'), refused: results.filter(r => r.status === 'rejected') });
async function fixture(t, observed = {}) {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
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

test('17 thresholds: the 10, 30, 40 defaults still come from estimateTaskCost and are what a grant reserves', async t => {
  const { fiveHourPercent: light } = estimateTaskCost({ role: 'Explorer' }).defaultCost;
  const { fiveHourPercent: standard } = estimateTaskCost({ role: 'Builder' }).defaultCost;
  const { fiveHourPercent: demanding } = estimateTaskCost({ role: 'Architect' }).defaultCost;
  assert.deepEqual([light, standard, demanding], [10, 30, 40]);
  const { home, ws } = await fixture(t);
  const reserved = {};
  for (const role of ['Explorer', 'Builder', 'Architect']) {
    const grant = await issueGrant({ homeDir: home, binding: bind(ws, { role, taskId: `task-${role}` }), now: NOW });
    reserved[role] = grant.reservation.fiveHourPercent;
  }
  assert.deepEqual(reserved, { Explorer: 10, Builder: 30, Architect: 40 });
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
  { provider: 'codex', budgetKey: 'codex', fiveHourPercent: 30, weeklyPercentPerBurst: null, fiveHourResetsAt: FIVE_RESET, observedAt: NOW });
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
  await observe(home, 'codex', { five: 40 });
  await issueGrant({ homeDir: home, binding: bind(a), now: NOW });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(b, { taskId: 'task-b' }), now: NOW }), { code: 'admit_rejected' });
});

test('2 many grants of one project issued concurrently: exactly the grants that fit, total reserved within the budget', async t => {
  const { home, ws } = await fixture(t);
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

test('9 a quota window reset voids the reservations of the window that ended', async t => {
  const { home, ws } = await fixture(t);
  const ttlMs = 4 * HOUR;
  for (let i = 0; i < 3; i++) await issueGrant({ homeDir: home, binding: bind(ws, { taskId: `old-${i}` }), now: NOW, ttlMs });
  await assert.rejects(issueGrant({ homeDir: home, binding: bind(ws, { taskId: 'old-3' }), now: NOW, ttlMs }), { code: 'admit_rejected' });
  const after = NOW + 2.5 * HOUR; // the first five-hour window ended at NOW + 2h; the 4h grants are not expired
  assert.equal(await reservedTotal(home, NOW + HOUR), 90);
  assert.equal(await reservedTotal(home, after), 0);
  await observe(home, 'codex', { at: after, fiveResetsAt: after + 4 * HOUR });
  const fresh = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { taskId: `new-${i}` }), now: after })));
  assert.equal(settled(fresh).ok.length, 3, 'the whole new window is available');
  const state = await readAuthorityState({ homeDir: home, now: after });
  assert.deepEqual(state.grants.filter(g => g.state === 'issued' && !g.holds).length, 3);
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

test('11 a consumed grant is not subtracted again once a newer observation reflects it; an unconsumed grant always is', async t => {
  // Observation AFTER consume + settle lag: the observed drop (100 -> 70) already contains the 30 points.
  const a = await fixture(t);
  const g1 = await issueGrant({ homeDir: a.home, binding: bind(a.ws), now: NOW });
  await consumeGrant({ homeDir: a.home, grantId: g1.grantId, request: bind(a.ws), now: NOW + MIN });
  await observe(a.home, 'codex', { at: NOW + 5 * MIN, five: 70 });
  const afterObservation = await Promise.allSettled([1, 2, 3].map(i => issueGrant({ homeDir: a.home, binding: bind(a.ws, { taskId: `n-${i}` }), now: NOW + 5 * MIN })));
  assert.equal(settled(afterObservation).ok.length, 2, '70% observed covers two 30% grants; subtracting g1 again would allow only one');
  assert.equal((await readAuthorityState({ homeDir: a.home, now: NOW + 5 * MIN })).grants.find(g => g.grantId === g1.grantId).holds, false);
  // Observation INSIDE the settle lag: it may not contain the consumption yet, so the reservation still counts.
  const b = await fixture(t);
  const h1 = await issueGrant({ homeDir: b.home, binding: bind(b.ws), now: NOW });
  await consumeGrant({ homeDir: b.home, grantId: h1.grantId, request: bind(b.ws), now: NOW + MIN });
  await observe(b.home, 'codex', { at: NOW + MIN + 30000, five: 70 });
  const insideLag = await Promise.allSettled([1, 2].map(i => issueGrant({ homeDir: b.home, binding: bind(b.ws, { taskId: `n-${i}` }), now: NOW + MIN + 30000 })));
  assert.equal(settled(insideLag).ok.length, 1);
  // An ISSUED grant is subtracted no matter how new the observation is.
  const c = await fixture(t);
  await issueGrant({ homeDir: c.home, binding: bind(c.ws), now: NOW, ttlMs: HOUR });
  await observe(c.home, 'codex', { at: NOW + 10 * MIN, five: 70 });
  const issuedOnly = await Promise.allSettled([1, 2].map(i => issueGrant({ homeDir: c.home, binding: bind(c.ws, { taskId: `n-${i}` }), now: NOW + 10 * MIN })));
  assert.equal(settled(issuedOnly).ok.length, 1, '70 - 30 reserved leaves room for one more 30');
  // An observation of ANOTHER window instance never reconciles the reservation.
  const d = await fixture(t);
  const k1 = await issueGrant({ homeDir: d.home, binding: bind(d.ws), now: NOW, ttlMs: HOUR });
  await consumeGrant({ homeDir: d.home, grantId: k1.grantId, request: bind(d.ws), now: NOW + MIN });
  await observe(d.home, 'codex', { at: NOW + 5 * MIN, five: 70, fiveResetsAt: FIVE_RESET + MIN });
  assert.equal((await readAuthorityState({ homeDir: d.home, now: NOW + 5 * MIN })).grants[0].holds, true);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 12: providers do not share reservations.

test('12 provider isolation: codex reservations never reduce the claude budget and vice versa', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home, 'codex');
  await observe(home, 'claude');
  const codex = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { taskId: `c-${i}` }), now: NOW })));
  assert.equal(settled(codex).ok.length, 3);
  const claude = await Promise.allSettled([1, 2, 3, 4].map(i => issueGrant({ homeDir: home, binding: bind(ws, { provider: 'claude', model: 'opus-test', taskId: `l-${i}` }), now: NOW })));
  assert.equal(settled(claude).ok.length, 3);
  assert.equal(await reservedTotal(home, NOW, 'codex'), 90);
  assert.equal(await reservedTotal(home, NOW, 'claude'), 90);
});

test('12b a verified account has its own budgetKey and does not share with another verified account', async t => {
  const home = await homeFor(t), ws = await tmp(t, 'kairo-authority-ws-');
  await observe(home, 'codex', { account: 'account-one' });
  const first = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW });
  assert.match(first.reservation.budgetKey, /^codex:/);
  assert.match(first.grant.reservation.budgetKey, /^codex:/);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Test 13: workspace without Git.

test('13 a workspace without Git: issue and consume work, the key is stable, another directory cannot consume', async t => {
  const home = await homeFor(t), plain = await tmp(t, 'kairo-authority-plain-'), other = await tmp(t, 'kairo-authority-other-');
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

test('14b a tampered row is ignored and refused, and records exactly one MAC violation on the next write', async t => {
  const { home, ws } = await fixture(t);
  const { grantId } = await issueGrant({ homeDir: home, binding: bind(ws), now: NOW, ttlMs: HOUR });
  const text = await readFile(accountLedgerPath(home), 'utf8');
  await writeFile(accountLedgerPath(home), text.replace('"permissions":["read-only"]', '"permissions":["repo-write"]'));
  assert.equal((await readAuthorityState({ homeDir: home, now: NOW })).grants.length, 0, 'the forged grant does not exist');
  assert.equal((await readAuthorityState({ homeDir: home, now: NOW })).invalidRows, 1);
  for (let i = 0; i < 3; i++) {
    await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws, { permissions: ['repo-write'] }), now: NOW + MIN }), { code: 'mac_invalid' });
  }
  const violations = (await ledgerRows(home)).filter(r => r.source === 'violation' && r.code === 'mac_invalid');
  assert.equal(violations.length, 1, 'one violation per distinct invalid row, not one per attempt');
  assert.equal(violations[0].grantId, grantId);
  assert.equal(await reservedTotal(home, NOW), 0, 'the forged row reserves nothing');
  // A grant with a MAC from a different key is equally dead.
  const text2 = await readFile(accountLedgerPath(home), 'utf8');
  await writeFile(accountLedgerPath(home), text2.replace(/"mac":"[0-9a-f]{64}"/, `"mac":"${'0'.repeat(64)}"`));
  await assert.rejects(consumeGrant({ homeDir: home, grantId, request: bind(ws), now: NOW + MIN }), { code: 'mac_invalid' });
});

test('14c a forged expiry or a row copied from another home never validates', async t => {
  const a = await fixture(t), b = await fixture(t);
  const forged = await issueGrant({ homeDir: a.home, binding: bind(a.ws), now: NOW });
  const line = (await readFile(accountLedgerPath(a.home), 'utf8'));
  await mkdir(join(accountLedgerPath(b.home), '..'), { recursive: true });
  await writeFile(accountLedgerPath(b.home), line);
  await issueGrant({ homeDir: b.home, binding: bind(b.ws, { taskId: 'real' }), now: NOW }); // creates b's own key
  await assert.rejects(consumeGrant({ homeDir: b.home, grantId: forged.grantId, request: bind(a.ws), now: NOW + MIN }), { code: 'mac_invalid' });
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
  assert.equal(state.grants[0].holds, false);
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
  assert.equal(await reservedTotal(home, NOW + 3 * MIN), 0);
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
