// D2 (2026-12-07, odd/tasks/kairo-runtime-mvp.md L114): HIGH, MEDIUM and LOW default teams computed by the existing selector.
// Offline: every provider reader is a fixture in a scratch HOME; no provider CLI, no network, no model call, no probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../src/cli.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { createConversationService } from '../src/global/team/service.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { appendUsageSamples, readUsageSamples } from '../src/global/observability/usage-samples.js';
import { writeClaudeEntitlementCache } from '../src/global/observability/claude-entitlement-store.js';
import { createRoleAptitudeEvidenceStore } from '../src/global/intelligence/role-aptitude-evidence.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { ROLE_DEMAND_FLOORS } from '../src/global/intelligence/role-demand.js';
import { buildDefaultPreset } from '../src/global/team/default-preset.js';
import { writeRoutingInputCache, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { buildProviderCapacity } from '../src/global/intelligence/subscription-pressure-source.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const aa = (slug, score) => ({ slug, name: slug, creator: null, intelligenceIndex: score, codingIndex: score + 30, mathIndex: score, agenticIndex: score,
  gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1 });
// Codex 5h window: 43% left with 2h of 5h to its reset, a sustainable pace; the lowest remaining percent alone reads as pressure.
const codexUsage = () => ({ status: 'measured', source: 'codex app-server account/rateLimits/read', ordinaryUsageAllowed: true, windows: [
  { name: '5h', usedPercent: 57, remainingPercent: 43, windowDurationMins: 300, resetsAt: (NOW + 2 * HOUR) / 1000, resetsAtIso: iso(NOW + 2 * HOUR) },
  { name: 'weekly', usedPercent: 12, remainingPercent: 88, windowDurationMins: 10080, resetsAt: (NOW + 3 * 24 * HOUR) / 1000, resetsAtIso: iso(NOW + 3 * 24 * HOUR) }] });
const claudeUsage = () => ({ status: 'measured', source: 'claude -p "/usage" (local_command, zero-cost)', windows: [
  { label: 'Current session', usedPercent: 10, remainingPercent: 90, resetsAt: iso(NOW + 3 * HOUR) },
  { label: 'Current week (all models)', usedPercent: 8, remainingPercent: 92, resetsAt: iso(NOW + 4 * 24 * HOUR) }] });

const TWO_PROVIDERS = { claude: ['claude-haiku-8-1', 'claude-opus-8-2'], codex: ['gpt-c1', 'gpt-c2'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('gpt-c1', 55), aa('gpt-c2', 54)] };
const ONE_PROVIDER = { claude: ['claude-haiku-8-1', 'claude-sonnet-8-1', 'claude-opus-8-2'], codex: [],
  aaModels: [aa('claude-haiku-8-1', 60), aa('claude-sonnet-8-1', 70), aa('claude-opus-8-2', 80)] };

async function seedWorld(t, { claude, codex, aaModels }, { seedCodexUsage = null } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-levels-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = harnessHomePaths(home);
  await mkdir(paths.root, { recursive: true });
  await writeClaudeEntitlementCache(home, { fetchedAt: iso(NOW - HOUR), subscriptionType: 'pro',
    models: Object.fromEntries(claude.map((id) => [id, { status: 'allowed', probedAt: iso(NOW - HOUR) }])) });
  if (codex.length) await writeFile(paths.codexModelsLastGoodPath, JSON.stringify({ savedAt: NOW - 3 * HOUR, models: codex.map((id) => ({ id })) }));
  await writeFile(paths.modelIntelligencePath, JSON.stringify({ fetchedAt: iso(NOW - HOUR), models: aaModels }));
  if (seedCodexUsage) await seedCodexUsage(home);
  else await appendUsageSamples(home, 'codex', codexUsage(), { now: () => NOW - 5 * 60_000 });
  await appendUsageSamples(home, 'claude', claudeUsage(), { now: () => NOW - 5 * 60_000 });
  return home;
}
const terminalBench = ({ claude, codex, aaModels }) => {
  const slugs = new Set(aaModels.map((row) => row.slug));
  const scores = [...claude.map((modelId) => ({ adapterId: 'claude', modelId })), ...codex.map((modelId) => ({ adapterId: 'codex', modelId }))]
    .filter((row) => slugs.has(row.modelId)).map((row) => ({ ...row, value: 60, agent: 'fixture agent', effort: 'max' }));
  return [{ source: 'tbench-leaderboard', url: 'https://www.tbench.ai/', retrieved: '2026-11-16', benchmark: 'terminal-bench', benchmarkVersion: '4.1', caveat: 'fixture', scores }];
};
const serviceFor = (home, claude) => createConversationService({ homeDir: home, now: () => NOW, accountScope: true, recoverRuns: async () => {},
  writeRoutingInputCache: async () => {}, resolveRoot: async () => { throw new Error('no project root'); },
  readClaudeModels: () => ({ status: 'documented', models: claude.map((id) => ({ id })) }) });

async function presetOf(t, world, extra = {}, seeded = null) {
  const home = seeded ?? await seedWorld(t, world);
  return buildDefaultPreset({ service: serviceFor(home, world.claude), homeDir: home, cwd: home, env: {}, userHome: home,
    officialSnapshots: [], independentSnapshots: terminalBench(world), readRoleTelemetry: async () => [], readOwnedEvidence: async () => null, ...extra });
}
const effortOf = (result, role) => result.seats.find((seat) => seat.role === role)?.configuration?.effort ?? null;
const RANK = ['low', 'medium', 'high'];
const strip = (result) => JSON.parse(JSON.stringify(result));

test('D2: MEDIUM is the preset without a level, field for field', async (t) => {
  const home = await seedWorld(t, TWO_PROVIDERS);
  const none = await presetOf(t, TWO_PROVIDERS, {}, home);
  const medium = await presetOf(t, TWO_PROVIDERS, { level: 'medium' }, home);
  assert.deepEqual(strip(medium), strip(none));
  assert.equal(none.level, undefined);
});

test('D2: HIGH raises only the demand floors of the assessment-raised roles and the effort; LOW lowers only the effort', async (t) => {
  const medium = await presetOf(t, TWO_PROVIDERS);
  const high = await presetOf(t, TWO_PROVIDERS, { level: 'high' });
  const low = await presetOf(t, TWO_PROVIDERS, { level: 'low' });
  assert.equal(high.level.id, 'high');
  assert.equal(high.level.demandLevel, 'high', 'HIGH maps onto the assessment demand level high, never critical');
  const raised = Object.keys(high.level.floors);
  assert.ok(raised.length > 0);
  for (const role of raised) {
    assert.equal(ROLE_REGISTRY[role]?.tier ?? 'demanding', 'demanding', role);
    assert.equal(high.level.floors[role], Math.round((ROLE_DEMAND_FLOORS.demanding + .05) * 100) / 100, role);
  }
  assert.ok(!raised.includes('Builder'), 'build roles keep their floor');
  assert.equal(low.level.id, 'low');
  assert.deepEqual(low.level.floors, {}, 'LOW never lowers a quality floor');
  for (const seat of medium.seats.filter((entry) => entry.available)) {
    const base = RANK.indexOf(effortOf(medium, seat.role));
    assert.ok(RANK.indexOf(effortOf(high, seat.role)) >= base, `${seat.role} HIGH effort is never lower`);
    // F1: HIGH raises the effort only where it raised the floor; every other role keeps the minimum sufficient effort.
    if (!raised.includes(seat.role)) assert.equal(effortOf(high, seat.role), effortOf(medium, seat.role), `${seat.role} HIGH keeps the base effort`);
    const lowEffort = RANK.indexOf(effortOf(low, seat.role));
    const independent = ROLE_REGISTRY[seat.role]?.independentReview === true;
    if (independent || base === 0) assert.equal(lowEffort, base, `${seat.role} LOW effort keeps the base`);
    else assert.equal(lowEffort, base - 1, `${seat.role} LOW effort is one level lower`);
  }
  // The Builder (standard tier, base medium, floor not raised by HIGH): HIGH keeps it (F1), LOW lowers it.
  assert.equal(effortOf(medium, 'Builder'), 'medium');
  assert.equal(effortOf(high, 'Builder'), 'medium');
  assert.equal(effortOf(low, 'Builder'), 'low');
  assert.equal(effortOf(low, 'Reviewer'), effortOf(medium, 'Reviewer'), 'independent review keeps its effort under LOW');
});

test('D2: an unknown level is refused', async (t) => {
  await assert.rejects(presetOf(t, TWO_PROVIDERS, { level: 'critical' }), /Unknown preset level critical: use high, medium or low/);
});

test('D2: quota pacing reads every window and its reset timing, not only the lowest remaining percent', async (t) => {
  // Codex 5h at 43% with 40% of the window left is on pace: no pressure shift. The lowest remaining percent alone read as 0.57.
  const result = await presetOf(t, TWO_PROVIDERS);
  const codexSeats = result.recommended.filter((seat) => seat.provider === 'codex');
  assert.ok(codexSeats.length > 0, 'a codex seat exists');
  for (const seat of codexSeats) assert.match(seat.reason, /pressure shift 0\.00/, seat.role);
});

test('D2: Outcome Learning (measured role volume) and owned aptitude evidence reach the default preset', async (t) => {
  const store = createRoleAptitudeEvidenceStore();
  let reads = 0;
  const spy = new Proxy(store, { get(target, key) { const value = target[key]; return typeof value === 'function' ? (...args) => { reads += 1; return value.apply(target, args); } : value; } });
  const telemetryReads = [];
  const result = await presetOf(t, TWO_PROVIDERS, { readOwnedEvidence: async () => spy,
    readRoleTelemetry: async (input) => { telemetryReads.push(input); return []; } });
  assert.ok(reads > 0, 'the selector consulted the owned evidence store');
  assert.equal(telemetryReads.length, 1, 'the Outcome Learning reader ran once');
  assert.ok(telemetryReads[0].homeDir, 'it reads the account home');
  const plain = await presetOf(t, TWO_PROVIDERS);
  assert.ok(result.seats.length === plain.seats.length);
});

test('D2: the three levels form a complete team in a single-provider and a multi-provider world', async (t) => {
  for (const [name, world] of [['multi-provider', TWO_PROVIDERS], ['single-provider', ONE_PROVIDER]]) {
    for (const level of ['high', 'medium', 'low']) {
      const result = await presetOf(t, world, { level });
      assert.equal(result.seats.length, 9, `${name} ${level}: nine official seats`);
      const builder = result.seats.find((seat) => seat.role === 'Builder');
      assert.ok(builder?.available, `${name} ${level}: the Builder is seated`);
      for (const seat of result.seats) assert.ok(seat.available || seat.reason, `${name} ${level}: ${seat.role} is seated or explains why not`);
    }
  }
});

test('D2: kairo team default --level parses and reaches the preset; approve refuses a level', async () => {
  assert.equal(parseArgs(['team', 'default', '--level', 'high']).options.presetLevel, 'high');
  assert.equal(parseArgs(['team', 'default', '--level=low']).options.presetLevel, 'low');
  assert.throws(() => parseArgs(['team', 'preflight', '--level', 'high']), /Unknown option "--level"/);
  const logs = [];
  const exitCode = process.exitCode;
  const result = await runTeamCli({ teamAction: 'default', defaultAction: 'approve', presetLevel: 'high', json: true },
    { log: (line) => logs.push(line), getService: async () => ({ preflight: async () => ({}) }), homeDir: tmpdir() });
  process.exitCode = exitCode;
  assert.equal(result.ok, false);
  assert.match(result.error, /takes no --level/);
});

test('D1/D2: a HIGH level dispatch seats a cheaper qualified model as the Builder when it is the more efficient choice', async (t) => {
  // claude-opus-8-2 is stronger and ten times the price; claude-sonnet-8-1 and gpt-c1 clear the Builder floor at a fraction of it.
  const priced = (slug, score, price) => ({ ...aa(slug, score), priceInputPerMTok: price, priceOutputPerMTok: price });
  const world = { claude: ['claude-sonnet-8-1', 'claude-opus-8-2'], codex: ['gpt-c1'],
    aaModels: [priced('claude-sonnet-8-1', 70, 1), priced('claude-opus-8-2', 80, 10), priced('gpt-c1', 68, 1)] };
  const home = await seedWorld(t, world);
  const logs = [];
  const exitCode = process.exitCode;
  const result = await runTeamCli({ teamAction: 'default', presetLevel: 'high', json: true, cwd: home }, { log: (line) => logs.push(line),
    getService: async () => serviceFor(home, world.claude), homeDir: home, env: {}, userHome: home,
    defaultPresetEvidence: { officialSnapshots: [], independentSnapshots: terminalBench(world), readRoleTelemetry: async () => [], readOwnedEvidence: async () => null } });
  process.exitCode = exitCode;
  assert.equal(result.level?.id, 'high', JSON.stringify(result.error ?? null));
  const builder = result.seats.find((seat) => seat.role === 'Builder');
  assert.ok(builder?.available, 'the Builder is seated');
  assert.notEqual(builder.modelId, 'claude-opus-8-2', 'the pricier stronger model does not win the HIGH Builder');
  assert.ok(['claude-sonnet-8-1', 'gpt-c1'].includes(builder.modelId), builder.modelId);
  assert.equal(builder.configuration?.effort, 'medium', 'the Builder floor is not raised by HIGH, so it keeps the minimum sufficient effort');
  assert.equal(JSON.parse(logs.at(-1)).level.id, 'high');
});

test('Owner precision: the preset reads the routing quota evidence (readQuotaViews + trustedCapacity), the same view routing uses', async (t) => {
  const world = { claude: [], codex: ['gpt-c1', 'gpt-c2'], aaModels: [aa('gpt-c1', 60), aa('gpt-c2', 58)] };
  const usage = (windows) => ({ status: 'measured', source: 'codex app-server account/rateLimits/read', ordinaryUsageAllowed: true, windows });
  const fiveHour = (remainingPercent) => ({ name: '5h', usedPercent: 100 - remainingPercent, remainingPercent, windowDurationMins: 300,
    resetsAt: (NOW + 4 * HOUR) / 1000, resetsAtIso: iso(NOW + 4 * HOUR) });
  const weekly = { name: 'weekly', usedPercent: 12, remainingPercent: 88, windowDurationMins: 10080, resetsAt: (NOW + 3 * 24 * HOUR) / 1000, resetsAtIso: iso(NOW + 3 * 24 * HOUR) };
  const codexShifts = async (seedCodexUsage) => {
    const home = await seedWorld(t, world, { seedCodexUsage });
    const result = await presetOf(t, world, {}, home);
    const seats = result.recommended.filter((seat) => seat.provider === 'codex');
    assert.ok(seats.length > 0, 'a codex seat exists');
    return seats.map((seat) => /pressure shift (\d\.\d\d)/.exec(seat.reason)?.[1]);
  };
  // Both windows freshly read; the 5h window burns fast (20% left, 4h of 5h to its reset): routing and the preset see the pressure.
  const fresh = await codexShifts(async (dir) => appendUsageSamples(dir, 'codex', usage([fiveHour(20), weekly]), { now: () => NOW - 60_000 }));
  assert.ok(fresh.every((shift) => shift !== '0.00'), JSON.stringify(fresh));
  // F2: the weekly window read 40 minutes ago is stale. The fresh 5h window still carries its pressure (routing and the preset alike);
  // the stale weekly window is not treated as available.
  const staleSibling = await codexShifts(async (dir) => {
    await appendUsageSamples(dir, 'codex', usage([fiveHour(60), weekly]), { now: () => NOW - 40 * 60_000 });
    await appendUsageSamples(dir, 'codex', usage([fiveHour(20)]), { now: () => NOW - 60_000 });
  });
  assert.ok(staleSibling.every((shift) => shift !== '0.00'), JSON.stringify(staleSibling));
  // The routing reader is the source: an injected usage-sample reader (the routing dependency) decides the preset's quota, not the preflight rows.
  const burning = await seedWorld(t, world, { seedCodexUsage: async (dir) => appendUsageSamples(dir, 'codex', usage([fiveHour(20), weekly]), { now: () => NOW - 60_000 }) });
  const home = await seedWorld(t, world);
  const asked = [];
  const result = await presetOf(t, world, { readUsageSamples: (_home, provider, options) => { asked.push(provider); return readUsageSamples(burning, provider, options); } }, home);
  assert.deepEqual([...new Set(asked)].sort(), ['claude', 'codex']);
  for (const seat of result.recommended.filter((entry) => entry.provider === 'codex')) assert.doesNotMatch(seat.reason, /pressure shift 0\.00/, seat.role);
});

const PROJECT_ROOT = '/scratch/kairo-preset-project';
test('Owner precision: a fresh routing-input cache supplies the quota the preset selects on when no usage sample is trusted', async (t) => {
  // Pacing reads the routing-input cache (a 30 minute snapshot) before any usage sample; the preset must read the same evidence.
  // No usage sample exists here (nothing trusted), so only the cache can carry the codex 5h pressure (20% left, 4h of 5h to its reset).
  const world = { claude: [], codex: ['gpt-c1', 'gpt-c2'], aaModels: [aa('gpt-c1', 60), aa('gpt-c2', 58)] };
  const burning = { windows: [{ name: '5h', remainingPercent: 20, windowDurationMins: 300, resetsAt: (NOW + 4 * HOUR) / 1000, resetsAtIso: iso(NOW + 4 * HOUR) },
    { name: 'weekly', remainingPercent: 88, windowDurationMins: 10080, resetsAt: (NOW + 3 * 24 * HOUR) / 1000, resetsAtIso: iso(NOW + 3 * 24 * HOUR) }] };
  const shifts = async (seedCache) => {
    const home = await seedWorld(t, world);
    if (seedCache) {
      await writeRoutingInputCache(home, PROJECT_ROOT, { schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: NOW - 60_000,
        providerCapacity: buildProviderCapacity({ codex: 20 }, { codex: burning }, NOW - 60_000), eligibility: {}, modelEntitlement: {}, roles: {} });
    }
    const result = await presetOf(t, world, { resolveRoot: async () => PROJECT_ROOT }, home);
    return result.recommended.filter((seat) => seat.provider === 'codex').map((seat) => /pressure shift (\d\.\d\d)/.exec(seat.reason)?.[1]);
  };
  const without = await shifts(false);
  assert.ok(without.length > 0 && without.every((shift) => shift === '0.00'), JSON.stringify(without));
  const withCache = await shifts(true);
  assert.ok(withCache.length > 0 && withCache.every((shift) => shift !== '0.00'), JSON.stringify(withCache));
});
