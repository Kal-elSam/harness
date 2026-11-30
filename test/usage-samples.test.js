import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir, utimes, writeFile, rename, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOUR = 3600000;
const now = Date.parse('2026-10-22T12:00:00Z');
const usage = (at = now) => ({ status: 'measured', primary: { name: '5h', remainingPercent: 18, resetsAt: (at + HOUR) / 1000 }, secondary: { name: 'weekly', remainingPercent: 87, resetsAt: (at + 100 * HOUR) / 1000 } });
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-samples-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('sample store appends both normalized windows and isolates providers', async t => {
  const { appendUsageSamples, readUsageSamples, usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const home = await fixture(t);
  await appendUsageSamples(home, 'codex', usage(), { now: () => now });
  const first = await readFile(usageSamplesPath(home, 'codex'), 'utf8');
  await appendUsageSamples(home, 'codex', usage(), { now: () => now + 1000 });
  assert.ok((await readFile(usageSamplesPath(home, 'codex'), 'utf8')).startsWith(first));
  const rows = await readUsageSamples(home, 'codex', { now: () => now + 1000 });
  assert.equal(rows.length, 4);
  // The legacy fields are unchanged; provenance fields are additive (see test/quota-observations.test.js).
  assert.deepEqual(rows[0], { provider: 'codex', window: '5h', remainingPercent: 18, resetsAt: now + HOUR, timestamp: now,
    source: 'codex-app-server', kind: 'observed', observedAt: now, validUntil: now + 30 * 60000, account: { identity: 'unknown' } });
  assert.deepEqual(await readUsageSamples(home, 'claude', { now: () => now }), []);
});

test('store prunes after eight days, recovers stale locks and serializes concurrent appends', async t => {
  const { appendUsageSamples, readUsageSamples, usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const home = await fixture(t);
  await appendUsageSamples(home, 'codex', usage(now - 9 * 24 * HOUR), { now: () => now - 9 * 24 * HOUR });
  const lock = usageSamplesPath(home, 'codex') + '.lock';
  await mkdir(lock);
  await utimes(lock, new Date(now - 60000), new Date(now - 60000));
  await Promise.all(Array.from({ length: 5 }, () => appendUsageSamples(home, 'codex', usage(), { now: () => now })));
  const rows = await readUsageSamples(home, 'codex', { now: () => now });
  assert.equal(rows.length, 10);
  assert.equal((await readFile(usageSamplesPath(home, 'codex'), 'utf8')).trim().split('\n').length, 10);
});

test('store ignores unknown readings and model-only weekly limits; rejects path traversal', async t => {
  const { appendUsageSamples, readUsageSamples } = await import('../src/global/observability/usage-samples.js');
  const home = await fixture(t);
  await appendUsageSamples(home, 'claude', { windows: [
    { label: 'Current session', remainingPercent: 80, resetsAt: (now + HOUR) / 1000 },
    { label: 'Current week (all models)', remainingPercent: 17, resetsAt: (now + 100 * HOUR) / 1000 },
    { label: 'Current week (Sonnet only)', remainingPercent: 1, resetsAt: (now + 100 * HOUR) / 1000 }
  ] }, { now: () => now });
  await appendUsageSamples(home, 'claude', { status: 'unknown' }, { now: () => now });
  assert.equal((await readUsageSamples(home, 'claude', { now: () => now })).length, 2);
  await assert.rejects(appendUsageSamples(home, '../outside', usage(), { now: () => now }));
});

test('fresh service refresh records observations; cached polls do not; storage failures stay fail-open', async t => {
  const { readUsageSamples } = await import('../src/global/observability/usage-samples.js');
  const { createConversationService } = await import('../src/global/team/service.js');
  const home = await fixture(t);
  let clock = now;
  let reads = 0;
  const unknown = async () => ({ status: 'unknown', models: [], entries: [] });
  const service = createConversationService({
    homeDir: home, now: () => clock, resolveRoot: async () => home,
    enableProviderProbes: true, codexUsageTtlMs: 1000,
    listPlans: async () => [], listRunRecords: async () => [], recoverRuns: async () => {},
    inspectExecutionAdapters: () => [], inspectEngramIntegration: () => ({ status: 'unavailable' }),
    readCodexUsage: async () => { reads++; return usage(clock); }, readClaudeUsage: unknown,
    readCodexModels: unknown, readClaudeModels: unknown, readOpenCodeModels: unknown, readCursorModels: unknown,
    readArtificialAnalysisModels: unknown, readHuggingFaceLeaderboard: unknown,
    readGentleContext: async () => null, verifyClaudeSubscriptionAuth: unknown
  });
  await service.snapshot({ cwd: home });
  await service.snapshot({ cwd: home });
  assert.equal(reads, 1);
  assert.equal((await readUsageSamples(home, 'codex', { now: () => clock })).length, 2);
  clock += 1001;
  await service.snapshot({ cwd: home });
  assert.equal(reads, 2);
  assert.equal((await readUsageSamples(home, 'codex', { now: () => clock })).length, 4);
  // Replace the cache directory with a file: persistence must not break fresh usage.
  await rm(join(home, '.harness', 'sessions', 'usage-samples'), { recursive: true });
  await writeFile(join(home, '.harness', 'sessions', 'usage-samples'), 'unwritable cache');
  clock += 1001;
  const snapshot = await service.snapshot({ cwd: home });
  assert.equal(snapshot.usage.codex.primary.remainingPercent, 18);
});

test('out-of-order append acquisition cannot prune a newer observation', async t => {
  const { appendUsageSamples, readUsageSamples } = await import('../src/global/observability/usage-samples.js');
  const home = await fixture(t);
  await appendUsageSamples(home, 'codex', usage(now + 1000), { now: () => now + 1000 });
  await appendUsageSamples(home, 'codex', usage(now), { now: () => now });
  assert.equal((await readUsageSamples(home, 'codex', { now: () => now + 1000 })).length, 4);
});

test('stale-lock recovery under concurrent appends never throws and keeps every row (100 runs)', async () => {
  const { appendUsageSamples, readUsageSamples, usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const failures = [];
  for (let run = 0; run < 100; run++) {
    const home = await mkdtemp(join(tmpdir(), 'kairo-samples-'));
    try {
      const lock = usageSamplesPath(home, 'codex') + '.lock';
      await mkdir(lock, { recursive: true });
      await utimes(lock, new Date(now - 60000), new Date(now - 60000));
      await Promise.all(Array.from({ length: 5 }, () => appendUsageSamples(home, 'codex', usage(), { now: () => now })));
      const rows = await readUsageSamples(home, 'codex', { now: () => now });
      if (rows.length !== 10) failures.push(`run ${run}: ${rows.length} rows`);
    } catch (error) { failures.push(`run ${run}: ${error.message}`); }
    finally { await rm(home, { recursive: true, force: true }); }
  }
  assert.deepEqual(failures, []);
});

test('a writer that saw a stale lock never deletes a live lock taken in the meantime', async t => {
  const { appendUsageSamples, readUsageSamples, usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const home = await fixture(t);
  const path = usageSamplesPath(home, 'codex');
  const lock = path + '.lock';
  await mkdir(lock, { recursive: true }); // live lock: fresh mtime
  const liveStat = await stat(lock);
  let staleLooks = 0;
  let restored = false;
  const fsOps = {
    // The first two looks (loop and reclaim guard) report a stale snapshot, as if the lock seen then was replaced since.
    stat: async target => {
      if (target === lock && staleLooks++ < 2) return { ino: liveStat.ino + 1, mtimeMs: now - 60000 };
      return stat(target);
    },
    rename: async (from, to) => {
      await rename(from, to);
      if (to === lock) { restored = true; setTimeout(() => rmdir(lock).catch(() => {}), 60); }
    }
  };
  const rows = await appendUsageSamples(home, 'codex', usage(), { now: () => now, fsOps });
  assert.equal(restored, true, 'live lock must be restored, not deleted');
  assert.equal(rows.length, 2);
  assert.equal((await readUsageSamples(home, 'codex', { now: () => now })).length, 2);
});

// Regression: a reclaimer that crashed while holding the guard must not stall writers past the busy bound.
test('a fresh reclaim guard over a stale lock ends in the busy error within the retry bound', async t => {
  const { appendUsageSamples, usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const home = await fixture(t);
  const lock = usageSamplesPath(home, 'codex') + '.lock';
  await mkdir(lock, { recursive: true });
  await utimes(lock, new Date(now - 60000), new Date(now - 60000));
  await mkdir(lock + '.reclaim');
  await utimes(lock + '.reclaim', new Date(now), new Date(now));
  const started = Date.now();
  await assert.rejects(appendUsageSamples(home, 'codex', usage(), { now: () => now }), /Usage samples are busy/);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started}ms`);
});

test('an account-level denial is stored additively and old rows are unchanged', async t => {
  const { appendUsageSamples, readUsageSamples, usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const home = await fixture(t);
  const written = await appendUsageSamples(home, 'codex', usage(), { now: () => now });
  assert.ok(written.every(row => !('exhausted' in row)), 'no denial, no new field');
  const exhausted = await appendUsageSamples(home, 'codex', { ...usage(), status: 'exhausted' }, { now: () => now + 1000 });
  assert.ok(exhausted.length === 2 && exhausted.every(row => row.exhausted === true));
  const blocked = await appendUsageSamples(home, 'codex', { ...usage(), ordinaryUsageAllowed: false }, { now: () => now + 2000 });
  assert.ok(blocked.every(row => row.exhausted === true));
  const rows = await readUsageSamples(home, 'codex', { now: () => now + 3000 });
  assert.equal(rows.length, 6);
  // The legacy fields are unchanged; provenance fields are additive (see test/quota-observations.test.js).
  assert.deepEqual(rows[0], { provider: 'codex', window: '5h', remainingPercent: 18, resetsAt: now + HOUR, timestamp: now,
    source: 'codex-app-server', kind: 'observed', observedAt: now, validUntil: now + 30 * 60000, account: { identity: 'unknown' } });
  assert.equal(rows.filter(row => row.exhausted === true).length, 4);
  // Compaction keeps earlier lines byte for byte.
  const before = (await readFile(usageSamplesPath(home, 'codex'), 'utf8')).split('\n').slice(0, 2).join('\n');
  await appendUsageSamples(home, 'codex', usage(), { now: () => now + 4000 });
  assert.ok((await readFile(usageSamplesPath(home, 'codex'), 'utf8')).startsWith(before));
});

test('quotaFromSamples: samples without the field behave as before, a flagged sample is exhausted, a later probe supersedes it', async () => {
  const { quotaFromSamples } = await import('../src/global/team/preflight.js');
  const sample = (window, timestamp, extra = {}) => ({ provider: 'codex', window, remainingPercent: 40, resetsAt: now + 2 * HOUR, timestamp, ...extra });
  const quota = samples => quotaFromSamples({ samples, source: 'usage samples (codex)', nowMs: now });
  const legacy = quota([sample('5h', now - 1000), sample('weekly', now - 1000)]);
  assert.equal(legacy.available, true);
  assert.equal('exhausted' in legacy, false);
  const flagged = quota([sample('5h', now - 1000, { exhausted: true }), sample('weekly', now - 1000, { exhausted: true })]);
  assert.equal(flagged.available, false);
  assert.equal(flagged.exhausted, true);
  assert.ok(flagged.windows.every(window => window.remainingPercent === 40));
  const superseded = quota([sample('5h', now - 5000, { exhausted: true }), sample('weekly', now - 5000, { exhausted: true }),
    sample('5h', now - 1000), sample('weekly', now - 1000)]);
  assert.equal(superseded.available, true);
  assert.equal('exhausted' in superseded, false);
  // A flag on an older sample of one window does not survive a newer unflagged sample of that window.
  const mixed = quota([sample('5h', now - 5000, { exhausted: true }), sample('5h', now - 1000), sample('weekly', now - 1000)]);
  assert.equal(mixed.available, true);
});

test('observedWindowsFromRows applies the latestObservedWindows trust rule to rows already read', async t => {
  const { appendUsageSamples, readUsageSamples, latestObservedWindows, observedWindowsFromRows } = await import('../src/global/observability/usage-samples.js');
  const home = await fixture(t);
  await appendUsageSamples(home, 'codex', usage(), { now: () => now });
  const rows = await readUsageSamples(home, 'codex', { now: () => now + 1000 });
  assert.deepEqual(observedWindowsFromRows(rows, 'codex', now + 1000), await latestObservedWindows(home, 'codex', { now: () => now + 1000 }));
  assert.deepEqual(observedWindowsFromRows(rows, 'codex', now + 1000).map(w => w.state), ['observed', 'observed']);
  // Rows of another provider never count, and no rows are unknown.
  assert.deepEqual(observedWindowsFromRows(rows, 'claude', now + 1000).map(w => w.state), ['unknown', 'unknown']);
  assert.deepEqual(observedWindowsFromRows(undefined, 'codex', now).map(w => w.reason), ['no-observation', 'no-observation']);
});
