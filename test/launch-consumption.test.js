// kairo.consumption/v1: passive, per-execution consumption. Observed values come only from a provider artifact joined by an exact id;
// quota snapshot deltas are never per-launch consumption unless exactly one recorded launch overlaps; nothing here changes quota policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs, runCli } from '../src/cli.js';
import { readLaunchLedger, launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { usageSamplesPath } from '../src/global/observability/usage-samples.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import {
  CONSUMPTION_SCHEMA, CONSUMPTION_LEGEND, buildConsumption, collectConsumption, consumptionPath, readConsumption, validateConsumptionRow,
} from '../src/global/team/launch-consumption.js';

const NOW = Date.parse('2026-11-19T12:00:00.000Z');
const ms = minutes => NOW - minutes * 60000;
const iso = minutes => new Date(ms(minutes)).toISOString();
const ID = n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const THREAD = '019ae5a6-1111-7222-8333-444455556666';
const SECRET = 'PRIVATE_PROMPT_MARKER_do_not_store';
const WEEK = 7 * 86400000;
const sample = (window, percent, minutes, resetsAt = window === '5h' ? NOW + 2 * 3600000 : NOW + 3 * 86400000, provider = 'claude') =>
  ({ provider, window, remainingPercent: percent, resetsAt, timestamp: ms(minutes) });
const launched = (n, minutes, extra = {}) => ({ at: iso(minutes), role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'sonnet', source: 'launch', executionId: ID(n), ...extra });
const outcome = (n, minutes, extra = {}) => ({ at: iso(minutes), role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'sonnet', source: 'outcome', executionId: ID(n), status: 'completed', ...extra });
const base = (extra = {}) => ({ executionId: ID(1), provider: 'claude', launchAt: ms(30), outcomeAt: ms(20), collectedAt: NOW, ...extra });
const MEASURED = { source: 'codex_rollout', tokens: { input: 40, output: 20, cacheRead: 10, cacheWrite: 2, reasoning: 1 }, model: null, ref: `rollout-2026-11-19T10-00-00-${THREAD}.jsonl` };

// ---- buildConsumption: the attribution rule ----

test('no measurement at all: tokens are null (never zero), the source is unknown and confidence is none', () => {
  const row = buildConsumption(base());
  assert.equal(row.schema, CONSUMPTION_SCHEMA);
  assert.equal(row.tokens, null);
  assert.equal(row.tokenSource, 'unknown');
  assert.equal(row.measuredBy, 'none');
  assert.equal(row.attributionConfidence, 'none');
  assert.deepEqual(row.model, { reported: null });
  assert.equal(row.quota.delta, null);
  assert.deepEqual(validateConsumptionRow(row), []);
});

test('exactly one launch, bracketing samples and a delta of at least one point: an observed quota delta, never tokens', () => {
  const row = buildConsumption(base({ samples: [sample('weekly', 55, 31), sample('weekly', 53, 19)] }));
  assert.deepEqual(row.quota.delta, { points: 2, window: 'weekly', attribution: 'observed_quota_delta' });
  assert.deepEqual(row.quota.before, { provider: 'claude', window: 'weekly', remainingPercent: 55, sampleAt: iso(31) });
  assert.deepEqual(row.quota.after, { provider: 'claude', window: 'weekly', remainingPercent: 53, sampleAt: iso(19) });
  assert.deepEqual(row.concurrency, { overlappingLaunches: 0, ids: [] });
  assert.equal(row.tokens, null, 'a quota delta is never copied into tokens');
  assert.equal(row.tokenSource, 'unknown');
  assert.equal(row.attributionConfidence, 'none');
  assert.deepEqual(validateConsumptionRow(row), []);
});

test('the single-overlap rule needs a sample at or before the launch AND one at or after the outcome', () => {
  for (const samples of [[sample('weekly', 55, 31)], [sample('weekly', 53, 19)], [sample('weekly', 55, 29), sample('weekly', 53, 19)], [sample('weekly', 55, 31), sample('weekly', 53, 21)]]) {
    const row = buildConsumption(base({ samples }));
    assert.equal(row.quota.delta, null, JSON.stringify(samples));
    assert.equal(row.attributionConfidence, 'none');
  }
  const noOutcome = buildConsumption(base({ outcomeAt: null, samples: [sample('weekly', 55, 31), sample('weekly', 53, 5)] }));
  assert.equal(noOutcome.quota.delta, null, 'with no outcome there is no window to bracket');
  assert.equal(noOutcome.attributionConfidence, 'none');
});

test('another launch of the same provider overlapping the window: concurrent_ambiguous with the ids, the delta stays unattributed', () => {
  const others = [{ id: ID(2), startAt: ms(25), endAt: ms(15) }];
  const row = buildConsumption(base({ others, samples: [sample('weekly', 55, 31), sample('weekly', 53, 19)] }));
  assert.equal(row.attributionConfidence, 'concurrent_ambiguous');
  assert.deepEqual(row.concurrency, { overlappingLaunches: 1, ids: [ID(2)] });
  assert.deepEqual(row.quota.delta, { points: 2, window: 'weekly', attribution: 'unattributed' });
  assert.deepEqual(row.model, { reported: null }, 'no per-model attribution when the telemetry does not allow it');
  assert.equal(row.tokens, null);
  const two = buildConsumption(base({ others: [...others, { id: ID(3), startAt: ms(22), endAt: null }], samples: [sample('weekly', 55, 31), sample('weekly', 53, 19)] }));
  assert.equal(two.concurrency.overlappingLaunches, 2);
  assert.deepEqual(two.concurrency.ids, [ID(2), ID(3)]);
  assert.equal(two.attributionConfidence, 'concurrent_ambiguous');
});

test('overlap is judged on the whole bracketed span, and a launch that ended before it never counts', () => {
  const samples = [sample('weekly', 55, 31), sample('weekly', 53, 19)];
  // Active only between the earlier sample and the launch start: its consumption sits inside the delta.
  assert.equal(buildConsumption(base({ samples, others: [{ id: ID(2), startAt: ms(35), endAt: ms(30.5) }] })).attributionConfidence, 'concurrent_ambiguous');
  assert.equal(buildConsumption(base({ samples, others: [{ id: ID(2), startAt: ms(60), endAt: ms(40) }] })).attributionConfidence, 'none');
  assert.equal(buildConsumption(base({ samples, others: [{ id: ID(2), startAt: ms(10), endAt: ms(5) }] })).attributionConfidence, 'none');
});

test('a delta of zero is no delta, a rolled window is no delta and weekly integer steps are exact', () => {
  assert.equal(buildConsumption(base({ samples: [sample('weekly', 53, 31), sample('weekly', 53, 19)] })).quota.delta, null);
  assert.equal(buildConsumption(base({ samples: [sample('weekly', 53, 31), sample('weekly', 54, 19)] })).quota.delta, null, 'a rise is not consumption');
  const rolled = buildConsumption(base({ samples: [sample('5h', 10, 31, NOW + 3600000), sample('5h', 98, 19, NOW + 5 * 3600000)] }));
  assert.equal(rolled.quota.delta, null, 'a new window is not a delta');
  const step = buildConsumption(base({ samples: [sample('weekly', 53, 31), sample('weekly', 52, 19)] }));
  assert.deepEqual(step.quota.delta, { points: 1, window: 'weekly', attribution: 'observed_quota_delta' });
  assert.equal(Number.isInteger(step.quota.delta.points), true);
  // A reset time that only jitters by a minute between two probes is the same window.
  const jitter = buildConsumption(base({ samples: [sample('weekly', 53, 31, NOW + WEEK), sample('weekly', 52, 19, NOW + WEEK + 60000)] }));
  assert.equal(jitter.quota.delta.points, 1);
});

test('the weekly window is preferred; the 5h window is used when it is the only one that moved', () => {
  const both = buildConsumption(base({ samples: [sample('5h', 50, 31), sample('5h', 40, 19), sample('weekly', 55, 31), sample('weekly', 54, 19)] }));
  assert.equal(both.quota.delta.window, 'weekly');
  const fiveHour = buildConsumption(base({ samples: [sample('5h', 50, 31), sample('5h', 40, 19), sample('weekly', 55, 31), sample('weekly', 55, 19)] }));
  assert.deepEqual(fiveHour.quota.delta, { points: 10, window: '5h', attribution: 'observed_quota_delta' });
});

test('observed tokens come only from the joined artifact: exact confidence even when launches overlap, and the quota delta stays separate', () => {
  const row = buildConsumption(base({ measured: MEASURED, others: [{ id: ID(2), startAt: ms(25), endAt: ms(15) }], samples: [sample('weekly', 55, 31), sample('weekly', 50, 19)] }));
  assert.deepEqual(row.tokens, { input: 40, output: 20, cacheRead: 10, cacheWrite: 2, reasoning: 1 });
  assert.equal(row.tokenSource, 'observed_usage');
  assert.equal(row.measuredBy, 'codex_rollout');
  assert.equal(row.attributionConfidence, 'exact');
  assert.equal(row.evidenceRef, MEASURED.ref);
  assert.deepEqual(row.quota.delta, { points: 5, window: 'weekly', attribution: 'unattributed' });
  assert.equal(JSON.stringify(row.tokens).includes('5'), false, 'the five quota points are not in the token counts');
});

test('estimates are a separate field, labelled estimated, and never mixed into the observed tokens', () => {
  const estimate = { input: 1000, output: 500 };
  const only = buildConsumption(base({ estimate }));
  assert.equal(only.tokens, null);
  assert.equal(only.tokenSource, 'estimated');
  assert.deepEqual(only.estimatedTokens, estimate);
  assert.equal(only.attributionConfidence, 'none');
  const both = buildConsumption(base({ estimate, measured: MEASURED }));
  assert.deepEqual(both.tokens, MEASURED.tokens);
  assert.equal(both.tokenSource, 'observed_usage');
  assert.deepEqual(both.estimatedTokens, estimate);
  assert.equal(buildConsumption(base()).estimatedTokens, undefined, 'no estimate, no field');
  assert.deepEqual(validateConsumptionRow(only), []);
});

test('durations: the process duration of an exec, otherwise bounded by the host stop, otherwise unknown', () => {
  const stop = buildConsumption(base());
  assert.equal(stop.durationMs, 600000);
  assert.equal(stop.durationBasis, 'host_stop_bounded');
  assert.equal(stop.outcomeAt, iso(20));
  const exec = buildConsumption(base({ execDurationMs: 123456 }));
  assert.equal(exec.durationMs, 123456);
  assert.equal(exec.durationBasis, 'process_exit');
  const open = buildConsumption(base({ outcomeAt: null }));
  assert.equal(open.outcomeAt, null);
  assert.equal(open.durationMs, null);
  assert.equal(open.durationBasis, 'unknown');
  assert.equal(buildConsumption(base({ outcomeAt: ms(40) })).durationMs, null, 'an outcome before the launch is a clock fault, not a duration');
});

test('a launch with no recorded end is bounded to six hours when judging overlap', () => {
  const samples = [sample('weekly', 55, 31), sample('weekly', 53, 19)];
  assert.equal(buildConsumption(base({ samples, others: [{ id: ID(2), startAt: ms(5 * 60), endAt: null }] })).attributionConfidence, 'concurrent_ambiguous');
  assert.equal(buildConsumption(base({ samples, others: [{ id: ID(2), startAt: ms(7 * 60), endAt: null }] })).attributionConfidence, 'none');
});

// ---- the schema validator: allowlisted keys only, no content ----

test('the validator accepts a built row and rejects any extra key, content, path or email', () => {
  const good = buildConsumption(base({ measured: MEASURED, samples: [sample('weekly', 55, 31), sample('weekly', 53, 19)] }));
  assert.deepEqual(validateConsumptionRow(good), []);
  assert.ok(JSON.stringify(good).length < 1200, 'rows stay small');
  const bad = (mutate) => { const row = structuredClone(good); mutate(row); return validateConsumptionRow(row); };
  assert.match(bad(row => { row.prompt = 'x'; }).join(), /prompt/);
  assert.match(bad(row => { row.tokens.text = 'x'; }).join(), /tokens\.text/);
  assert.match(bad(row => { row.quota.before.email = 'x'; }).join(), /quota\.before\.email/);
  assert.match(bad(row => { row.concurrency.note = 'x'; }).join(), /concurrency\.note/);
  assert.match(bad(row => { row.evidenceRef = '/Users/someone/.codex/sessions/rollout.jsonl'; }).join(), /evidenceRef/);
  assert.match(bad(row => { row.evidenceRef = 'sam@example.com'; }).join(), /evidenceRef/);
  assert.match(bad(row => { row.tokens.input = -1; }).join(), /tokens\.input/);
  assert.match(bad(row => { row.tokens.input = '5'; }).join(), /tokens\.input/);
  assert.match(bad(row => { row.attributionConfidence = 'sure'; }).join(), /attributionConfidence/);
  assert.match(bad(row => { row.tokenSource = 'guessed'; }).join(), /tokenSource/);
  assert.match(bad(row => { row.executionId = 'has space and /'; }).join(), /executionId/);
  assert.match(bad(row => { row.quota.delta.points = 1.5; }).join(), /quota\.delta\.points/);
  assert.match(bad(row => { row.concurrency.ids = ['/etc/passwd']; }).join(), /concurrency\.ids/);
  assert.match(bad(row => { row.schema = 'other'; }).join(), /schema/);
});

// ---- collect and the read-only view, on a fixture home ----

async function home(t, { ledger = [], samples = {}, others = {}, rollouts = {}, consumption = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'launch-consumption-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledgerPath = launchLedgerPath(dir, dir);
  await mkdir(dirname(ledgerPath), { recursive: true });
  if (ledger.length) await writeFile(ledgerPath, ledger.map(JSON.stringify).join('\n') + '\n');
  for (const [provider, rows] of Object.entries(samples)) {
    const path = usageSamplesPath(dir, provider);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, rows.map(JSON.stringify).join('\n') + '\n');
  }
  for (const [name, rows] of Object.entries(others)) {
    await mkdir(join(dirname(dirname(ledgerPath)), name), { recursive: true });
    await writeFile(join(dirname(dirname(ledgerPath)), name, 'launch-ledger.jsonl'), rows.map(JSON.stringify).join('\n') + '\n');
  }
  const sessionsDir = join(dir, 'codex-sessions');
  for (const [file, rows] of Object.entries(rollouts)) {
    await mkdir(join(sessionsDir, '2026', '11', '19'), { recursive: true });
    await writeFile(join(sessionsDir, '2026', '11', '19', file), rows.map(JSON.stringify).join('\n') + '\n');
  }
  const path = consumptionPath(dir, dir);
  if (consumption.length) await writeFile(path, consumption.map(JSON.stringify).join('\n') + '\n');
  const output = [], errors = [];
  const deps = { homeDir: dir, projectRoot: dir, resolveRoot: async () => dir, now: () => NOW, sessionsDir, log: line => output.push(line), error: line => errors.push(line) };
  return { dir, path, ledgerPath, output, errors, deps };
}
const rolloutName = `rollout-2026-11-19T10-00-00-${THREAD}.jsonl`;
const tokenCount = total => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total, output_tokens: total / 2, cached_input_tokens: total / 4, cache_write_input_tokens: 2, reasoning_output_tokens: 1, total_tokens: total * 2 } } } });
const execOutcome = (n, minutes, session = { threadId: THREAD, threadIdState: 'captured', providerCliVersion: '0.130.0', providerCliVersionSource: 'probe' }) =>
  outcome(n, minutes, { adapterId: 'codex', modelId: 'gpt-6.1-sol', exec: { state: 'completed', provider: 'codex', requestedModel: 'gpt-6.1-sol', confirmedModel: null, exitCode: 0, signal: null, forced: false, durationMs: 90000, sessionRef: session } });
const lines = async path => (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));

test('collect joins a Codex exec to its rollout by thread id and stores only numbers, ids and an opaque basename', async t => {
  const f = await home(t, {
    ledger: [launched(1, 30, { adapterId: 'codex', modelId: 'gpt-6.1-sol' }), execOutcome(1, 28)],
    rollouts: { [rolloutName]: [{ type: 'session_meta', payload: { id: THREAD, instructions: SECRET } }, { type: 'response_item', payload: { text: SECRET } }, tokenCount(20), tokenCount(40)] },
  });
  const report = await collectConsumption({ ...f.deps });
  assert.equal(report.added.length, 1);
  const [row] = await lines(f.path);
  assert.deepEqual(row.tokens, { input: 40, output: 20, cacheRead: 10, cacheWrite: 2, reasoning: 1 });
  assert.equal(row.measuredBy, 'codex_rollout');
  assert.equal(row.tokenSource, 'observed_usage');
  assert.equal(row.attributionConfidence, 'exact');
  assert.equal(row.evidenceRef, rolloutName);
  assert.equal(row.durationBasis, 'process_exit');
  assert.equal(row.durationMs, 90000);
  assert.deepEqual(validateConsumptionRow(row), []);
  const text = await readFile(f.path, 'utf8');
  assert.equal(text.includes(SECRET), false, 'rollout content never reaches the row');
  assert.equal(text.includes(f.dir), false, 'no absolute path');
  assert.equal(text.includes('instructions'), false);
});

test('a Codex launch whose thread id is conflicting, invalid or without a rollout has null tokens, not zero', async t => {
  const f = await home(t, {
    ledger: [launched(1, 30, { adapterId: 'codex' }), execOutcome(1, 28, { threadId: null, threadIdState: 'conflict', providerCliVersion: null, providerCliVersionSource: null }),
      launched(2, 27, { adapterId: 'codex' }), execOutcome(2, 25, { threadId: '019ae5a6-9999-7999-8999-999999999999', threadIdState: 'captured', providerCliVersion: null, providerCliVersionSource: null }),
      launched(3, 24, { adapterId: 'codex' }), outcome(3, 22, { adapterId: 'codex' })],
  });
  await collectConsumption({ ...f.deps });
  const rows = await lines(f.path);
  assert.equal(rows.length, 3);
  for (const row of rows) { assert.equal(row.tokens, null); assert.equal(row.tokenSource, 'unknown'); assert.equal(row.measuredBy, 'none'); }
});

test('a host subagent launch has no exact transcript key in the ledger: tokens stay null unless an exact resolver supplies the transcript', async t => {
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20)] });
  const report = await collectConsumption({ ...f.deps });
  assert.equal(report.added.length, 1);
  assert.equal(report.unjoinable, 1, 'the report says plainly how many launches have no exact join key');
  assert.equal((await lines(f.path))[0].tokens, null);
});

test('an exact resolver for a Claude subagent transcript counts each message.id once', async t => {
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20)] });
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };
  const message = id => ({ type: 'assistant', requestId: `req-${id}`, message: { id, model: 'claude-sonnet-5-5', content: SECRET, usage } });
  const transcript = [message('m1'), message('m1'), message('m1'), message('m2')].map(JSON.stringify).join('\n');
  const seen = [];
  await collectConsumption({ ...f.deps, claudeTranscriptFor: async launch => { seen.push(launch.executionId); return { text: transcript, ref: 'agent-abc123.jsonl' }; } });
  const [row] = await lines(f.path);
  assert.deepEqual(seen, [ID(1)]);
  assert.deepEqual(row.tokens, { input: 20, output: 10, cacheRead: 6, cacheWrite: 4 });
  assert.equal(row.measuredBy, 'claude_subagent_transcript');
  assert.equal(row.attributionConfidence, 'exact');
  assert.deepEqual(row.model, { reported: 'claude-sonnet-5-5' });
  assert.equal(row.evidenceRef, 'agent-abc123.jsonl');
  assert.equal((await readFile(f.path, 'utf8')).includes(SECRET), false);
});

test('collect is idempotent by execution id: a second run appends nothing and rewrites nothing', async t => {
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20), launched(2, 15), outcome(2, 10)] });
  const first = await collectConsumption({ ...f.deps });
  assert.equal(first.added.length, 2);
  const before = await readFile(f.path, 'utf8'), mtime = (await stat(f.path)).mtimeMs;
  const second = await collectConsumption({ ...f.deps });
  assert.equal(second.added.length, 0);
  assert.equal(second.skipped.existing, 2);
  assert.equal(await readFile(f.path, 'utf8'), before);
  assert.equal((await stat(f.path)).mtimeMs, mtime);
});

test('a launch with no outcome is left for later inside the grace period and recorded as open after it', async t => {
  const f = await home(t, { ledger: [launched(1, 10), launched(2, 7 * 60)] });
  const report = await collectConsumption({ ...f.deps });
  assert.equal(report.skipped.pending, 1);
  const rows = await lines(f.path);
  assert.deepEqual(rows.map(row => row.executionId), [ID(2)]);
  assert.equal(rows[0].outcomeAt, null);
  assert.equal(rows[0].durationMs, null);
  assert.equal(rows[0].durationBasis, 'unknown');
});

test('concurrency counts launches of the same provider across every project, and ignores other providers', async t => {
  const f = await home(t, {
    ledger: [launched(1, 30), outcome(1, 20)],
    others: { otherproject: [launched(7, 28), outcome(7, 18), launched(8, 28, { adapterId: 'codex' }), outcome(8, 18, { adapterId: 'codex' })] },
    samples: { claude: [sample('weekly', 55, 31), sample('weekly', 53, 19)] },
  });
  await collectConsumption({ ...f.deps });
  const [row] = await lines(f.path);
  assert.deepEqual(row.concurrency, { overlappingLaunches: 1, ids: [ID(7)] });
  assert.equal(row.attributionConfidence, 'concurrent_ambiguous');
  assert.equal(row.quota.delta.attribution, 'unattributed');
});

test('collect writes a single-overlap quota delta from the usage samples', async t => {
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20)], samples: { claude: [sample('weekly', 55, 31), sample('weekly', 53, 19)] } });
  await collectConsumption({ ...f.deps });
  const [row] = await lines(f.path);
  assert.deepEqual(row.quota.delta, { points: 2, window: 'weekly', attribution: 'observed_quota_delta' });
  assert.equal(row.tokens, null);
});

test('rows older than eight days are pruned by collect; newer rows stay byte for byte', async t => {
  const old = buildConsumption({ executionId: ID(8), provider: 'claude', launchAt: NOW - 9 * 86400000, outcomeAt: NOW - 9 * 86400000 + 60000, collectedAt: NOW - 9 * 86400000 });
  const recent = buildConsumption({ executionId: ID(9), provider: 'claude', launchAt: NOW - 2 * 86400000, outcomeAt: NOW - 2 * 86400000 + 60000, collectedAt: NOW - 2 * 86400000 });
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20)], consumption: [old, recent] });
  await collectConsumption({ ...f.deps });
  const rows = await lines(f.path);
  assert.deepEqual(rows.map(row => row.executionId).sort(), [ID(1), ID(9)].sort());
  assert.ok((await readFile(f.path, 'utf8')).includes(JSON.stringify(recent)));
});

test('the store is private: mode 0600, a new file and an existing one, and no lock is left behind', async t => {
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20)] });
  await collectConsumption({ ...f.deps });
  assert.equal((await stat(f.path)).mode & 0o777, 0o600);
  await writeFile(f.ledgerPath, [launched(1, 30), outcome(1, 20), launched(2, 15), outcome(2, 10)].map(JSON.stringify).join('\n') + '\n');
  await collectConsumption({ ...f.deps });
  assert.equal((await stat(f.path)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dirname(f.path))).filter(name => name.includes('consumption') && name !== 'consumption.jsonl'), []);
});

test('--since limits what collect looks at, by launch time', async t => {
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20), launched(2, 3 * 24 * 60), outcome(2, 3 * 24 * 60 - 5)] });
  await collectConsumption({ ...f.deps, since: '1d' });
  assert.deepEqual((await lines(f.path)).map(row => row.executionId), [ID(1)]);
  await assert.rejects(collectConsumption({ ...f.deps, since: 'soon' }), /Invalid --since/);
});

test('the read-only view never creates, changes or locks anything and filters by --since and --limit', async t => {
  const rows = [30, 20, 10].map((minutes, index) => buildConsumption({ executionId: ID(index + 1), provider: 'claude', launchAt: ms(minutes), outcomeAt: ms(minutes - 5), collectedAt: NOW }));
  const f = await home(t, { ledger: [launched(1, 30)], consumption: rows });
  const snapshot = async () => JSON.stringify(await Promise.all((await readdir(dirname(f.path))).sort().map(async name => { const s = await stat(join(dirname(f.path), name)); return [name, s.size, s.mtimeMs]; })));
  const before = await snapshot();
  await runTeamCli({ teamAction: 'consumption' }, f.deps);
  await runTeamCli({ teamAction: 'consumption', json: true, limit: 2 }, f.deps);
  await runTeamCli({ teamAction: 'consumption', since: '25m' }, f.deps);
  assert.equal(await snapshot(), before);
  assert.deepEqual(JSON.parse(f.output[1]).map(row => row.executionId), [ID(2), ID(3)]);
  assert.deepEqual((await readConsumption(f.dir, f.dir, { now: NOW, since: '25m' })).map(row => row.executionId), [ID(2), ID(3)]);
  const empty = await home(t);
  await runTeamCli({ teamAction: 'consumption' }, empty.deps);
  assert.match(empty.output[0], /No consumption recorded/);
  await assert.rejects(stat(empty.path), /ENOENT/);
});

test('the text view prints one honest line per execution and the legend; collect prints what it added, skipped and could not attribute', async t => {
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20), launched(2, 15, { adapterId: 'codex' }), execOutcome(2, 13)], rollouts: { [rolloutName]: [tokenCount(40)] } });
  await runTeamCli({ teamAction: 'consumption', consumptionAction: 'collect' }, f.deps);
  assert.match(f.output[0], /added 2/);
  assert.match(f.output[0], /unjoinable 1/);
  await runTeamCli({ teamAction: 'consumption' }, f.deps);
  const view = f.output[1];
  assert.match(view, /tokens in 40 out 20 cache 10\/2/);
  assert.match(view, /tokens unknown/);
  assert.match(view, /observed tokens come from the provider artifact joined by id; quota deltas are shown only when exactly one launch overlaps; otherwise ambiguous; nothing here changes quota policy/);
  assert.match(CONSUMPTION_LEGEND, /nothing here changes quota policy/);
  await runTeamCli({ teamAction: 'consumption', consumptionAction: 'collect', json: true }, f.deps);
  const json = JSON.parse(f.output[2]);
  assert.equal(json.added.length, 0);
  assert.equal(json.skipped.existing, 2);
});

test('an unknown consumption action fails without writing', async t => {
  const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20)] });
  await runTeamCli({ teamAction: 'consumption', consumptionAction: 'purge' }, f.deps);
  assert.match(f.errors[0], /Use kairo team consumption/);
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  await assert.rejects(stat(f.path), /ENOENT/);
});

test('parsing: consumption takes collect, --json, --since and --limit; --since stays rejected elsewhere', () => {
  const collect = parseArgs(['team', 'consumption', 'collect', '--since', '2d', '--json']).options;
  assert.equal(collect.teamAction, 'consumption');
  assert.equal(collect.consumptionAction, 'collect');
  assert.equal(collect.since, '2d');
  assert.equal(collect.json, true);
  const view = parseArgs(['team', 'consumption', '--limit', '3', '--since=90m']).options;
  assert.equal(view.consumptionAction, undefined);
  assert.equal(view.limit, 3);
  assert.equal(view.since, '90m');
  assert.throws(() => parseArgs(['team', 'consumption', 'collect', '--since']), /Missing value for --since/);
  assert.throws(() => parseArgs(['team', 'running', '--since', '2h']), /Unknown option "--since"/);
});

test('help documents team consumption and states that it is passive and changes no quota policy', async () => {
  const captured = [];
  const original = console.log;
  console.log = (...args) => captured.push(args.join(' '));
  try { await runCli(['help']); } finally { console.log = original; }
  const help = captured.join('\n');
  assert.match(help, /team consumption collect \[--since DURATION\|ISO\] \[--json\]/);
  assert.match(help, /team consumption \[--json\] \[--since DURATION\|ISO\] \[--limit N\]/);
  assert.match(help, /passive/);
  assert.match(help, /nothing here changes quota policy/);
});


test('legacy ledger rows without effort or sessionRef keep their read projection and null consumption', async t => {
  const launch = launched(1, 30), finished = outcome(1, 20);
  const f = await home(t, { ledger: [launch, finished] });
  const before = await readFile(f.ledgerPath, 'utf8');
  assert.deepEqual(await readLaunchLedger(f.dir, f.dir, 'Builder'), [
    { adapterId: 'claude', modelId: 'sonnet', role: 'Builder', status: 'completed', at: ms(30) }
  ]);
  const report = await collectConsumption(f.deps);
  assert.equal(report.unjoinable, 1);
  assert.equal(report.added[0].tokens, null);
  assert.equal(report.added[0].attributionConfidence, 'none');
  assert.equal(await readFile(f.ledgerPath, 'utf8'), before);
});


test('Claude exec joins only its exact session transcript; missing or duplicate artifacts keep tokens null', async t => {
  for (const copies of [0, 1, 2]) {
    const f = await home(t, { ledger: [launched(1, 30), outcome(1, 20, {
      exec: { ...execOutcome(1, 20).exec, provider: 'claude' }
    })] });
    const projects = join(f.dir, '.claude', 'projects');
    for (let n = 0; n < copies; n++) {
      const dir = join(projects, `project-${n}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${THREAD}.jsonl`), JSON.stringify({ type: 'assistant', sessionId: THREAD,
        message: { id: 'msg-1', model: 'sonnet', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } }) + '\n');
    }
    const report = await collectConsumption({ ...f.deps, claudeProjectsDir: projects });
    const [row] = report.added;
    assert.equal(report.unjoinable, 0);
    assert.equal(report.artifactMissing, copies === 1 ? 0 : 1);
    assert.deepEqual(row.tokens, copies === 1 ? { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 } : null);
    assert.equal(row.attributionConfidence, copies === 1 ? 'exact' : 'none');
    assert.equal(row.measuredBy, copies === 1 ? 'claude_subagent_transcript' : 'none');
  }
});
