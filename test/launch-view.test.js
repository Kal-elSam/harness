// kairo team launches: a read-only view that joins the routing trace, the launch ledger and the verdict rows by execution id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs, runCli } from '../src/cli.js';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { routingTracePath } from '../src/global/team/routing-trace.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { readLaunchViews, formatLaunchLine, LAUNCH_LEGEND } from '../src/global/team/launch-view.js';
import { buildConsumption, consumptionPath } from '../src/global/team/launch-consumption.js';

const NOW = Date.parse('2026-11-19T12:00:00.000Z');
const at = minutes => new Date(NOW - minutes * 60000).toISOString();
const ID = n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const quota = tier => ({ observedAt: at(0), stale: false, providers: { claude: { tier, windows: [] } }, attribution: 'none' });
const hook = (n, minutes, extra = {}) => ({ schema: 'kairo.routing-trace/v2', at: at(minutes), traceId: ID(n), executionId: ID(n), role: 'Builder', agent: 'team-builder', source: 'hook',
  selectedProvider: 'claude', selectedModel: 'claude-opus-4-7', routingDecision: { kind: 'valid', code: 'ROUTE', reason: null },
  effectiveLaunch: { agent: 'team-builder', provider: 'claude', model: 'sonnet', evidence: 'requested' }, dispatchedModelAlias: 'sonnet', identityStatus: 'unverified', quotaSnapshot: quota('CONSERVE'), ...extra });
const observed = (n, minutes, model, extra = {}) => hook(n, minutes - 1, { source: 'observation', observedModelId: model, identityStatus: 'mismatch', effectiveLaunch: { agent: 'team-builder', provider: 'claude', model, evidence: 'confirmed' }, ...extra });
const launched = (n, minutes, extra = {}) => ({ at: at(minutes), role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'sonnet', source: 'launch', executionId: ID(n), ...extra });
const outcome = (n, minutes, extra = {}) => ({ at: at(minutes), role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'sonnet', source: 'outcome', executionId: ID(n), status: 'completed', ...extra });

async function fixture(t, { trace = [], ledger = [] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'launch-view-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const tracePath = routingTracePath(home, home), ledgerPath = launchLedgerPath(home, home);
  await mkdir(dirname(ledgerPath), { recursive: true });
  if (trace.length) await writeFile(tracePath, trace.map(JSON.stringify).join('\n') + '\n');
  if (ledger.length) await writeFile(ledgerPath, ledger.map(JSON.stringify).join('\n') + '\n');
  const output = [], errors = [];
  return { home, tracePath, ledgerPath, output, errors, deps: { homeDir: home, resolveRoot: async () => home, now: () => NOW, log: line => output.push(line), error: line => errors.push(line) } };
}
const run = (options, f) => runTeamCli({ teamAction: 'launches', ...options }, f.deps);

test('the text view shows recommended -> requested [reassignment] -> reported, identity, mode and outcome, then the honesty legend', async t => {
  const f = await fixture(t, { trace: [hook(1, 30), observed(1, 20, 'claude-sonnet-5-5')], ledger: [launched(1, 30), outcome(1, 20)] });
  await run({}, f);
  const [line, ...rest] = f.output[0].split('\n');
  assert.match(line, /Builder team-builder/);
  assert.match(line, /recommended claude-opus-4-7 -> requested sonnet \[pacing_downgrade, inferred_from_trace\] -> reported claude-sonnet-5-5 \[message\]/);
  assert.match(line, /identity matched/);
  assert.match(line, /mode host_bootstrap_alias/);
  assert.match(line, /outcome completed/);
  assert.doesNotMatch(line, /mismatch/);
  assert.match(rest.join('\n'), /recommended is not the executed model; reported is client-declared; served unknown unless attested/);
  assert.match(LAUNCH_LEGEND, /served unknown unless attested/);
});

test('the JSON view prints the v1 records and tolerates a launch with no observation and no ledger row', async t => {
  const f = await fixture(t, { trace: [hook(1, 30), hook(2, 10, { quotaSnapshot: quota('HEALTHY') })], ledger: [launched(1, 30)] });
  await run({ json: true }, f);
  const records = JSON.parse(f.output[0]);
  assert.equal(records.length, 2);
  assert.ok(records.every(record => record.schema === 'kairo.effective-launch/v1'));
  assert.deepEqual(records.map(record => record.executionId), [ID(1), ID(2)]);
  assert.equal(records[0].requested.reassignment.reasonCode, 'pacing_downgrade');
  assert.equal(records[1].requested.reassignment, null);
  assert.ok(records.every(record => record.served.id === null && !('consumption' in record)));
});

test('rows written with the v1 record are not legacy, rows without it are', async t => {
  const f = await fixture(t, { trace: [hook(1, 30, { launchRecord: { schema: 'kairo.effective-launch/v1' } }), hook(2, 20)] });
  const records = await readLaunchViews(f.home, f.home, { now: NOW });
  assert.deepEqual(records.map(record => record.legacy), [false, true]);
  await run({}, f);
  assert.match(f.output[0].split('\n')[1], /legacy/);
  assert.doesNotMatch(f.output[0].split('\n')[0], /legacy/);
});

test('launches of an unknown role and a ledger-only launch are listed without invented fields', async t => {
  const unknown = { schema: 'kairo.routing-trace/v2', at: at(25), traceId: ID(3), executionId: ID(3), role: 'unknown', agent: 'team-researcher', source: 'hook', selectedProvider: null, selectedModel: null,
    routingDecision: { kind: 'absent', code: null, reason: 'unknown_agent' }, effectiveLaunch: { agent: 'team-researcher', provider: 'claude', model: null, evidence: 'unknown' }, quotaSnapshot: quota('CONSERVE') };
  const f = await fixture(t, { trace: [unknown], ledger: [launched(4, 15)] });
  const records = await readLaunchViews(f.home, f.home, { now: NOW });
  assert.equal(records.length, 2);
  const [first, second] = records;
  assert.equal(first.role, 'unknown');
  assert.equal(first.recommended, null);
  assert.equal(first.requested, null);
  assert.equal(second.recommended, null);
  assert.equal(second.requested.modelId, 'sonnet');
  await run({}, f);
  assert.match(f.output[0].split('\n')[0], /recommended - -> requested - -> reported none/);
});

test('verdict rows and outcomes join by execution id; an orphan outcome or verdict never creates a launch', async t => {
  const f = await fixture(t, { trace: [hook(1, 30)], ledger: [launched(1, 30), outcome(1, 20), outcome(9, 19), { at: at(5), source: 'verdict', executionId: ID(1), result: 'pass', outcomeKey: 'k' }, { at: at(4), source: 'verdict', executionId: ID(8), result: 'fail', outcomeKey: 'z' }, { at: at(3), source: 'verdict', result: 'fail', outcomeKey: 'q' }] });
  const records = await readLaunchViews(f.home, f.home, { now: NOW });
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome.status, 'completed');
  assert.deepEqual(records[0].outcome.quality, { verdict: 'pass', source: 'verdict' });
  await run({}, f);
  assert.match(f.output[0].split('\n')[0], /outcome completed \(pass\)/);
});

test('filters: --since as duration and ISO, --limit keeps the latest, --role is case-insensitive', async t => {
  const reviewer = (n, minutes) => hook(n, minutes, { role: 'Reviewer', agent: 'team-reviewer' });
  const f = await fixture(t, { trace: [hook(1, 300), hook(2, 90), reviewer(3, 30), hook(4, 10)] });
  const ids = async options => (await readLaunchViews(f.home, f.home, { now: NOW, ...options })).map(record => record.executionId);
  assert.deepEqual(await ids({}), [ID(1), ID(2), ID(3), ID(4)]);
  assert.deepEqual(await ids({ since: '2h' }), [ID(2), ID(3), ID(4)]);
  assert.deepEqual(await ids({ since: '45m' }), [ID(3), ID(4)]);
  assert.deepEqual(await ids({ since: at(35) }), [ID(3), ID(4)]);
  assert.deepEqual(await ids({ since: '1d', limit: 2 }), [ID(3), ID(4)]);
  assert.deepEqual(await ids({ role: 'reviewer' }), [ID(3)]);
  assert.deepEqual(await ids({ role: 'Builder', limit: 1 }), [ID(4)]);
  await run({ since: '45m', json: true }, f);
  assert.equal(JSON.parse(f.output[0]).length, 2);
});

test('an invalid --since or --limit is reported without output rows and sets a failing exit code', async t => {
  const f = await fixture(t, { trace: [hook(1, 30)] });
  const previous = process.exitCode;
  try {
    await run({ since: 'yesterday-ish' }, f);
    assert.equal(f.output.length, 0);
    assert.match(f.errors[0], /Invalid --since/);
    assert.equal(process.exitCode, 1);
  } finally { process.exitCode = previous; }
  await assert.rejects(() => readLaunchViews(f.home, f.home, { now: NOW, since: '0m' }), /Invalid --since/);
});

test('an empty project prints a plain message and a corrupt line is skipped', async t => {
  const empty = await fixture(t, {});
  await run({}, empty);
  assert.equal(empty.output[0], 'No launches recorded.');
  await run({ json: true }, empty);
  assert.equal(empty.output[1], '[]');
  const f = await fixture(t, { trace: [hook(1, 30)] });
  await writeFile(f.tracePath, '{not json\n' + JSON.stringify(hook(1, 30)) + '\n[1,2]\n');
  assert.equal((await readLaunchViews(f.home, f.home, { now: NOW })).length, 1);
});

test('the view is read-only: no file is created, changed or touched, and no lock is taken', async t => {
  const f = await fixture(t, { trace: [hook(1, 30), observed(1, 20, 'claude-sonnet-5-5')], ledger: [launched(1, 30), outcome(1, 20)] });
  const snapshot = async () => {
    const dir = dirname(f.ledgerPath);
    const names = (await readdir(dir)).sort();
    return JSON.stringify(await Promise.all(names.map(async name => { const s = await stat(join(dir, name)); return [name, s.size, s.mtimeMs, (await readFile(join(dir, name), 'utf8').catch(() => null))]; })));
  };
  const before = await snapshot();
  await run({}, f); await run({ json: true }, f); await run({ since: '1h', role: 'Builder', limit: 1 }, f);
  assert.equal(await snapshot(), before);
});

test('parsing: team launches takes --json, --since, --limit and --role; other commands do not take --since', () => {
  const { options } = parseArgs(['team', 'launches', '--json', '--since', '2h', '--limit', '5', '--role', 'Builder']);
  assert.equal(options.teamAction, 'launches');
  assert.equal(options.json, true);
  assert.equal(options.since, '2h');
  assert.equal(options.limit, 5);
  assert.equal(options.role, 'Builder');
  assert.equal(parseArgs(['team', 'launches', '--since=90m']).options.since, '90m');
  assert.throws(() => parseArgs(['team', 'launches', '--since']), /Missing value for --since/);
  assert.throws(() => parseArgs(['team', 'running', '--since', '2h']), /Unknown option "--since"/);
});

test('help documents team launches with its honesty wording', async () => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try { await runCli(['help']); } finally { console.log = original; }
  const help = lines.join('\n');
  assert.match(help, /team launches \[--json\] \[--since DURATION\|ISO\] \[--limit N\] \[--role R\]/);
  assert.match(help, /recommended is not the executed model/);
  assert.match(help, /record-launch[^\n]*--selection-mode/);
});

test('formatLaunchLine is pure and prints a reported mismatch plainly', () => {
  const line = formatLaunchLine({ at: at(1), role: 'Builder', agent: 'a', selectionMode: 'host_bootstrap_alias', recommended: { modelId: 'claude-opus-4-7' },
    requested: { modelId: 'sonnet', reassignment: null }, reported: { ids: ['claude-opus-4-7'], sources: ['message'] }, identity: { status: 'mismatch' }, warnings: [{ code: 'requested_ne_reported' }], outcome: { status: null, quality: { verdict: 'none' } }, legacy: false });
  assert.match(line, /identity mismatch/);
  assert.match(line, /outcome unknown/);
  assert.match(line, /warn requested_ne_reported/);
});

// Step 3: an additive join of the consumption rows. A launch with no row, and every legacy row, is shown exactly as before.
const consumed = (n, minutes, extra = {}) => buildConsumption({ executionId: ID(n), provider: 'claude', launchAt: NOW - minutes * 60000, outcomeAt: NOW - (minutes - 5) * 60000, collectedAt: NOW, ...extra });
const measured = { source: 'codex_rollout', tokens: { input: 40, output: 20, cacheRead: 10, cacheWrite: 2 }, model: null, ref: 'rollout-x.jsonl' };

test('a launch with a consumption row shows its tokens and confidence; a launch without one is unchanged', async t => {
  const f = await fixture(t, { trace: [hook(1, 30), hook(2, 20)], ledger: [launched(1, 30), outcome(1, 25), launched(2, 20), outcome(2, 15)] });
  await run({}, f); await run({ json: true }, f);
  const [plainText, plainJson] = [f.output[0], JSON.parse(f.output[1])];
  await mkdir(dirname(f.ledgerPath), { recursive: true });
  await writeFile(consumptionPath(f.home, f.home), JSON.stringify(consumed(1, 30, { measured })) + '\n');
  f.output.length = 0;
  await run({}, f); await run({ json: true }, f);
  const [text, json] = [f.output[0].split('\n'), JSON.parse(f.output[1])];
  assert.match(text[0], /tokens in 40 out 20 cache 10\/2 \[exact\]/);
  assert.equal(text[1], plainText.split('\n')[1], 'the launch with no row prints the same line as before');
  assert.equal(json[0].consumption.tokens.input, 40);
  assert.equal(json[0].consumption.attributionConfidence, 'exact');
  assert.equal(json[0].consumption.measuredBy, 'codex_rollout');
  assert.equal(json[0].consumption.tokenSource, 'observed_usage');
  assert.equal('consumption' in json[1], false);
  const { consumption, ...rest } = json[0];
  assert.deepEqual(rest, plainJson[0], 'every other field of the record is unchanged');
});

test('an unattributed quota delta is summarized but never becomes tokens in the launch view', async t => {
  const f = await fixture(t, { trace: [hook(1, 30)], ledger: [launched(1, 30), outcome(1, 25)] });
  const row = consumed(1, 30, { others: [{ id: ID(2), startAt: NOW - 29 * 60000, endAt: NOW - 20 * 60000 }],
    samples: [{ provider: 'claude', window: 'weekly', remainingPercent: 55, resetsAt: NOW + 86400000, timestamp: NOW - 31 * 60000 }, { provider: 'claude', window: 'weekly', remainingPercent: 53, resetsAt: NOW + 86400000, timestamp: NOW - 24 * 60000 }] });
  await writeFile(consumptionPath(f.home, f.home), JSON.stringify(row) + '\n');
  await run({}, f); await run({ json: true }, f);
  assert.match(f.output[0], /tokens unknown \[concurrent_ambiguous\]/);
  const [record] = JSON.parse(f.output[1]);
  assert.equal(record.consumption.tokens, null);
  assert.deepEqual(record.consumption.quotaDelta, { points: 2, window: 'weekly', attribution: 'unattributed' });
});

test('a corrupt or foreign consumption line is ignored by the launches view', async t => {
  const f = await fixture(t, { trace: [hook(1, 30)], ledger: [launched(1, 30)] });
  await writeFile(consumptionPath(f.home, f.home), 'not json\n' + JSON.stringify({ schema: 'other', executionId: ID(1), prompt: 'x' }) + '\n' + JSON.stringify({ ...consumed(1, 30), prompt: 'extra key' }) + '\n');
  await run({ json: true }, f);
  assert.equal('consumption' in JSON.parse(f.output[0])[0], false);
});
