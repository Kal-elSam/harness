import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { estimateTaskCost, admit } from '../src/global/intelligence/task-admission.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendUsageSamples, appendObservedWindows, readUsageSamples, latestObservedWindows,
  normalizeSampleRow, usageSamplesPath, OBSERVATION_SOURCES, resolveObservationAccount,
} from '../src/global/observability/usage-samples.js';
import { computeAccountFingerprint } from '../src/global/observability/account-fingerprint.js';
import { readCodexUsage } from '../src/global/observability/codex-usage.js';
import { ROUTING_INPUT_CACHE_TTL_MS } from '../src/global/team/routing-input-cache.js';
import { buildStatuslineLine, persistClaudeRateLimits, runStatuslineCli } from '../src/global/team/statusline-cli.js';

const MIN = 60000;
const HOUR = 3600000;
const now = Date.parse('2026-10-22T12:00:00Z');
const codexUsage = (at = now) => ({
  status: 'measured',
  primary: { name: '5h', remainingPercent: 18, resetsAt: (at + HOUR) / 1000 },
  secondary: { name: 'weekly', remainingPercent: 87, resetsAt: (at + 100 * HOUR) / 1000 },
});
const claudeLimits = (at = now) => ({
  five_hour: { used_percentage: 13, resets_at: (at + HOUR) / 1000 },
  seven_day: { used_percentage: 40, resets_at: (at + 100 * HOUR) / 1000 },
});
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-quota-obs-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}
async function seedRaw(home, provider, rows) {
  const path = usageSamplesPath(home, provider);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}
const row = (window, extra = {}) => ({
  provider: 'codex', window, remainingPercent: 40, resetsAt: now + 2 * HOUR, timestamp: now - MIN,
  source: 'codex-app-server', kind: 'observed', observedAt: now - MIN, validUntil: now + 20 * MIN,
  account: { identity: 'unknown' }, ...extra,
});
const byWindow = states => Object.fromEntries(states.map(s => [s.window, s]));

test('legacy rows read back unchanged, are labelled legacy and are never availability proof', async t => {
  const home = await fixture(t);
  const legacy = [
    { provider: 'codex', window: '5h', remainingPercent: 70, resetsAt: now + HOUR, timestamp: now - MIN },
    { provider: 'codex', window: 'weekly', remainingPercent: 70, resetsAt: now + HOUR, timestamp: now - MIN },
  ];
  await seedRaw(home, 'codex', legacy);
  assert.deepEqual(await readUsageSamples(home, 'codex', { now: () => now }), legacy);
  assert.deepEqual(normalizeSampleRow(legacy[0]).source, 'legacy');
  assert.deepEqual(normalizeSampleRow(legacy[0]).kind, 'legacy');
  const states = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }));
  for (const window of ['5h', 'weekly']) {
    assert.equal(states[window].state, 'unknown');
    assert.equal(states[window].remainingPercent, null);
  }
});

test('a row with a source and no kind reads back as observed', () => {
  const normalized = normalizeSampleRow({ provider: 'codex', window: '5h', source: 'codex-app-server' });
  assert.equal(normalized.kind, 'observed');
  assert.equal(normalizeSampleRow({ source: 'x', kind: 'bogus' }).kind, 'invalid');
});

test('codex append stamps source, kind, observedAt, validUntil and an unknown account', async t => {
  const home = await fixture(t);
  const rows = await appendUsageSamples(home, 'codex', { ...codexUsage(), observedAt: now - 5000 }, { now: () => now });
  assert.equal(rows.length, 2);
  for (const written of rows) {
    assert.equal(written.source, 'codex-app-server');
    assert.equal(written.kind, 'observed');
    assert.equal(written.observedAt, now - 5000);
    assert.equal(written.timestamp, now);
    assert.equal(written.validUntil, Math.min(now - 5000 + ROUTING_INPUT_CACHE_TTL_MS, written.resetsAt));
    assert.deepEqual(written.account, { identity: 'unknown' });
  }
  const states = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }));
  assert.equal(states['5h'].state, 'observed');
  assert.equal(states['5h'].remainingPercent, 18);
  assert.equal(states.weekly.remainingPercent, 87);
});

test('validUntil never outlives the reset and observedAt falls back to the append time', async t => {
  const home = await fixture(t);
  const soon = { ...codexUsage(), primary: { name: '5h', remainingPercent: 18, resetsAt: (now + 5 * MIN) / 1000 } };
  const rows = await appendUsageSamples(home, 'codex', soon, { now: () => now });
  const five = rows.find(r => r.window === '5h');
  assert.equal(five.observedAt, now);
  assert.equal(five.validUntil, now + 5 * MIN);
  assert.equal(rows.find(r => r.window === 'weekly').validUntil, now + ROUTING_INPUT_CACHE_TTL_MS);
});

test('an account fingerprint is reused when provided and the raw identifier is never stored', async t => {
  const home = await fixture(t);
  const rows = await appendUsageSamples(home, 'codex', codexUsage(), { now: () => now, accountIdentifier: 'Person@Example.com|org-1' });
  const expected = computeAccountFingerprint('Person@Example.com|org-1');
  assert.ok(expected);
  assert.ok(rows.every(r => r.account.identity === 'verified' && r.account.fingerprint === expected && Object.keys(r.account).length === 2));
  const text = await readFile(usageSamplesPath(home, 'codex'), 'utf8');
  assert.doesNotMatch(text, /example\.com|org-1/i);
  const unbound = await appendObservedWindows(home, 'claude', [{ window: '5h', remainingPercent: 50, resetsAt: now + HOUR }], { now: () => now, accountIdentifier: '   ', source: 'claude-statusline' });
  assert.deepEqual(unbound[0].account, { identity: 'unknown' });
});

test('readCodexUsage stamps the fetch time as observedAt without changing other fields', async () => {
  const stdout = new EventEmitter();
  const child = new EventEmitter();
  child.stdout = stdout;
  child.stdin = { write(raw) {
    const request = JSON.parse(raw);
    if (request.method === 'initialize') setTimeout(() => stdout.emit('data', `${JSON.stringify({ id: request.id, result: {} })}\n`), 0);
    else setTimeout(() => stdout.emit('data', `${JSON.stringify({ id: request.id, result: { ordinaryUsageAllowed: true,
      rateLimits: { primary: { usedPercent: 6, resetsAt: 1789173666 } } } })}\n`), 0);
  } };
  child.kill = () => {};
  const result = await readCodexUsage({ spawn: () => child, now: () => 1234567 });
  assert.equal(result.status, 'measured');
  assert.equal(result.observedAt, 1234567);
  assert.equal(result.primary.remainingPercent, 94);
});

test('claude statusline persists both windows with provenance and an unknown account', async t => {
  const home = await fixture(t);
  const written = await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: home, now: () => now });
  assert.equal(written.length, 2);
  const states = byWindow(await latestObservedWindows(home, 'claude', { now: () => now }));
  assert.equal(states['5h'].remainingPercent, 87);
  assert.equal(states.weekly.remainingPercent, 60);
  const stored = await readUsageSamples(home, 'claude', { now: () => now });
  for (const r of stored) {
    assert.equal(r.source, 'claude-statusline');
    assert.equal(r.kind, 'observed');
    assert.equal(r.observedAt, now);
    assert.equal(r.validUntil, now + ROUTING_INPUT_CACHE_TTL_MS);
    assert.deepEqual(r.account, { identity: 'unknown' });
  }
  assert.equal(stored.find(r => r.window === 'weekly').validUntil, now + ROUTING_INPUT_CACHE_TTL_MS);
  assert.equal(stored.find(r => r.window === '5h').resetsAt, now + HOUR);
});

test('statusline reset units: seconds and milliseconds normalize; missing or past resets drop the window', async t => {
  const home = await fixture(t);
  const limits = {
    five_hour: { used_percentage: 10, resets_at: now + HOUR }, // milliseconds
    seven_day: { used_percentage: 20, resets_at: (now - MIN) / 1000 }, // already reset
  };
  const written = await persistClaudeRateLimits({ rate_limits: limits }, { homeDir: home, now: () => now });
  assert.deepEqual(written.map(r => [r.window, r.resetsAt]), [['5h', now + HOUR]]);
  assert.deepEqual(await persistClaudeRateLimits({ rate_limits: { five_hour: { used_percentage: 10 } } }, { homeDir: home, now: () => now }), []);
  assert.deepEqual(await persistClaudeRateLimits({ rate_limits: { five_hour: { used_percentage: 'x', resets_at: (now + HOUR) / 1000 } } }, { homeDir: home, now: () => now }), []);
  assert.deepEqual(await persistClaudeRateLimits({}, { homeDir: home, now: () => now }), []);
  assert.deepEqual(await persistClaudeRateLimits(null, { homeDir: home, now: () => now }), []);
});

test('statusline dedupes a write under 60 seconds old with the same percent, but not a changed percent or an older row', async t => {
  const home = await fixture(t);
  const at = { now: () => now };
  assert.equal((await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: home, ...at })).length, 2);
  assert.equal((await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: home, now: () => now + 59_000 })).length, 0);
  const changed = claudeLimits();
  changed.five_hour.used_percentage = 14;
  const wrote = await persistClaudeRateLimits({ rate_limits: changed }, { homeDir: home, now: () => now + 59_000 });
  assert.deepEqual(wrote.map(r => r.window), ['5h']);
  assert.equal((await persistClaudeRateLimits({ rate_limits: changed }, { homeDir: home, now: () => now + 59_000 + 60_000 })).length, 2);
  assert.equal((await readFile(usageSamplesPath(home, 'claude'), 'utf8')).trim().split('\n').length, 5);
});

test('expired, reset-passed, exhausted, estimated and attributed rows are never reported as available percent', async t => {
  const home = await fixture(t);
  await seedRaw(home, 'codex', [row('5h', { validUntil: now - 1 })]);
  assert.equal(byWindow(await latestObservedWindows(home, 'codex', { now: () => now }))['5h'].state, 'stale');
  await seedRaw(home, 'codex', [row('5h', { validUntil: now + 20 * MIN, resetsAt: now + 10 * MIN })]);
  assert.equal(byWindow(await latestObservedWindows(home, 'codex', { now: () => now + 11 * MIN }))['5h'].state, 'stale');
  assert.equal(byWindow(await latestObservedWindows(home, 'codex', { now: () => now }))['5h'].state, 'observed');
  await seedRaw(home, 'codex', [row('5h', { exhausted: true })]);
  const exhausted = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }))['5h'];
  assert.equal(exhausted.state, 'exhausted');
  assert.equal(exhausted.remainingPercent, null);
  for (const kind of ['estimated', 'attributed']) {
    await seedRaw(home, 'codex', [row('5h', { kind }), row('weekly', { kind })]);
    const states = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }));
    for (const window of ['5h', 'weekly']) {
      assert.equal(states[window].state, 'unknown');
      assert.equal(states[window].remainingPercent, null);
    }
  }
});

test('a newer estimated or legacy row does not erase an older valid observation, and the newest observation wins', async t => {
  const home = await fixture(t);
  await seedRaw(home, 'codex', [
    row('5h', { remainingPercent: 60, observedAt: now - 5 * MIN, timestamp: now - 5 * MIN }),
    row('5h', { remainingPercent: 30, observedAt: now - 2 * MIN, timestamp: now - 2 * MIN }),
    row('5h', { remainingPercent: 99, kind: 'estimated', observedAt: now - MIN, timestamp: now - MIN }),
  ]);
  const five = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }))['5h'];
  assert.equal(five.state, 'observed');
  assert.equal(five.remainingPercent, 30);
  assert.equal(five.source, 'codex-app-server');
});

test('latestObservedWindows reports every window explicitly, including when nothing is stored', async t => {
  const home = await fixture(t);
  const states = await latestObservedWindows(home, 'codex', { now: () => now });
  assert.deepEqual(states.map(s => [s.window, s.state, s.remainingPercent]), [['5h', 'unknown', null], ['weekly', 'unknown', null]]);
});

test('statusline text is identical whether or not Claude windows carry a reset time', async t => {
  const home = await fixture(t);
  const base = { model: { display_name: 'Opus 5.5' }, context_window: { remaining_percentage: 72.4 } };
  const without = await buildStatuslineLine({ ...base, rate_limits: { five_hour: { used_percentage: 13 }, seven_day: { used_percentage: 40 } } }, { homeDir: home, now: () => now, resolveRoot: async () => null });
  const withReset = await buildStatuslineLine({ ...base, rate_limits: claudeLimits() }, { homeDir: home, now: () => now, resolveRoot: async () => null });
  assert.equal(withReset, without);
  assert.match(without, /Claude 5h 87% · week 60%/);
});

test('runStatuslineCli prints the same line and persists the observation; a store failure never changes the output', async t => {
  const home = await fixture(t);
  const input = JSON.stringify({ model: { display_name: 'Opus 5.5' }, rate_limits: claudeLimits(now) });
  const run = async dir => {
    const out = [];
    const line = await runStatuslineCli({}, { homeDir: dir, now: () => now, resolveRoot: async () => null, readStdin: async () => input, log: l => out.push(l) });
    return { line, out };
  };
  const ok = await run(home);
  assert.equal((await readUsageSamples(home, 'claude', { now: () => now })).length, 2);
  const blocker = join(home, 'a-file');
  await writeFile(blocker, 'not a directory');
  const failed = await run(blocker);
  assert.equal(failed.line, ok.line);
  assert.deepEqual(failed.out, ok.out);
});

test('persistClaudeRateLimits never throws on an unwritable store, a throwing injected writer or a hung writer', async t => {
  const home = await fixture(t);
  const blocker = join(home, 'a-file');
  await writeFile(blocker, 'not a directory');
  assert.deepEqual(await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: blocker, now: () => now }), []);
  assert.deepEqual(await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: home, now: () => now,
    recordObservedWindows: async () => { throw new Error('boom'); } }), []);
  const started = Date.now();
  const keepAlive = setInterval(() => {}, 1000); // the production timeout is unref'd; keep the test loop alive
  try {
    assert.deepEqual(await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: home, now: () => now, persistTimeoutMs: 30,
      recordObservedWindows: () => new Promise(() => {}) }), []);
  } finally { clearInterval(keepAlive); }
  assert.ok(Date.now() - started < 1000);
});

test('persistClaudeRateLimits writes only when a home directory resolves', async () => {
  assert.deepEqual(await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: '', now: () => now }), []);
  assert.deepEqual(await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: null, resolveHome: () => null, now: () => now }), []);
});

test('concurrent codex and statusline appends do not corrupt the store', async t => {
  const home = await fixture(t);
  await Promise.all(Array.from({ length: 5 }, () => appendUsageSamples(home, 'codex', codexUsage(), { now: () => now })));
  assert.equal((await readUsageSamples(home, 'codex', { now: () => now })).length, 10);
  await Promise.all(Array.from({ length: 5 }, (_, i) => appendObservedWindows(home, 'claude',
    [{ window: '5h', remainingPercent: 50 - i, resetsAt: now + HOUR }], { now: () => now, source: 'claude-statusline' })));
  const lines = (await readFile(usageSamplesPath(home, 'claude'), 'utf8')).trim().split('\n');
  assert.ok(lines.length >= 1 && lines.length <= 5);
  assert.ok(lines.every(line => JSON.parse(line).source === 'claude-statusline'));
});

test('previous behavior holds: legacy fields, exhausted flag and window filtering are unchanged by the stamps', async t => {
  const home = await fixture(t);
  const rows = await appendUsageSamples(home, 'codex', { ...codexUsage(), status: 'exhausted' }, { now: () => now });
  assert.deepEqual(rows.map(({ provider, window, remainingPercent, resetsAt, timestamp, exhausted }) => ({ provider, window, remainingPercent, resetsAt, timestamp, exhausted })), [
    { provider: 'codex', window: '5h', remainingPercent: 18, resetsAt: now + HOUR, timestamp: now, exhausted: true },
    { provider: 'codex', window: 'weekly', remainingPercent: 87, resetsAt: now + 100 * HOUR, timestamp: now, exhausted: true },
  ]);
  assert.deepEqual(await appendUsageSamples(home, 'codex', { status: 'unknown' }, { now: () => now }), []);
  await assert.rejects(appendUsageSamples(home, '../outside', codexUsage(), { now: () => now }));
});

// ---- Closing corrections: closed vocabulary, account identity, shared budget, four states, attribution guard.

const verified = fingerprint => ({ identity: 'verified', fingerprint });

test('the source vocabulary is closed: only registered sources for their own provider are trusted', async t => {
  assert.deepEqual(Object.keys(OBSERVATION_SOURCES).sort(), ['claude-statusline', 'claude-usage', 'codex-app-server']);
  assert.deepEqual(OBSERVATION_SOURCES['claude-statusline'], { provider: 'claude', attributable: false });
  assert.deepEqual(OBSERVATION_SOURCES['codex-app-server'], { provider: 'codex', attributable: true });
  const home = await fixture(t);
  const window = [{ window: '5h', remainingPercent: 50, resetsAt: now + HOUR }];
  assert.deepEqual(await appendObservedWindows(home, 'claude', window, { now: () => now }), []);
  assert.deepEqual(await appendObservedWindows(home, 'claude', window, { now: () => now, source: 'made-up' }), []);
  assert.deepEqual(await appendObservedWindows(home, 'claude', window, { now: () => now, source: 'codex-app-server' }), [], 'provider must match');
  assert.deepEqual(await appendObservedWindows(home, 'codex', window, { now: () => now, source: 'claude-statusline' }), []);
  await assert.rejects(readFile(usageSamplesPath(home, 'claude'), 'utf8'), { code: 'ENOENT' });
  assert.equal((await appendObservedWindows(home, 'claude', window, { now: () => now, source: 'claude-statusline' })).length, 1);
});

test('appendUsageSamples records the registered probe source of codex and claude; other providers are unregistered and prove nothing', async t => {
  const home = await fixture(t);
  assert.ok((await appendUsageSamples(home, 'codex', codexUsage(), { now: () => now })).every(r => r.source === 'codex-app-server'));
  // Stage 02 Unit 2: the Claude /usage probe (claude -p "/usage", a real zero-cost read) is a registered source, exactly like the Codex
  // app-server probe; before, its rows were written as 'unregistered' and the Claude quota stayed unknown under the trusted rule.
  const claude = await appendUsageSamples(home, 'claude', codexUsage(), { now: () => now });
  assert.ok(claude.length === 2 && claude.every(r => r.source === 'claude-usage' && r.kind === 'observed'));
  assert.deepEqual(OBSERVATION_SOURCES['claude-usage'], { provider: 'claude', attributable: true });
  const claudeStates = await latestObservedWindows(home, 'claude', { now: () => now });
  assert.deepEqual(claudeStates.map(s => [s.window, s.state, s.source]), [['5h', 'observed', 'claude-usage'], ['weekly', 'observed', 'claude-usage']]);
  // A registered label of another provider is not accepted either, and a provider without a registered source stays unregistered.
  assert.ok((await appendUsageSamples(home, 'opencode-go', codexUsage(), { now: () => now, source: 'codex-app-server' })).every(r => r.source === 'unregistered'));
  assert.ok((await appendUsageSamples(home, 'opencode-go', codexUsage(), { now: () => now + 2 * MIN, source: 'claude-usage' })).every(r => r.source === 'unregistered'));
  const states = await latestObservedWindows(home, 'opencode-go', { now: () => now + 2 * MIN });
  assert.ok(states.every(s => s.state === 'unknown' && s.remainingPercent === null));
});

test('unregistered, unknown-label and legacy rows are never observed', async t => {
  const home = await fixture(t);
  for (const source of ['unregistered', 'invented-label', 'legacy', 'claude-statusline']) { // the last belongs to provider claude, not codex
    await seedRaw(home, 'codex', [row('5h', { source }), row('weekly', { source })]);
    const states = await latestObservedWindows(home, 'codex', { now: () => now });
    assert.ok(states.every(s => s.state === 'unknown' && s.remainingPercent === null), source);
  }
  assert.equal(normalizeSampleRow({ source: 'invented-label', kind: 'observed' }).source, 'invented-label');
});

test('account identity is verified only with a fingerprint and never stores the raw identifier', () => {
  assert.deepEqual(resolveObservationAccount(undefined), { identity: 'unknown' });
  assert.deepEqual(resolveObservationAccount('   '), { identity: 'unknown' });
  assert.deepEqual(resolveObservationAccount(42), { identity: 'unknown' });
  const account = resolveObservationAccount('Person@Example.com');
  assert.deepEqual(account, { identity: 'verified', fingerprint: computeAccountFingerprint('Person@Example.com') });
  assert.doesNotMatch(JSON.stringify(account), /person|example/i);
});

test('shared budget: the minimum across two verified accounts, provider-shared scope, budgetKey and account count', async t => {
  const home = await fixture(t);
  await seedRaw(home, 'codex', [
    row('5h', { remainingPercent: 70, account: verified('aaa') }),
    row('5h', { remainingPercent: 35, account: verified('bbb'), observedAt: now - 2 * MIN, timestamp: now - 2 * MIN }),
    row('weekly', { remainingPercent: 70, account: verified('aaa') }),
  ]);
  const states = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }));
  assert.equal(states['5h'].state, 'observed');
  assert.equal(states['5h'].remainingPercent, 35);
  assert.deepEqual(states['5h'].budget, { scope: 'provider-shared', budgetKey: 'codex', accounts: 2 });
  assert.deepEqual(states.weekly.budget, { scope: 'account', budgetKey: 'codex:aaa', accounts: 1 });
  assert.equal(states.weekly.remainingPercent, 70);
});

test('shared budget: a verified account plus unknown rows is provider-shared and takes the minimum; a lone unknown is never account scope', async t => {
  const home = await fixture(t);
  await seedRaw(home, 'codex', [
    row('5h', { remainingPercent: 80, account: verified('aaa') }),
    row('5h', { remainingPercent: 55, account: { identity: 'unknown' }, observedAt: now - 3 * MIN, timestamp: now - 3 * MIN }),
    row('weekly', { remainingPercent: 60, account: { identity: 'unknown' } }),
  ]);
  const states = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }));
  assert.equal(states['5h'].remainingPercent, 55);
  assert.deepEqual(states['5h'].budget, { scope: 'provider-shared', budgetKey: 'codex', accounts: 2 });
  assert.deepEqual(states.weekly.budget, { scope: 'provider-shared', budgetKey: 'codex', accounts: 1 });
});

test('only the latest row per account counts, and a newer reading of the same account replaces its older one', async t => {
  const home = await fixture(t);
  await seedRaw(home, 'codex', [
    // F10: an older reading of a PREVIOUS window instance (different resetsAt) never lowers the current one.
    row('5h', { remainingPercent: 10, account: verified('aaa'), observedAt: now - 9 * MIN, timestamp: now - 9 * MIN, resetsAt: now + HOUR }),
    row('5h', { remainingPercent: 65, account: verified('aaa') }),
  ]);
  const five = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }))['5h'];
  assert.equal(five.remainingPercent, 65);
  assert.deepEqual(five.budget, { scope: 'account', budgetKey: 'codex:aaa', accounts: 1 });
});

test('F10 one bucket takes the MINIMUM over the live rows of the latest window instance: two unknown accounts keep 10 after 10 then 100', async t => {
  const home = await fixture(t);
  await seedRaw(home, 'codex', [
    row('5h', { remainingPercent: 10, observedAt: now - 5 * MIN, timestamp: now - 5 * MIN }),
    row('5h', { remainingPercent: 100, observedAt: now - MIN, timestamp: now - MIN }),
    row('weekly', { remainingPercent: 70 }),
  ]);
  const states = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }));
  assert.equal(states['5h'].state, 'observed');
  assert.equal(states['5h'].remainingPercent, 10);
  assert.equal(states['5h'].observedAt, now - MIN, 'the evidence timestamp is still the latest row');
  assert.deepEqual(states['5h'].budget, { scope: 'provider-shared', budgetKey: 'codex', accounts: 1 });
});

test('F10 a verified account keeps its lowest live reading of the window instance, and a row past its validity does not count', async t => {
  const home = await fixture(t);
  await seedRaw(home, 'codex', [
    row('5h', { remainingPercent: 40, account: verified('aaa'), observedAt: now - 20 * MIN, timestamp: now - 20 * MIN, validUntil: now - 10 * MIN }),
    row('5h', { remainingPercent: 55, account: verified('aaa'), observedAt: now - 8 * MIN, timestamp: now - 8 * MIN }),
    row('5h', { remainingPercent: 52, account: verified('aaa'), observedAt: now - 2 * MIN, timestamp: now - 2 * MIN }),
    row('weekly', { remainingPercent: 70, account: verified('aaa') }),
  ]);
  const five = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }))['5h'];
  assert.equal(five.remainingPercent, 52, 'monotonic within an instance: the live minimum equals the latest');
  assert.equal(five.budget.budgetKey, 'codex:aaa');
});

test('exactly four states; exhausted from any account in scope beats observed from another', async t => {
  const home = await fixture(t);
  const stateOf = async (rows, at = now) => {
    await seedRaw(home, 'codex', rows);
    return byWindow(await latestObservedWindows(home, 'codex', { now: () => at }))['5h'];
  };
  const seen = new Set();
  const record = result => { seen.add(result.state); return result; };
  const mixed = record(await stateOf([
    row('5h', { remainingPercent: 90, account: verified('aaa') }),
    row('5h', { remainingPercent: 5, exhausted: true, account: verified('bbb') }),
  ]));
  assert.equal(mixed.state, 'exhausted');
  assert.equal(mixed.remainingPercent, null);
  assert.deepEqual(mixed.budget, { scope: 'provider-shared', budgetKey: 'codex', accounts: 2 });
  assert.equal(record(await stateOf([row('5h')])).state, 'observed');
  const ttl = record(await stateOf([row('5h', { validUntil: now - 1 })]));
  assert.deepEqual([ttl.state, ttl.reason, ttl.remainingPercent], ['stale', 'ttl-expired', null]);
  const reset = record(await stateOf([row('5h', { resetsAt: now - 1, timestamp: now - 2 * MIN })]));
  assert.deepEqual([reset.state, reset.reason], ['stale', 'reset-passed']);
  assert.equal(record(await stateOf([row('5h', { kind: 'estimated' })])).state, 'unknown');
  assert.deepEqual([...seen].sort(), ['exhausted', 'observed', 'stale', 'unknown']);
  // A stale exhausted row is not a live denial, and it is never availability either.
  assert.equal((await stateOf([row('5h', { exhausted: true, validUntil: now - 1 })])).state, 'stale');
});

test('an account whose latest evidence is stale does not poison live evidence of another account', async t => {
  const home = await fixture(t);
  await seedRaw(home, 'codex', [
    row('5h', { remainingPercent: 42, account: verified('aaa') }),
    row('5h', { remainingPercent: 3, account: verified('bbb'), validUntil: now - 1, observedAt: now - 40 * MIN, timestamp: now - 40 * MIN }),
  ]);
  const five = byWindow(await latestObservedWindows(home, 'codex', { now: () => now }))['5h'];
  assert.deepEqual([five.state, five.remainingPercent], ['observed', 42]);
  assert.deepEqual(five.budget, { scope: 'account', budgetKey: 'codex:aaa', accounts: 1 });
});

test('claude statusline rows are visible to pacing readers (observation) and read back observed for provider claude', async t => {
  const home = await fixture(t);
  await persistClaudeRateLimits({ rate_limits: claudeLimits() }, { homeDir: home, now: () => now });
  assert.equal((await readUsageSamples(home, 'claude', { now: () => now })).length, 2);
  const states = byWindow(await latestObservedWindows(home, 'claude', { now: () => now }));
  assert.deepEqual(states['5h'].budget, { scope: 'provider-shared', budgetKey: 'claude', accounts: 1 });
  assert.equal(states['5h'].remainingPercent, 87);
});

// estimateTaskCost: attribution guard.
function costFixture(provider, source, count = 3) {
  const ledger = [], samples = [];
  const reset = now + 20 * HOUR;
  for (let i = 0; i < count; i++) {
    const start = now + i * HOUR, end = start + 10 * MIN;
    ledger.push({ adapterId: provider, modelId: 'm', role: 'Builder', at: start, endAt: end, status: 'completed' });
    const extra = source ? { source, kind: 'observed' } : {};
    samples.push({ provider, window: '5h', remainingPercent: 90 - i * 10, resetsAt: reset, timestamp: start - 1000, ...extra });
    samples.push({ provider, window: '5h', remainingPercent: 84 - i * 10, resetsAt: reset, timestamp: end + 1000, ...extra });
  }
  return { ledger, samples };
}
function denseStatusline(provider, from, to) {
  const rows = [];
  for (let at = from; at <= to; at += MIN) {
    rows.push({ provider, window: '5h', remainingPercent: Math.max(1, 95 - Math.floor((at - from) / MIN) / 3), resetsAt: now + 20 * HOUR,
      timestamp: at, source: 'claude-statusline', kind: 'observed', observedAt: at, validUntil: at + 30 * MIN, account: { identity: 'unknown' } });
  }
  return rows;
}

test('estimateTaskCost keeps legacy and codex-app-server pairs exactly as before', () => {
  for (const source of [undefined, 'codex-app-server']) {
    const { ledger, samples } = costFixture('codex', source);
    const result = estimateTaskCost({ role: 'Builder', ledger, samples });
    assert.equal(result.byProvider.codex.observations, 3, String(source));
    assert.equal(result.byProvider.codex.withoutHistory, false);
    assert.equal(result.byProvider.codex.fiveHourPercent, 6);
  }
});

test('estimateTaskCost ignores dense claude-statusline rows and unregistered rows: output is identical with and without them', () => {
  const { ledger, samples } = costFixture('claude', 'claude-statusline');
  const dense = denseStatusline('claude', now - HOUR, now + 4 * HOUR);
  const base = estimateTaskCost({ role: 'Builder', ledger, samples: [] });
  assert.deepEqual(estimateTaskCost({ role: 'Builder', ledger, samples: [...samples, ...dense] }), base);
  assert.deepEqual(estimateTaskCost({ role: 'Builder', ledger, samples: costFixture('claude', 'unregistered').samples }), base);
  assert.equal(base.byProvider.claude.withoutHistory, true);
  // Adding dense statusline rows to a codex history changes nothing either.
  const codex = costFixture('codex', 'codex-app-server');
  const without = estimateTaskCost({ role: 'Builder', ledger: codex.ledger, samples: codex.samples });
  assert.deepEqual(estimateTaskCost({ role: 'Builder', ledger: codex.ledger, samples: [...codex.samples, ...dense, ...denseStatusline('codex', now, now + 3 * HOUR)] }), without);
});

test('admit takes capacity from the quota windows it is given, never from usage samples', async () => {
  const { readFile: read } = await import('node:fs/promises');
  const stale = { quotaWindows: [
    { kind: '5h', remainingPercent: 90, resetsAtIso: new Date(now - MIN).toISOString() },
    { kind: 'weekly', remainingPercent: 90, resetsAtIso: new Date(now + 24 * HOUR).toISOString() },
  ] };
  const fresh = costFixture('codex', 'codex-app-server').samples.map(r => ({ ...r, remainingPercent: 99 }));
  const decision = admit({ candidate: { adapterId: 'codex' }, cost: { fiveHourPercent: 10 }, capacity: stale, now, samples: fresh });
  assert.equal(decision.admitted, false);
  assert.match(decision.reason, /unknown; refresh quota inputs/);
  const source = await read(new URL('../src/global/intelligence/task-admission.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /readUsageSamples|latestObservedWindows/);
  // Stage 02 Unit 2: the 10/30/40 tier defaults are gone; without history the amount is unknown, never a constant.
  const tiers = ['Explorer', 'Builder', 'Architect'].map(role => estimateTaskCost({ role }).defaultCost.fiveHourPercent);
  assert.deepEqual(tiers, [null, null, null]);
});
