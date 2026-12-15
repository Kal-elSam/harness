// R1 / MA52: `kairo team default` prints an account-scope recommendation of the official default team.
// Offline: every provider reader is a fixture in a scratch HOME or a recording fake; the CLI is also run as a real
// process with sentinel executables on PATH. No provider CLI, no network, no model call, no probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { parseArgs } from '../src/cli.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { createConversationService } from '../src/global/team/service.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { appendUsageSamples } from '../src/global/observability/usage-samples.js';
import { writeClaudeEntitlementCache } from '../src/global/observability/claude-entitlement-store.js';
import { shippedStandardTeam } from '../src/global/intelligence/standard-team.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { OFFICIAL_SEAT_ROLES } from '../src/global/team/native-agent-map.js';
import {
  DEFAULT_PRESET_SCHEMA, buildDefaultPreset, composeDefaultPreset, formatDefaultPreset, readDefaultPresetManifest
} from '../src/global/team/default-preset.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const sha = (data) => createHash('sha256').update(data).digest('hex');
const SECTIONS = ['recommended', 'provisional', 'unavailable', 'access', 'quota', 'launchability', 'authorization'];

async function scratch(t, prefix = 'kairo-default-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file and directory below root as relative path -> content hash. */
async function snapshotTree(root) {
  const map = new Map();
  async function walk(dir) {
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { map.set(`${relative(root, path)}/`, 'dir'); await walk(path); }
      else map.set(relative(root, path), sha(await readFile(path)));
    }
  }
  await walk(root);
  return map;
}
const changedPaths = (before, after) => [...new Set([...before.keys(), ...after.keys()])]
  .filter((path) => before.get(path) !== after.get(path)).sort();

const aa = (slug, score, extra = {}) => ({
  slug, name: slug, creator: null, intelligenceIndex: score, codingIndex: score + 30, mathIndex: score, agenticIndex: score,
  gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1, ...extra
});
const codexUsage = (extra = {}) => ({
  status: 'measured', source: 'codex app-server account/rateLimits/read', ordinaryUsageAllowed: true,
  windows: [
    { name: '5h', usedPercent: 57, remainingPercent: 43, windowDurationMins: 300, resetsAt: (NOW + 2 * HOUR) / 1000, resetsAtIso: iso(NOW + 2 * HOUR) },
    { name: 'weekly', usedPercent: 12, remainingPercent: 88, windowDurationMins: 10080, resetsAt: (NOW + 3 * 24 * HOUR) / 1000, resetsAtIso: iso(NOW + 3 * 24 * HOUR) }
  ], ...extra
});
const claudeUsage = (extra = {}) => ({
  status: 'measured', source: 'claude -p "/usage" (local_command, zero-cost)',
  windows: [
    { label: 'Current session', usedPercent: 10, remainingPercent: 90, resetsAt: iso(NOW + 3 * HOUR) },
    { label: 'Current week (all models)', usedPercent: 8, remainingPercent: 92, resetsAt: iso(NOW + 4 * 24 * HOUR) }
  ], ...extra
});

/**
 * Persisted account evidence of a fixture world, written under the scratch HOME only.
 * claude/codex: model ids of each provider catalog; claudeStale: allowed entitlements too old to trust;
 * claudeDenied: denied entitlements; claudeSkip: ids with no entitlement entry; quota: fresh | none | expired | exhausted.
 */
async function seedWorld(home, { claude = [], codex = [], claudeStale = [], claudeDenied = [], claudeSkip = [], aaModels = null,
  quota = 'fresh', codexSavedAt = NOW - 3 * HOUR } = {}) {
  const paths = harnessHomePaths(home);
  await mkdir(paths.root, { recursive: true });
  const models = {};
  for (const id of claude) {
    if (claudeSkip.includes(id)) continue;
    models[id] = claudeDenied.includes(id) ? { status: 'denied', probedAt: iso(NOW - HOUR), reason: 'not on plan' }
      : { status: 'allowed', probedAt: iso(claudeStale.includes(id) ? NOW - 9 * 24 * HOUR : NOW - HOUR) };
  }
  if (claude.length) await writeClaudeEntitlementCache(home, { fetchedAt: iso(NOW - HOUR), subscriptionType: 'pro', models });
  if (codex.length) await writeFile(paths.codexModelsLastGoodPath, JSON.stringify({ savedAt: codexSavedAt, models: codex.map((id) => ({ id })) }));
  if (aaModels) await writeFile(paths.modelIntelligencePath, JSON.stringify({ fetchedAt: iso(NOW - HOUR), models: aaModels }));
  const at = quota === 'expired' ? NOW - 3 * 24 * HOUR : NOW - 5 * 60_000;
  if (quota === 'fresh' || quota === 'expired') {
    await appendUsageSamples(home, 'codex', codexUsage(), { now: () => at });
    await appendUsageSamples(home, 'claude', claudeUsage(), { now: () => at });
  } else if (quota === 'exhausted') {
    await appendUsageSamples(home, 'codex', codexUsage({ status: 'exhausted', ordinaryUsageAllowed: false }), { now: () => at });
    await appendUsageSamples(home, 'claude', claudeUsage({ status: 'exhausted', ordinaryUsageAllowed: false }), { now: () => at });
  }
}

/** The real service in account scope, as the CLI builds it, with only the Claude catalog read replaced. */
function serviceFor(home, claude, calls = []) {
  return createConversationService({
    homeDir: home, now: () => NOW, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {},
    resolveRoot: async () => { calls.push('resolveRoot'); throw new Error('the default preset must not resolve a project root'); },
    readClaudeModels: () => ({ status: 'documented', models: claude.map((id) => ({ id })) })
  });
}

/**
 * An independent Terminal-Bench row for every fixture model that also has an AA row: the Builder and the Test Runner need terminal
 * execution evidence next to the AA indices, since a seat is recommended only when every required capability is covered.
 */
function terminalBenchFor({ claude, codex, aaModels }) {
  const slugs = new Set((aaModels ?? []).map((row) => row.slug));
  const scores = [...claude.map((modelId) => ({ adapterId: 'claude', modelId })), ...codex.map((modelId) => ({ adapterId: 'codex', modelId }))]
    .filter((row) => slugs.has(row.modelId)).map((row) => ({ ...row, value: 60, agent: 'fixture agent', effort: 'max' }));
  return scores.length ? [{ source: 'tbench-leaderboard', url: 'https://www.tbench.ai/', retrieved: '2026-11-16', benchmark: 'terminal-bench', benchmarkVersion: '4.1', caveat: 'fixture', scores }] : [];
}

async function preset(home, { claude = [], codex = [], cwd, userHome = home, terminalBench = true, ...world } = {}) {
  await seedWorld(home, { claude, codex, ...world });
  const calls = [];
  const result = await buildDefaultPreset({ service: serviceFor(home, claude, calls), homeDir: home, now: () => NOW, cwd, env: {}, userHome,
    officialSnapshots: [], independentSnapshots: terminalBench ? terminalBenchFor({ claude, codex, aaModels: world.aaModels }) : [] });
  assert.deepEqual(calls, [], 'no project root was resolved');
  return result;
}

const seat = (list, role) => list.find((entry) => entry.role === role);
const allSeats = (result) => [...result.recommended, ...result.provisional];

// A two-provider fixture where Claude models clearly lead and Codex models qualify below them.
const TWO_PROVIDERS = {
  claude: ['claude-haiku-8-1', 'claude-opus-8-2'], codex: ['gpt-c1', 'gpt-c2'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('gpt-c1', 55), aa('gpt-c2', 54)]
};

// ---------- required 1, 2, 3, 4: the real CLI process, a plain directory ----------

test('real CLI in a plain directory: no .git, no analyze, no approved team, no spawn, no write, seven sections', async (t) => {
  const home = await scratch(t, 'kairo-default-home-');
  const outside = await scratch(t, 'kairo-default-out-');
  const cwd = await scratch(t, 'kairo-default-cwd-');
  const bin = join(outside, 'bin');
  const marker = join(outside, 'spawned.log');
  await mkdir(bin);
  for (const name of ['claude', 'codex', 'opencode', 'cursor-agent', 'git', 'npm']) {
    await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $@" >> "${marker}"\nexit 1\n`);
    await chmod(join(bin, name), 0o755);
  }
  await seedWorld(home, { claude: ['claude-opus-5-5', 'claude-haiku-5-5'], codex: ['gpt-6.1-sol'], quota: 'fresh' });
  const before = await snapshotTree(home);
  await assert.rejects(stat(join(cwd, '.git')));
  const run = spawnSync(process.execPath, ['bin/kairo.js', 'team', 'default', '--json', '--cwd', cwd], {
    encoding: 'utf8', env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HARNESS_HOME: home, HOME: home }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(run.stderr, '');
  assert.doesNotMatch(run.stdout, /No approved team/);
  const out = JSON.parse(run.stdout);
  assert.equal(out.schema, DEFAULT_PRESET_SCHEMA);
  for (const key of SECTIONS) assert.ok(key in out, `JSON section ${key}`);
  for (const key of ['presetVersion', 'observedAt']) assert.ok(out[key], key);
  assert.equal(out.authorization.granted, false);
  await assert.rejects(stat(marker), 'no provider, git or npm executable was started');
  assert.deepEqual(changedPaths(before, await snapshotTree(home)), [], 'the harness home is byte-identical');
  const text = spawnSync(process.execPath, ['bin/kairo.js', 'team', 'default', '--details', '--cwd', cwd], {
    encoding: 'utf8', env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HARNESS_HOME: home, HOME: home }
  });
  assert.equal(text.status, 0, text.stderr || text.stdout);
  for (const title of SECTIONS) assert.match(text.stdout, new RegExp(`^${title}\\b`, 'mi'), `text section ${title}`);
  await assert.rejects(stat(marker), 'the text run started nothing either');
  assert.deepEqual(changedPaths(before, await snapshotTree(home)), []);
});

test('real CLI with no evidence at all and no cwd option still answers from a plain directory', async (t) => {
  const home = await scratch(t, 'kairo-default-home-');
  const cwd = await scratch(t, 'kairo-default-cwd-');
  const run = spawnSync(process.execPath, [join(process.cwd(), 'bin/kairo.js'), 'team', 'default', '--json'], {
    encoding: 'utf8', cwd, env: { PATH: process.env.PATH, HARNESS_HOME: home, HOME: home }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const out = JSON.parse(run.stdout);
  assert.equal(out.recommended.length, 0);
  assert.equal(out.authorization.granted, false);
  assert.deepEqual(changedPaths(new Map(), await snapshotTree(home)), [], 'nothing was created under the harness home');
});

test('the command takes no --refresh option', () => {
  assert.throws(() => parseArgs(['team', 'default', '--refresh']), /team default has no --refresh/);
  const parsed = parseArgs(['team', 'default', '--json', '--cwd', '/x']).options;
  assert.equal(parsed.teamAction, 'default');
  assert.equal(parsed.json, true);
  assert.notEqual(parsed.refresh, true);
});

test('the CLI entry runs on an injected service, prints JSON and never needs a Git root or an approved team', async (t) => {
  const home = await scratch(t, 'kairo-default-home-');
  const cwd = await scratch(t, 'kairo-default-cwd-');
  await seedWorld(home, TWO_PROVIDERS);
  const lines = [];
  const previous = process.exitCode;
  const result = await runTeamCli({ teamAction: 'default', json: true, cwd }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, TWO_PROVIDERS.claude), now: () => NOW, env: {}, userHome: home
  });
  process.exitCode = previous;
  assert.equal(JSON.parse(lines.join('\n')).schema, DEFAULT_PRESET_SCHEMA);
  assert.equal(result.schema, DEFAULT_PRESET_SCHEMA);
  assert.equal(result.cwd.gitRoot, null, 'a plain directory has no Git root');
});

// ---------- the sections, strictly separated ----------

test('evidence-backed seats go to recommended; provisional and unavailable never merge with them', async (t) => {
  const home = await scratch(t);
  const result = await preset(home, TWO_PROVIDERS);
  for (const key of SECTIONS) assert.ok(key in result, key);
  const builder = seat(result.recommended, 'Builder');
  assert.ok(builder, 'Builder is backed by evidence');
  assert.equal(builder.provider, 'claude');
  assert.equal(builder.modelId, 'claude-haiku-8-1');
  const keys = (list) => new Set(list.map((entry) => entry.role));
  for (const role of keys(result.recommended)) {
    assert.equal(keys(result.provisional).has(role), false, `${role} is not both recommended and provisional`);
    assert.equal(keys(result.unavailable).has(role), false, `${role} is not both recommended and unavailable`);
  }
  assert.deepEqual([...new Set(result.access.map((row) => row.providerId))].sort(), ['claude', 'codex']);
  assert.deepEqual([...new Set(result.quota.map((row) => row.providerId))].sort(), ['claude', 'codex']);
  assert.equal(result.presetVersion.includes(readDefaultPresetManifest().kairoVersion), true);
  assert.equal(result.observedAt, iso(NOW));
  const text = formatDefaultPreset(result);
  for (const title of SECTIONS) assert.match(text, new RegExp(`^${title}\\b`, 'mi'), title);
});

test('only Claude Code and Codex CLI appear: a non-operational provider in the evidence is never a candidate', () => {
  const row = (providerId, modelId) => ({ providerId, quota: { source: 's', observedAt: iso(NOW), ageSeconds: 0, validity: 'fresh', available: true, windows: [] },
    access: { source: 's', identityChecked: false, models: [{ modelId, status: 'allowed', evidence: 'catalog', source: 's', observedAt: iso(NOW), ageSeconds: 0, validity: 'fresh', available: true, reason: null }] } });
  const preflight = { schema: 'kairo.team-preflight/v1', mode: 'local', observedAt: iso(NOW), evidenceScope: 'account', errors: [],
    providers: [row('claude', 'claude-haiku-8-1'), row('codex', 'gpt-c1'), row('opencode-go', 'go-best'), row('cursor', 'cursor-best')], catalog: { claude: {} } };
  const result = composeDefaultPreset({ preflight, aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 55), aa('go-best', 99), aa('cursor-best', 99)], userAgents: new Set() });
  assert.deepEqual([...new Set(result.access.map((r) => r.providerId))].sort(), ['claude', 'codex']);
  assert.deepEqual([...new Set(result.quota.map((r) => r.providerId))].sort(), ['claude', 'codex']);
  for (const entry of [...result.recommended, ...result.provisional]) assert.ok(['claude', 'codex'].includes(entry.provider), entry.provider);
  assert.doesNotMatch(JSON.stringify(result), /go-best|cursor-best|opencode-go/);
});

// ---------- required 5: quota is available only on fresh evidence ----------

test('quota: unknown, expired and exhausted are never available; fresh evidence is', async (t) => {
  for (const [quota, validity, exhausted] of [['none', 'unknown', false], ['expired', 'expired', false], ['exhausted', 'fresh', true], ['fresh', 'fresh', false]]) {
    const home = await scratch(t);
    const result = await preset(home, { ...TWO_PROVIDERS, quota });
    for (const providerId of ['claude', 'codex']) {
      const row = result.quota.find((r) => r.providerId === providerId);
      assert.equal(row.validity, validity, `${quota} ${providerId} validity`);
      assert.equal(row.available, quota === 'fresh', `${quota} ${providerId} available`);
      assert.equal(row.exhausted === true, exhausted, `${quota} ${providerId} exhausted flag`);
    }
    if (quota !== 'fresh') for (const entry of allSeats(result)) assert.equal(entry.routable, false, `${quota}: ${entry.role} is never routable`);
  }
});

test('an exhausted account makes its seats unavailable with the structured quota reason, never recommended', async (t) => {
  const home = await scratch(t);
  const result = await preset(home, { ...TWO_PROVIDERS, quota: 'exhausted' });
  assert.equal(result.recommended.length, 0);
  assert.ok(result.unavailable.length > 0);
  for (const entry of result.unavailable) assert.equal(entry.reason, 'quota_exhausted', `${entry.role}: ${entry.reason}`);
});

// ---------- required 6: provisional evidence never certifies ----------

test('a seat filled only from the standard list is provisional, marked, never recommended and never routable', async (t) => {
  const home = await scratch(t);
  const list = shippedStandardTeam();
  const result = await preset(home, { claude: ['claude-haiku-5-5', 'claude-sonnet-5'], codex: ['gpt-5.6-luna'], quota: 'fresh' });
  assert.equal(result.recommended.length, 0, 'no model carries capability evidence in this world');
  assert.ok(result.provisional.length > 0, 'the standard list seats at least one role');
  for (const entry of result.provisional) {
    assert.equal(entry.routable, false, `${entry.role} provisional is not routable`);
    assert.ok(entry.reason, `${entry.role} names why it is provisional`);
    assert.ok(['standard_list', 'unmeasured_capability', 'below_role_floor'].includes(entry.source), entry.source);
    if (entry.source === 'standard_list') assert.equal(entry.standardListVersion, list.version);
  }
  assert.ok(result.provisional.some((entry) => entry.source === 'standard_list'));
  assert.equal(result.standardTeamVersion, list.version);
});

// ---------- required 7: launchability ----------

test('launchability: an unregistered native agent is unlaunchable with a reason; a registered agent file makes it launchable; authorization stays false', async (t) => {
  const bare = await scratch(t);
  const first = await preset(bare, TWO_PROVIDERS);
  // Official Team Readiness G1 (T9): one launchability row per official seat.
  assert.deepEqual(first.launchability.map((row) => row.role).sort(), [...OFFICIAL_SEAT_ROLES].sort());
  for (const row of first.launchability) {
    assert.equal(row.launchable, false, `${row.role} has no registered agent`);
    assert.match(row.reason, /no native agent is registered/);
    assert.ok(row.agent.startsWith('kairo-'), row.agent);
  }
  assert.equal(first.authorization.granted, false);

  const registered = await scratch(t);
  await mkdir(join(registered, '.claude', 'agents'), { recursive: true });
  await writeFile(join(registered, '.claude', 'agents', 'kairo-builder.md'), '---\nname: kairo-builder\ndescription: builder\n---\nBuild.\n');
  const second = await preset(registered, TWO_PROVIDERS);
  const builder = second.launchability.find((row) => row.role === 'Builder');
  assert.equal(builder.launchable, true);
  assert.equal(builder.reason, null);
  assert.equal(second.launchability.find((row) => row.role === 'Reviewer').launchable, false);
  assert.equal(second.authorization.granted, false);
});

test('authorization is never granted and says why, in every world', async (t) => {
  for (const quota of ['fresh', 'none']) {
    const home = await scratch(t);
    const { authorization } = await preset(home, { ...TWO_PROVIDERS, quota });
    assert.equal(authorization.granted, false);
    assert.equal(authorization.source, 'none');
    assert.equal(authorization.governedLaunchPermitted, false);
    assert.match(authorization.reason, /grants no operational permission/);
    assert.match(authorization.reason, /Git project with an approved team and admission/);
  }
});

// ---------- required 8: the two-roles-per-model cap ----------

test('a single qualified model never holds more than two roles', async (t) => {
  const home = await scratch(t);
  const result = await preset(home, { claude: ['claude-sonnet-8-3'], codex: ['gpt-solo'], aaModels: [aa('claude-sonnet-8-3', 80)] });
  const counts = new Map();
  for (const entry of allSeats(result)) counts.set(`${entry.provider}/${entry.modelId}`, (counts.get(`${entry.provider}/${entry.modelId}`) ?? 0) + 1);
  assert.ok((counts.get('claude/claude-sonnet-8-3') ?? 0) >= 1, 'the single qualified model is used');
  for (const [model, count] of counts) assert.ok(count <= 2, `${model} holds ${count} roles`);
  assert.ok(seat(result.recommended, 'Builder'), 'the evidence model seats the Builder');
  // The same model is the best pick for every role, yet it holds exactly two (the Builder among them); every independent review seat
  // goes to the independent provider. Official Team Readiness G1 (T9): with nine official seats and two models, at most four roles are
  // seated (the shared composition decides which); the others are unavailable, never a third role on one model.
  const shared = await preset(await scratch(t), { claude: ['claude-sonnet-8-3'], codex: ['gpt-c1'], aaModels: [aa('claude-sonnet-8-3', 80), aa('gpt-c1', 55)] });
  const onSolo = allSeats(shared).filter((entry) => entry.modelId === 'claude-sonnet-8-3').map((entry) => entry.role).sort();
  assert.equal(onSolo.length, 2, JSON.stringify(onSolo));
  assert.ok(onSolo.includes('Builder'), JSON.stringify(onSolo));
  const reviews = allSeats(shared).filter((entry) => ROLE_REGISTRY[entry.role].independentReview === true);
  assert.ok(reviews.length > 0, 'an independent review seat is held');
  for (const entry of reviews) assert.equal(entry.modelId, 'gpt-c1', `${entry.role} is on the independent provider`);
  assert.equal(allSeats(shared).filter((entry) => entry.modelId === 'gpt-c1').length, 2);
  assert.equal(shared.seats.filter((entry) => !entry.available).length, 9 - allSeats(shared).length);
});

// ---------- required 9: Reviewer independence ----------

test('the Reviewer is never on the Builder provider when another provider qualifies, even if the Builder provider ranks higher', async (t) => {
  const home = await scratch(t);
  const result = await preset(home, TWO_PROVIDERS);
  const builder = seat(result.recommended, 'Builder');
  const reviewer = seat(result.recommended, 'Reviewer');
  assert.equal(builder.provider, 'claude');
  assert.ok(reviewer, 'a qualified independent Reviewer exists on the other provider');
  assert.notEqual(reviewer.provider, builder.provider);
  assert.equal(reviewer.provider, 'codex');
});

test('with one qualified provider the Reviewer is never recommended on the Builder provider', async (t) => {
  const home = await scratch(t);
  const result = await preset(home, { claude: ['claude-haiku-8-1', 'claude-opus-8-2'], codex: ['gpt-unscored'], aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79)] });
  const builder = seat(result.recommended, 'Builder');
  assert.equal(builder.provider, 'claude');
  const reviewer = allSeats(result).find((entry) => entry.role === 'Reviewer');
  // Owner decision 2026-12-07 (independence ladder): with one qualified provider a different model of the Builder's provider reviews,
  // labelled alternative independence; the Reviewer is never the Builder's own model.
  assert.ok(reviewer, 'a different model of the Builder provider is seated as Reviewer');
  assert.equal(reviewer.provider, builder.provider);
  assert.notEqual(reviewer.modelId, builder.modelId, 'the Reviewer is never the Builder\'s own model');
  assert.equal(seat(result.seats, 'Reviewer').independence.level, 'alternative');
});

test('a single provider with evidence never reviews itself: the standard list cannot seat a Reviewer on the Builder provider either', async (t) => {
  const home = await scratch(t);
  // Only Claude has model evidence; the standard list names a Claude Reviewer (claude-opus-5-5) that a naive list pick would seat.
  const result = await preset(home, { claude: ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'], codex: [] });
  const builder = allSeats(result).find((entry) => entry.role === 'Builder');
  assert.ok(builder, 'the standard list seats a provisional Builder');
  assert.equal(builder.provider, 'claude');
  assert.equal(allSeats(result).some((entry) => entry.role === 'Reviewer' && entry.provider === builder.provider), false);
  const reviewer = seat(result.unavailable, 'Reviewer');
  assert.ok(reviewer, 'the Reviewer is unavailable instead');
  assert.ok(reviewer.causes.some((cause) => cause.code === 'provider_not_operational' && cause.provider === 'codex'), 'the missing independent provider is named');
});

// ---------- required 10: access allowed alone never makes a seat routable ----------

test('access allowed alone never makes a seat routable: stale entitlement, unknown quota and no operational evidence', async (t) => {
  // Fresh allowed access and fresh quota is the only route to routable true.
  const healthy = await preset(await scratch(t), TWO_PROVIDERS);
  const routable = healthy.recommended.filter((entry) => entry.routable);
  assert.ok(routable.length > 0, 'the control world has routable seats');
  for (const entry of routable) {
    const provider = healthy.access.find((row) => row.providerId === entry.provider);
    assert.equal(provider.operational, true);
    assert.equal(provider.models.find((model) => model.modelId === entry.modelId).available, true);
    assert.equal(healthy.quota.find((row) => row.providerId === entry.provider).available, true);
  }
  // Unknown quota with allowed, fresh access.
  const unknownQuota = await preset(await scratch(t), { ...TWO_PROVIDERS, quota: 'none' });
  assert.ok(unknownQuota.recommended.length > 0);
  assert.ok(unknownQuota.access.flatMap((row) => row.models).some((model) => model.available));
  for (const entry of unknownQuota.recommended) assert.equal(entry.routable, false);
  // Allowed but stale entitlement: never recommended on the stale model, never routable.
  const stale = await preset(await scratch(t), { ...TWO_PROVIDERS, claudeStale: ['claude-haiku-8-1'] });
  const staleRow = stale.access.find((row) => row.providerId === 'claude').models.find((model) => model.modelId === 'claude-haiku-8-1');
  assert.equal(staleRow.available, false);
  assert.equal(staleRow.validity, 'expired');
  assert.equal(allSeats(stale).some((entry) => entry.modelId === 'claude-haiku-8-1' && entry.routable), false);
  assert.equal(stale.recommended.some((entry) => entry.modelId === 'claude-haiku-8-1'), false);
  // A provider with no model evidence is not operational: its seats are never routable.
  const noCodex = await preset(await scratch(t), { claude: TWO_PROVIDERS.claude, codex: [], aaModels: TWO_PROVIDERS.aaModels });
  assert.equal(noCodex.access.find((row) => row.providerId === 'codex').operational, false);
  assert.equal(allSeats(noCodex).some((entry) => entry.provider === 'codex'), false);
});

test('access reasons are structured: denied, expired and unverified are told apart', async (t) => {
  const claude = ['claude-haiku-8-1'];
  const aaModels = [aa('claude-haiku-8-1', 80)];
  const denied = await preset(await scratch(t), { claude, aaModels, claudeDenied: ['claude-haiku-8-1'] });
  const expired = await preset(await scratch(t), { claude, aaModels, claudeStale: ['claude-haiku-8-1'] });
  const unverified = await preset(await scratch(t), { claude, aaModels, claudeSkip: ['claude-haiku-8-1'] });
  for (const [result, reason] of [[denied, 'access_denied'], [expired, 'access_expired'], [unverified, 'access_unverified']]) {
    assert.equal(result.recommended.length, 0);
    const builder = seat(result.unavailable, 'Builder');
    assert.ok(builder, 'the Builder is unavailable');
    assert.equal(builder.reason, reason);
    assert.ok(builder.causes.some((cause) => cause.code === reason && cause.provider === 'claude'));
  }
  // No persisted model evidence at all: neither provider is operational.
  const none = await preset(await scratch(t), {});
  assert.equal(none.unavailable.length, OFFICIAL_SEAT_ROLES.length);
  for (const entry of none.unavailable) assert.equal(entry.reason, 'provider_not_operational');
  // Usable access, but no candidate clears the role and the standard list names none of these models. Unit A (S15): each unseated role
  // names its real cause instead of the former catch-all `no_candidate`: gpt-zz holds Explorer and Builder (two roles, the cap); the review
  // seats cannot be independent of the codex Builder (claude has no model evidence); nothing measures the Deliverer's capabilities.
  const unfit = await preset(await scratch(t), { claude: [], codex: ['gpt-zz'], aaModels: [aa('gpt-zz', 1)], terminalBench: false });
  assert.equal(unfit.recommended.length, 0);
  assert.deepEqual(unfit.unavailable.map((entry) => [entry.role, entry.reason]), [['Reviewer', 'reviewer_independence'], ['Security Reviewer', 'reviewer_independence'],
    ['Documenter', 'model_cap'], ['Deliverer', 'unmeasured'], ['Technical Lead', 'model_cap'], ['Quality Lead', 'reviewer_independence'], ['Test Repro Runner', 'model_cap']]);
  assert.match(seat(unfit.unavailable, 'Reviewer').detail, /no provider other than the Builder's \(codex\) has a qualifying candidate: no evidence candidate is on another provider \(claude: provider_not_operational\)/);
  assert.deepEqual(seat(unfit.unavailable, 'Deliverer').unmeasuredCapabilities, ['terminalExecution', 'instructionFollowing', 'responseTime']);
});

// ---------- versioned linkage ----------

test('release consistency: the manifest matches package.json and the standard list, and the output is built from it', async (t) => {
  const manifest = readDefaultPresetManifest();
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  assert.equal(manifest.kairoVersion, pkg.version, 'update default-preset.manifest.json when the package version changes');
  assert.equal(manifest.standardTeamVersion, shippedStandardTeam().version, 'update default-preset.manifest.json when the standard list changes');
  assert.equal(typeof manifest.format, 'string');
  const result = await preset(await scratch(t), TWO_PROVIDERS);
  assert.equal(result.presetVersion, `${manifest.kairoVersion}+${manifest.standardTeamVersion}`);
  assert.equal(result.kairoVersion, manifest.kairoVersion);
  assert.equal(result.standardTeamVersion, manifest.standardTeamVersion);
});

// ---------- no writes, no process, in the service path too ----------

test('the service path writes nothing and spawns nothing', async (t) => {
  const home = await scratch(t);
  await seedWorld(home, TWO_PROVIDERS);
  const before = await snapshotTree(home);
  const sentinel = await scratch(t, 'kairo-default-sentinel-');
  const marker = join(sentinel, 'spawned.log');
  const previousPath = process.env.PATH;
  for (const name of ['claude', 'codex', 'git', 'npm']) {
    await writeFile(join(sentinel, name), `#!/bin/sh\necho ${name} >> "${marker}"\nexit 1\n`);
    await chmod(join(sentinel, name), 0o755);
  }
  process.env.PATH = `${sentinel}${delimiter}${previousPath}`;
  t.after(() => { process.env.PATH = previousPath; });
  const calls = [];
  await buildDefaultPreset({ service: serviceFor(home, TWO_PROVIDERS.claude, calls), homeDir: home, now: () => NOW, cwd: '/does/not/exist', env: {}, userHome: home });
  assert.deepEqual(calls, []);
  await assert.rejects(stat(marker));
  assert.deepEqual(changedPaths(before, await snapshotTree(home)), []);
});
