import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from '../src/cli.js';
import { runTeamPacingCli, buildPacingSnapshot, chooseNextWriter, comparePacingAvailability } from '../src/global/team/pacing-cli.js';
import { paceQuotaWindows } from '../src/global/intelligence/quota-pacing.js';
import { writeCachedUsage } from '../src/global/host/workspace-cache.js';
import { launchLedgerPath, runRecordLaunchCli } from '../src/global/team/launch-ledger.js';
import { dirname } from 'node:path';
const H = 3600000, now = Date.parse('2026-10-23T12:00:00Z');
const capacity = (left, hours = 2.5) => ({ quotaWindows: paceQuotaWindows({ primary: { name: '5h', remainingPercent: left, resetsAt: (now + hours * H) / 1000 } }, now) });
const provider = (tier, dead, exhaustion = null, projected = 0) => ({ tier, expectedDeadTimeMs: dead, windows: [{ exhaustionInMs: exhaustion, resetsInMs: 3 * H, projectedRemaining: projected }] });

test('pacing parser accepts the read-only command without changing plan parsing', () => {
  assert.equal(parseArgs(['team', 'pacing', '--json']).options.teamAction, 'pacing');
  assert.equal(parseArgs(['team', 'plan', '--json']).options.teamAction, 'plan');
});
test('every window exposes quota, reset, projection, tier and dead time; chooses less dead time', () => {
  const result = buildPacingSnapshot({ claude: capacity(10), codex: capacity(80) }, {}, [], now);
  assert.equal(result.nextWriter, 'team-builder-codex');
  const w = result.providers.claude.windows[0];
  assert.equal(w.remainingPercent, 10);
  assert.equal(w.resetsAt, new Date(now + 2.5 * H).toISOString());
  assert.ok(w.projectedRemaining < 0);
  assert.equal(w.tier, 'CRITICAL');
  assert.ok(w.expectedDeadTimeMs > 2 * H);
});
test('writer availability tie-breaks: severity, exhaustion, projection, seven-day launches', () => {
  const pick = (a, b, counts = {}) => chooseNextWriter({ claude: a, codex: b }, counts);
  assert.equal(pick(provider('CRITICAL', 0), provider('WATCH', 0)), 'team-builder-codex');
  assert.equal(pick(provider('WATCH', 0, H), provider('WATCH', 0, 2 * H)), 'team-builder-codex');
  assert.equal(pick(provider('WATCH', 0, null, .1), provider('WATCH', 0, null, .2)), 'team-builder-codex');
  assert.equal(pick(provider('WATCH', 0), provider('WATCH', 0), { claude: 2, codex: 1 }), 'team-builder-codex');
  assert.equal(pick(provider('WATCH', 0), provider('WATCH', 0)), 'team-builder');
  assert.equal(chooseNextWriter({ claude: { tier: null, windows: [] }, codex: { tier: null, windows: [] } }), null);
});
test('seven-day writer counts exclude future, old, read-only and outcome records', () => {
  const rows = [
    { source: 'launch', role: 'Builder', adapterId: 'claude', at: new Date(now - H).toISOString() },
    { source: 'launch', role: 'Builder', adapterId: 'codex', at: new Date(now + H).toISOString() },
    { source: 'launch', role: 'Builder', adapterId: 'codex', at: new Date(now - 8 * 24 * H).toISOString() },
    { source: 'launch', role: 'Explorer', adapterId: 'codex', at: new Date(now).toISOString() },
    { source: 'outcome', role: 'Builder', adapterId: 'codex', at: new Date(now).toISOString() },
  ];
  const result = buildPacingSnapshot({ claude: capacity(80), codex: capacity(80) }, {}, rows, now);
  assert.deepEqual(result.writerCounts, { claude: 1, codex: 0 });
  assert.equal(result.nextWriter, 'team-builder-codex');
});
async function tree(path) {
  return Promise.all((await readdir(path, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name)).map(async e => [e.name, e.isDirectory() ? await tree(join(path,e.name)) : await readFile(join(path,e.name), 'utf8')]));
}
test('public command reads cached account usage and project ledger without changing bytes or creating files', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kairo-pacing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'project'); await mkdir(root);
  await writeCachedUsage(home, { usage: { claude: { primary: { name: '5h', remainingPercent: 10, resetsAt: (now + 2.5 * H) / 1000 } }, codex: { primary: { name: '5h', remainingPercent: 80, resetsAt: (now + 2.5 * H) / 1000 } } } }, { now: () => now });
  const ledger = launchLedgerPath(home, root); await mkdir(dirname(ledger), { recursive: true });
  await writeFile(ledger, JSON.stringify({ source: 'launch', role: 'Builder', adapterId: 'claude', at: new Date(now).toISOString() }) + '\n');
  const before = await tree(home), output = [];
  const deps = { homeDir: home, resolveRoot: async () => root, now: () => now, log: s => output.push(s) };
  const result = await runTeamPacingCli({ cwd: root, json: true }, deps);
  // L2 U1 (owner-approved rule C): the writer suggestion comes from the eligible Builder route, never from quota alone. This project has no approved team, so there is no
  // eligible Builder route and no writer is suggested; the quota preference stays visible as information.
  const printed = JSON.parse(output.pop());
  assert.equal(printed.nextWriter, null);
  assert.equal(printed.preferredProvider, 'codex');
  assert.equal(result.writerCounts.claude, 1);
  await runTeamPacingCli({ cwd: root }, deps);
  assert.match(output.pop(), /claude: .*resets .*unused .*\ncodex: .*resets /);
  assert.deepEqual(await tree(home), before);
});
const wrapper = 'team-builder-codex';
for (const [name, agent, body, configured] of [
  ['Claude prose mentioning codex exec is not dispatch evidence', 'team-builder', 'Document `codex exec` for the operator.\n', {}],
  ['provider syntax in frontmatter is not dispatch evidence', 'team-builder', '', {}],
  ['literal -m and --model in a launcher prompt are not model options', wrapper,
    'Run:\ncodex exec "Explain -m example and --model other"\n', { configuredProvider: 'codex', launchTransport: 'provider-cli' }],
  ['model flags after the end of options are not launcher options', wrapper,
    'Run:\ncodex exec -- -m example\n', { configuredProvider: 'codex', launchTransport: 'provider-cli' }],
  ['the T9 Codex wrapper keeps its model, effort and writer count', wrapper,
    'Run:\ncodex exec \\\n  -m gpt-6.2-sol \\\n  -c model_reasoning_effort=medium \\\n  -\n',
    { configuredProvider: 'codex', configuredModelId: 'gpt-6.2-sol', configuredEffort: 'medium', launchTransport: 'provider-cli' }],
  ['a launcher --model option is recorded', wrapper, 'Run:\ncodex exec --model="gpt-6.2-sol" -\n',
    { configuredProvider: 'codex', configuredModelId: 'gpt-6.2-sol', launchTransport: 'provider-cli' }],
  ['a plain Claude builder keeps its writer count', 'team-builder', 'Build.\n', {}],
]) test(`launch accounting: ${name}`, async () => {
  const home = await mkdtemp(join(tmpdir(), 'kairo-launch-accounting-'));
  const root = join(home, 'project'), agents = join(root, '.claude', 'agents');
  await mkdir(agents, { recursive: true });
  const description = name.startsWith('provider syntax') ? 'description: "Help with codex exec -m example"\n' : '';
  await writeFile(join(agents, `${agent}.md`), `---\nname: ${agent}\nmodel: haiku\n${description}---\n${body}`);
  const output = [];
  const deps = { homeDir: home, userHome: home, resolveRoot: async () => root, log: s => output.push(s) };
  const launch = await runRecordLaunchCli({ agent, adapter: 'claude', model: 'claude-sonnet-5-5', dispatchedAlias: 'sonnet', trackIdentity: true, launchClass: 'operational' }, deps);
  assert.deepEqual(output, []);
  const row = JSON.parse(await readFile(launchLedgerPath(home, root), 'utf8'));
  assert.deepEqual(row, launch);
  assert.deepEqual([row.source, row.role, row.adapterId, row.modelId, row.requestedModelId, row.dispatchedModelAlias, row.identityStatus, row.observedModelId],
    ['launch', 'Builder', 'claude', 'claude-sonnet-5-5', 'claude-sonnet-5-5', 'sonnet', 'unverified', undefined]);
  const launchTime = Date.parse(row.at);
  await runTeamPacingCli({ cwd: root, json: true }, { ...deps, now: () => launchTime, readCachedUsage: async () => ({ savedAt: launchTime }), readTeamRoute: async () => null });
  const counts = configured.configuredProvider ? { claude: 0, codex: 1 } : { claude: 1, codex: 0 };
  assert.deepEqual({ writerCounts: JSON.parse(output[0]).writerCounts,
    configured: Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith('configured') || key === 'launchTransport')) },
  { writerCounts: counts, configured });
});

test('missing and stale usage stays unknown rather than fabricated HEALTHY', async () => {
  for (const cached of [null, { savedAt: now - H, value: { usage: {} } }]) {
    const result = await runTeamPacingCli({ json: true }, { resolveRoot: async () => '/project', homeDir: '/nonexistent', now: () => now, readCachedUsage: async () => cached, readRoutingInputCache: async () => null, service: { refreshRoutingInputs: async () => { throw new Error('offline'); } }, readUsageSamples: async () => [], readLedger: async () => [], log: () => {} });
    assert.equal(result.providers.claude.tier, null);
    assert.equal(result.nextWriter, null);
  }
});


test('CLI writer selection matches the same frozen reference fixtures exercised by plugin parity', async () => {
  const source = await readFile(new URL('../integrations/claude-code/kairo-router/hooks/parity.test.ts', import.meta.url), 'utf8');
  const fixtures = JSON.parse(source.match(/\/\* writer-choice-fixtures:start \*\/([\s\S]*?)\/\* writer-choice-fixtures:end \*\//)[1]);
  const status = ([tier, expectedDeadTimeMs, exhaustionInMs, projectedRemaining]) => ({ tier, expectedDeadTimeMs, windows: [{ resetsInMs: 1000, exhaustionInMs, projectedRemaining }] });
  for (const f of fixtures) {
    const providers = { claude: status(f.claude), codex: status(f.codex) };
    assert.equal(comparePacingAvailability(providers.claude, providers.codex), f.preferred);
    assert.equal(chooseNextWriter(providers, f.counts), f.writer);
  }
});

// Correction batch: exercise the public pacing and routing entry points.
test('pacing refreshes missing or expired routing inputs and consumes real refreshed windows', async () => {
  const { ROUTING_INPUT_CACHE_SCHEMA } = await import('../src/global/team/routing-input-cache.js');
  for (const initial of [null, { generatedAt: now - H }]) {
    let cached = initial, refreshes = 0;
    const deps = { homeDir: '/unused', resolveRoot: async () => '/project', now: () => now,
      readCachedUsage: async () => null, readRoutingInputCache: async () => cached,
      service: { refreshRoutingInputs: async ({ cwd }) => {
        assert.equal(cwd, '/project'); refreshes++;
        cached = { schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: now, providerCapacity: { claude: capacity(21), codex: capacity(80) } };
      } }, readUsageSamples: async () => [], readLedger: async () => [], log: () => {} };
    const result = await runTeamPacingCli({ cwd: '/project', json: true }, deps);
    assert.equal(refreshes, 1);
    assert.equal(result.providers.claude.windows[0]?.remainingPercent, 21);
    assert.equal(result.providers.codex.windows[0]?.remainingPercent, 80);
    await runTeamPacingCli({ cwd: '/project', json: true }, deps);
    assert.equal(refreshes, 1, 'fresh cache does not probe again');
  }
});
test('plain pacing uses local resets and hours/minutes while JSON retains machine fields', async () => {
  const output = [];
  const deps = { homeDir: '/unused', resolveRoot: async () => '/project', now: () => now,
    readCachedUsage: async () => ({ savedAt: now, value: { usage: { claude: { primary: { name: '5h', remainingPercent: 0, resetsAt: (now + 80 * 60000) / 1000 } } } } }),
    readUsageSamples: async () => [], readLedger: async () => [], log: s => output.push(s) };
  const result = await runTeamPacingCli({}, deps);
  const local = new Date(now + 80 * 60000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase();
  assert.ok(output[0].includes(`resets ${local}`), output[0]);
  assert.match(output[0], /unused about 1h 20m/);
  assert.doesNotMatch(output[0], /T\d\d:|dead \d+m|CRITICAL/);
  await runTeamPacingCli({ json: true }, deps);
  assert.equal(JSON.parse(output[1]).providers.claude.windows[0].resetsAt, result.providers.claude.windows[0].resetsAt);
});
test('empty quota providers collapse into one trailing plain line and remain in JSON', async () => {
  const output = [];
  const result = await runTeamPacingCli({}, { homeDir: '/unused', resolveRoot: async () => '/project', now: () => now,
    readCachedUsage: async () => ({ savedAt: now, value: { usage: { claude: { primary: { name: '5h', remainingPercent: 80, resetsAt: (now + H) / 1000 } } } } }),
    readUsageSamples: async () => [], readLedger: async () => [], log: s => output.push(s) });
  assert.equal(output[0].split('\n').at(-1), 'No quota data: codex, opencode-go');
  assert.doesNotMatch(output[0], /UNKNOWN|quota unknown/);
  assert.deepEqual(result.providers['opencode-go'].windows, []);
});
test('forced provider selects only qualified models without changing approval or bypassing exhaustion', async t => {
  const { fixture, tree } = await import('./team-route-fixture.test.js');
  const { readTeamRoute } = await import('../src/global/team/routing-input-cache.js');
  const f = await fixture(t);
  // The cached models carry benchmark evidence the scorer qualifies (03B: an approved seat is not a qualified model).
  const { scoredModels } = await import('./helpers/synthetic-evidence.js');
  const cacheScored = () => f.cache({ models: scoredModels(f.inputs.models), roles: { Builder: { pool: scoredModels(f.inputs.roles.Builder.pool) } } });
  await cacheScored();
  const before = await tree(f.home);
  const forced = f.cli('--role', 'Builder', '--provider', 'claude');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(JSON.parse(forced.stdout).provider, 'claude');
  assert.equal(JSON.parse(forced.stdout).model.modelId, 'claude-haiku-1-1');
  const normal = await readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder' });
  assert.equal(normal.provider, 'codex');
  const missing = f.cli('--role', 'Builder', '--provider', 'gemini');
  assert.notEqual(JSON.parse(missing.stdout).decision, 'ROUTED');
  assert.deepEqual(await tree(f.home), before);
  f.inputs.providerCapacity.claude = { quotaRemainingPercent: 0, exhaustion: { reason: 'usage limit' } };
  await cacheScored();
  const exhausted = f.cli('--role', 'Builder', '--provider', 'claude');
  assert.notEqual(JSON.parse(exhausted.stdout).decision, 'ROUTED');
});


test('five-minute quota cache refreshes while routing retains its thirty-minute TTL', async () => {
  const { ROUTING_INPUT_CACHE_SCHEMA, ROUTING_INPUT_CACHE_TTL_MS } = await import('../src/global/team/routing-input-cache.js');
  let cached = { schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: now - 5 * 60000, providerCapacity: { claude: capacity(21) } };
  let refreshes = 0;
  const result = await runTeamPacingCli({ json: true }, {
    homeDir: '/unused', resolveRoot: async () => '/project', now: () => now,
    readCachedUsage: async () => null, readRoutingInputCache: async () => cached,
    refreshRoutingInputs: async () => { refreshes++; cached = { ...cached, generatedAt: now, providerCapacity: { claude: capacity(13) } }; },
    readUsageSamples: async () => [], readLedger: async () => [], log: () => {},
  });
  assert.equal(refreshes, 1);
  assert.equal(result.providers.claude.windows[0].remainingPercent, 13);
  assert.equal(ROUTING_INPUT_CACHE_TTL_MS, 30 * 60000);
});

test('an exhausted 5h window bounds dead time at its reset and ignores burst burn of the longer window', () => {
  const weekReset = now + 154 * H;
  const quotaWindows = paceQuotaWindows({ windows: [
    { name: '5h', remainingPercent: 0, resetsAt: (now + 1.5 * H) / 1000 },
    { name: 'week', remainingPercent: 84, resetsAt: weekReset / 1000 },
  ] }, now);
  const samples = { codex: [
    { window: 'week', resetsAt: weekReset, ts: now - 1.5 * H, remainingPercent: 90 },
    { window: 'week', resetsAt: weekReset, ts: now - 0.1 * H, remainingPercent: 84 },
  ] };
  const result = buildPacingSnapshot({ codex: { quotaWindows } }, samples, [], now);
  assert.equal(result.providers.codex.expectedDeadTimeMs, 1.5 * H);
});

test('pacing --no-wait parses only for team pacing', () => {
  assert.equal(parseArgs(['team', 'pacing', '--json', '--no-wait']).options.noWait, true);
  assert.equal(parseArgs(['team', 'pacing', '--json']).options.noWait, undefined);
});
test('pacing --no-wait starts a background refresh for stale quota instead of refreshing inline', async () => {
  const { ROUTING_INPUT_CACHE_SCHEMA } = await import('../src/global/team/routing-input-cache.js');
  for (const [cached, expectedStarts] of [
    [{ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: now - 5 * 60000, providerCapacity: { codex: capacity(80) } }, 1],
    [{ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: now, providerCapacity: { codex: capacity(80) } }, 0],
  ]) {
    const starts = []; let inline = 0, logged = '';
    const result = await runTeamPacingCli({ cwd: '/project', json: true, noWait: true }, {
      homeDir: '/home', resolveRoot: async () => '/project', now: () => now,
      readCachedUsage: async () => null, readRoutingInputCache: async () => cached,
      refreshRoutingInputs: async () => { inline++; },
      startBackgroundRefresh: async args => { starts.push(args); return true; },
      readUsageSamples: async () => [], readLedger: async () => [], log: text => { logged = text; },
    });
    assert.equal(inline, 0);
    assert.deepEqual(starts, expectedStarts ? [{ homeDir: '/home', projectRoot: '/project' }] : []);
    assert.equal(result.ok, true);
    assert.equal(JSON.parse(logged).ok, true);
    // Quota up to 30 minutes old is kept while the detached refresh runs.
    assert.deepEqual(result.providers.codex.windows.map(w => w.remainingPercent), [80]);
  }
});
test('pacing --no-wait marks the quota observation time and staleness', async () => {
  const { ROUTING_INPUT_CACHE_SCHEMA } = await import('../src/global/team/routing-input-cache.js');
  for (const [age, stale] of [[10 * 60000, true], [30000, false]]) {
    const generatedAt = now - age;
    const result = await runTeamPacingCli({ cwd: '/project', json: true, noWait: true }, {
      homeDir: '/home', resolveRoot: async () => '/project', now: () => now,
      readCachedUsage: async () => null,
      readRoutingInputCache: async () => ({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt, providerCapacity: { codex: capacity(80) } }),
      refreshRoutingInputs: async () => {}, startBackgroundRefresh: async () => true,
      readUsageSamples: async () => [], readLedger: async () => [], log: () => {},
    });
    assert.deepEqual(result.providers.codex.windows.map(w => w.remainingPercent), [80]);
    assert.equal(result.quotaObservedAt, new Date(generatedAt).toISOString());
    assert.equal(result.stale, stale);
  }
});
test('background refresh spawns one detached kairo route refresh per minute per project', async t => {
  const { startBackgroundRefresh } = await import('../src/global/team/background-refresh.js');
  const home = await mkdtemp(join(tmpdir(), 'kairo-bg-refresh-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const spawned = []; let clock = now;
  const spawnImpl = (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { unref: () => { spawned.at(-1).unref = true; } }; };
  const start = () => startBackgroundRefresh({ homeDir: home, projectRoot: '/project' }, { spawnImpl, now: () => clock });
  assert.equal(await start(), true);
  assert.equal(await start(), false, 'a refresh already started this minute');
  clock += 60_001;
  assert.equal(await start(), true, 'an old lock never blocks a new refresh');
  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].cmd, process.execPath);
  assert.match(spawned[0].args[0], /bin[\\/]kairo\.js$/);
  assert.deepEqual(spawned[0].args.slice(1), ['team', 'route', '--refresh', '--cwd', '/project']);
  assert.deepEqual([spawned[0].opts.detached, spawned[0].opts.stdio, spawned[0].unref], [true, 'ignore', true]);
  const failing = await startBackgroundRefresh({ homeDir: home, projectRoot: '/other' }, { spawnImpl: () => { throw new Error('no node'); }, now: () => clock });
  assert.equal(failing, false);
  assert.equal(await startBackgroundRefresh({ homeDir: home, projectRoot: '/other' }, { spawnImpl, now: () => clock }), true, 'a failed spawn releases its lock');
});
test('background refresh lets only one of two racing hosts spawn and survives asynchronous spawn errors', async t => {
  const { EventEmitter } = await import('node:events');
  const { startBackgroundRefresh } = await import('../src/global/team/background-refresh.js');
  const home = await mkdtemp(join(tmpdir(), 'kairo-bg-race-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let clock = now;
  const spawned = [];
  const spawnImpl = () => { spawned.push(1); return { unref() {}, once() {}, on() {} }; };
  const start = (impl = spawnImpl) => startBackgroundRefresh({ homeDir: home, projectRoot: '/project' }, { spawnImpl: impl, now: () => clock });
  // Expired lock: both racers see it as reclaimable at the same moment.
  await start(); clock += 60_001;
  spawned.length = 0;
  const results = await Promise.all([start(), start(), start()]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(spawned.length, 1);
  clock += 60_001;
  const failing = () => { const child = new EventEmitter(); child.unref = () => {}; setImmediate(() => child.emit('error', new Error('EAGAIN'))); return child; };
  assert.equal(await start(failing), true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await start(), true, 'an asynchronous spawn error releases its lock');
});

// Routing-input cache quota stays usable for 30 minutes; refresh runs when older than 2.
test('pacing keeps routing quota windows up to 30 minutes old and refreshes in the background', async () => {
  const { ROUTING_INPUT_CACHE_SCHEMA } = await import('../src/global/team/routing-input-cache.js');
  const run = async ageMin => {
    const refreshes = [];
    const routing = { schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: now - ageMin * 60000, providerCapacity: { claude: capacity(21), codex: capacity(80) } };
    const result = await runTeamPacingCli({ cwd: '/project', json: true, noWait: true }, { homeDir: '/unused', resolveRoot: async () => '/project', now: () => now,
      readCachedUsage: async () => null, readRoutingInputCache: async () => routing, startBackgroundRefresh: async o => { refreshes.push(o); },
      readUsageSamples: async () => [], readLedger: async () => [], log: () => {} });
    return { result, refreshes };
  };
  const ten = await run(10);
  assert.equal(ten.result.providers.claude.windows[0]?.remainingPercent, 21);
  assert.equal(ten.result.providers.codex.windows[0]?.remainingPercent, 80);
  assert.equal(ten.refreshes.length, 1);
  const one = await run(1);
  assert.equal(one.result.providers.claude.windows[0]?.remainingPercent, 21);
  assert.equal(one.refreshes.length, 0);
  const forty = await run(40);
  assert.equal(forty.result.providers.claude.windows.length, 0);
  assert.equal(forty.refreshes.length, 1);
});
test('pacing: a fresh usage cache still wins over an older routing cache', async () => {
  const { ROUTING_INPUT_CACHE_SCHEMA } = await import('../src/global/team/routing-input-cache.js');
  const result = await runTeamPacingCli({ json: true, noWait: true }, { homeDir: '/unused', resolveRoot: async () => '/project', now: () => now,
    readCachedUsage: async () => ({ savedAt: now, value: { usage: { claude: { primary: { name: '5h', remainingPercent: 33, resetsAt: (now + 2 * H) / 1000 } } } } }),
    readRoutingInputCache: async () => ({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: now - 10 * 60000, providerCapacity: { claude: capacity(21) } }),
    readUsageSamples: async () => [], readLedger: async () => [], log: () => {} });
  assert.equal(result.providers.claude.windows[0].remainingPercent, 33);
});
test('plain pacing labels the Claude session window 5h like Codex', async () => {
  const output = [];
  await runTeamPacingCli({}, { homeDir: '/unused', resolveRoot: async () => '/project', now: () => now,
    readCachedUsage: async () => ({ savedAt: now, value: { usage: {
      claude: { primary: { name: 'Current session', remainingPercent: 80, resetsAt: (now + H) / 1000 },
        secondary: { name: 'Current week (all models)', remainingPercent: 60, resetsAt: (now + 50 * H) / 1000 } },
      codex: { primary: { name: '5h', remainingPercent: 70, resetsAt: (now + H) / 1000 } } } } }),
    readUsageSamples: async () => [], readLedger: async () => [], log: s => output.push(s) });
  assert.match(output[0], /claude: 5h 80% \(resets [^)]+\), week 60%/);
  assert.match(output[0], /codex: 5h 70%/);
  assert.doesNotMatch(output[0], /Current session/);
});
