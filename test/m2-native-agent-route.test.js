// M2 recovery (S1): the official route and the launch hook give one answer. The seat's native agent is the agent its launch verdict names
// (a role-named kairo-<role> agent, the kairo-claude transport for a Claude seat, the kairo-codex bridge for a Codex seat), never a second
// static table. Offline: HOME and HARNESS_HOME are scratch directories; the installed agents are fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConversationService } from '../src/global/team/service.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { appendUsageSamples } from '../src/global/observability/usage-samples.js';
import { writeClaudeEntitlementCache } from '../src/global/observability/claude-entitlement-store.js';
import { buildDefaultPreset } from '../src/global/team/default-preset.js';
import { parseAgentFile, resolveSeatLaunch } from '../src/global/team/native-agent-map.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const FIXTURES = new URL('./fixtures/team-default/', import.meta.url);
const roleCatalog = loadProjectRoleCatalog({ projectRoot: null });
const slug = (role) => `kairo-${role.toLowerCase().replace(/\s+/g, '-')}`;

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kairo-m2-native-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const info = async (fixture) => parseAgentFile(await readFile(new URL(`agents/${fixture}`, FIXTURES), 'utf8'), fixture);
const agentsOf = (...infos) => new Map(infos.map((entry) => [entry.name, entry]));

// ---------- the pure resolution: a Codex seat runs through the bridge, whatever role-named agent is installed ----------

test('S1: a Codex seat launches through the governed bridge even when its kairo-<role> agent is installed; a Claude seat keeps the role-named agent', async () => {
  const installed = agentsOf(await info('kairo-codex.md'), await info('kairo-builder.md'), { name: 'kairo-reviewer', file: 'kairo-reviewer.md', model: null, codexModel: null });
  const resolve = (seat) => resolveSeatLaunch({ seat, strictAgent: slug(seat.role), installedAgents: installed, userAgents: new Set(installed.keys()), roleCatalog });
  const reviewer = resolve({ role: 'Reviewer', provider: 'codex', modelId: 'gpt-6.1-terra' });
  assert.deepEqual({ agent: reviewer.agent, source: reviewer.source, launchable: reviewer.launchable, modelPinned: reviewer.modelPinned }, { agent: 'kairo-codex', source: 'governed-bridge', launchable: true, modelPinned: false });
  const builderOnCodex = resolve({ role: 'Builder', provider: 'codex', modelId: 'gpt-6.1-sol' });
  assert.deepEqual({ agent: builderOnCodex.agent, source: builderOnCodex.source }, { agent: 'kairo-codex', source: 'governed-bridge' });
  // Previous behavior: a Claude seat still launches through its own kairo-<role> agent.
  const builder = resolve({ role: 'Builder', provider: 'claude', modelId: 'claude-sonnet-5-5' });
  assert.deepEqual({ agent: builder.agent, source: builder.source, launchable: builder.launchable }, { agent: 'kairo-builder', source: 'kairo-role', launchable: true });
});

test('S1: a Codex seat without the bridge installed keeps its role-named agent verdict (nothing new is launchable)', async () => {
  const installed = agentsOf({ name: 'kairo-reviewer', file: 'kairo-reviewer.md', model: null, codexModel: null });
  const launch = resolveSeatLaunch({ seat: { role: 'Reviewer', provider: 'codex', modelId: 'gpt-6.1-terra' }, strictAgent: 'kairo-reviewer', installedAgents: installed, userAgents: new Set(installed.keys()), roleCatalog });
  assert.deepEqual({ agent: launch.agent, source: launch.source, launchable: launch.launchable }, { agent: 'kairo-reviewer', source: 'kairo-role', launchable: true });
});

test('R3-001: a kairo-codex bridge that pins a Codex model carries a seat on that model only; a pin-free bridge carries any Codex model', () => {
  const pinning = agentsOf({ name: 'kairo-codex', file: 'kairo-codex.md', model: null, codexModel: 'gpt-6.1-sol' });
  const pinFree = agentsOf({ name: 'kairo-codex', file: 'kairo-codex.md', model: null, codexModel: null });
  const resolve = (installed, modelId) => resolveSeatLaunch({ seat: { role: 'Quality Lead', provider: 'codex', modelId }, strictAgent: slug('Quality Lead'), installedAgents: installed, userAgents: new Set(installed.keys()), roleCatalog });
  const mismatch = resolve(pinning, 'gpt-6.1-terra');
  assert.equal(mismatch.launchable, false);
  assert.notEqual(mismatch.source, 'governed-bridge');
  const match = resolve(pinning, 'gpt-6.1-sol');
  assert.deepEqual({ agent: match.agent, source: match.source, launchable: match.launchable, modelPinned: match.modelPinned, pinnedModel: match.pinnedModel }, { agent: 'kairo-codex', source: 'governed-bridge', launchable: true, modelPinned: true, pinnedModel: 'gpt-6.1-sol' });
  for (const modelId of ['gpt-6.1-sol', 'gpt-6.1-terra']) {
    const free = resolve(pinFree, modelId);
    assert.deepEqual({ agent: free.agent, source: free.source, launchable: free.launchable, modelPinned: free.modelPinned }, { agent: 'kairo-codex', source: 'governed-bridge', launchable: true, modelPinned: false }, modelId);
  }
});

// ---------- the public path: the route reads the seat's native agent from the launch verdict ----------

const aaRow = (id, intelligence) => ({
  slug: id, name: id, creator: null, intelligenceIndex: intelligence, codingIndex: intelligence + 20, mathIndex: null, agenticIndex: intelligence,
  costPerTask: null, costPerTaskVariant: null, endToEndSeconds: 5, gpqa: null, hle: null, sciCode: null, mmluPro: null, liveCodeBench: null, ifBench: null,
  terminalBenchHard: null, terminalBenchV2: null, terminalBenchV4: null, tau2: null, tauBanking: null, priceInputPerMTok: 2, priceOutputPerMTok: 10, outputTokensPerSecond: 100
});
const MODELS = { claude: ['claude-sonnet-5-5', 'claude-haiku-5-5'], codex: ['gpt-6.1-sol', 'gpt-6.1-terra'] };
const scores = { 'claude-sonnet-5-5': 70, 'claude-haiku-5-5': 40, 'gpt-6.1-sol': 60, 'gpt-6.1-terra': 50 };
const tbench = [{ source: 'tbench-leaderboard', url: 'https://www.tbench.ai/', retrieved: '2026-11-16', benchmark: 'terminal-bench', benchmarkVersion: '4.1', caveat: 'fixture',
  scores: [...MODELS.claude.map((modelId) => ({ adapterId: 'claude', modelId })), ...MODELS.codex.map((modelId) => ({ adapterId: 'codex', modelId }))].map((entry) => ({ ...entry, value: 60, agent: 'fixture agent', effort: 'max' })) }];

async function seedWorld(home) {
  const paths = harnessHomePaths(home);
  await mkdir(paths.root, { recursive: true });
  await writeClaudeEntitlementCache(home, { fetchedAt: iso(NOW - HOUR), subscriptionType: 'pro', models: Object.fromEntries(MODELS.claude.map((id) => [id, { status: 'allowed', probedAt: iso(NOW - HOUR) }])) });
  await writeFile(paths.codexModelsLastGoodPath, JSON.stringify({ savedAt: NOW - 3 * HOUR, models: MODELS.codex.map((id) => ({ id })) }));
  await writeFile(paths.modelIntelligencePath, JSON.stringify({ fetchedAt: iso(NOW - HOUR), models: Object.entries(scores).map(([id, score]) => aaRow(id, score)) }));
  const at = NOW - 5 * 60_000;
  await appendUsageSamples(home, 'codex', { status: 'measured', source: 'codex app-server account/rateLimits/read', ordinaryUsageAllowed: true, windows: [
    { name: '5h', usedPercent: 57, remainingPercent: 43, windowDurationMins: 300, resetsAt: (NOW + 2 * HOUR) / 1000, resetsAtIso: iso(NOW + 2 * HOUR) },
    { name: 'weekly', usedPercent: 12, remainingPercent: 88, windowDurationMins: 10080, resetsAt: (NOW + 72 * HOUR) / 1000, resetsAtIso: iso(NOW + 72 * HOUR) }] }, { now: () => at });
  await appendUsageSamples(home, 'claude', { status: 'measured', source: 'claude -p "/usage" (local_command, zero-cost)', windows: [
    { label: 'Current session', usedPercent: 10, remainingPercent: 90, resetsAt: iso(NOW + 3 * HOUR) },
    { label: 'Current week (all models)', usedPercent: 8, remainingPercent: 92, resetsAt: iso(NOW + 96 * HOUR) }] }, { now: () => at });
}

async function preset(t, { agents = [], wrappers = [] } = {}) {
  const home = await scratch(t);
  await seedWorld(home);
  const dir = join(home, '.claude', 'agents');
  await mkdir(dir, { recursive: true });
  for (const fixture of agents) await copyFile(new URL(`agents/${fixture}`, FIXTURES), join(dir, fixture));
  for (const provider of wrappers) await writeFile(join(dir, `kairo-${provider}.md`), renderWrapperAgent(provider).content);
  const service = createConversationService({ homeDir: home, now: () => NOW, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {},
    readClaudeModels: () => ({ status: 'documented', models: MODELS.claude.map((id) => ({ id })) }) });
  return buildDefaultPreset({ service, homeDir: home, now: () => NOW, env: {}, userHome: home, independentSnapshots: tbench, officialSnapshots: [] });
}
const seatsOf = (result) => [...result.recommended, ...result.conditional, ...result.provisional];

test('S1: a seat the launch verdict can launch carries that agent as its native agent (the one the route hands the hook)', async (t) => {
  const result = await preset(t, { agents: ['kairo-builder.md', 'kairo-codex.md'], wrappers: ['claude'] });
  const seats = result.seats.filter((seat) => seat.available);
  assert.ok(seats.length > 0);
  const launched = seats.filter((seat) => seat.launch.launchable);
  assert.ok(launched.some((seat) => seat.launch.source === 'governed-transport'), 'the control world has a Claude seat through kairo-claude');
  for (const seat of launched) {
    assert.deepEqual({ agent: seat.nativeAgent.agent, reasonCode: seat.nativeAgent.reasonCode }, { agent: seat.launch.agent, reasonCode: null }, `${seat.role} on ${seat.provider}`);
    if (seat.provider === 'codex') assert.equal(seat.nativeAgent.agent, 'kairo-codex', seat.role);
  }
  const builder = seats.find((seat) => seat.role === 'Builder' && seat.provider === 'claude');
  if (builder) assert.equal(builder.nativeAgent.agent, 'kairo-builder');
});

test('S1: a delivering role keeps its transport refusal on Claude and never launches through the Codex bridge', async (t) => {
  const claudeTransport = { name: 'kairo-claude', file: 'kairo-claude.md', model: null, codexModel: null };
  const bridge = await info('kairo-codex.md');
  const installed = agentsOf(claudeTransport, bridge);
  const launch = (provider) => resolveSeatLaunch({ seat: { role: 'Deliverer', provider, modelId: 'x' }, strictAgent: 'kairo-deliverer', installedAgents: installed, userAgents: new Set(installed.keys()), roleCatalog });
  const onClaude = launch('claude');
  assert.equal(onClaude.launchable, false);
  assert.match(onClaude.reason, /T6/);
  assert.notEqual(launch('codex').agent, 'kairo-codex');
  assert.notEqual(launch('codex').source, 'governed-bridge');
  // Through the public path no Deliverer seat is launched by the bridge or the transport.
  const result = await preset(t, { agents: ['kairo-codex.md'], wrappers: ['claude'] });
  for (const seat of result.seats.filter((row) => row.role === 'Deliverer' && row.available)) assert.ok(!['kairo-codex', 'kairo-claude'].includes(seat.nativeAgent.agent), JSON.stringify(seat.nativeAgent));
});

test('previous behavior: with only the native kit installed a seat keeps the static native agent', async (t) => {
  const result = await preset(t, { agents: ['team-builder.md', 'kairo-codex.md', 'team-test-runner.md'] });
  const builder = result.seats.find((seat) => seat.role === 'Builder' && seat.available && seat.provider === 'claude');
  if (builder) assert.deepEqual({ agent: builder.nativeAgent.agent, source: builder.launch.source }, { agent: 'team-builder', source: 'native-mapping' });
  const explorer = result.seats.find((seat) => seat.role === 'Explorer' && seat.available);
  assert.equal(explorer.launch.launchable, false);
  assert.equal(explorer.nativeAgent.agent, null);
});
