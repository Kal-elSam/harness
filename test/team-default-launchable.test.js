// `kairo team default`: an honest, verified launch path per seat. Offline: HOME, HARNESS_HOME and TMPDIR are scratch directories; the installed agents
// are fixtures with the real structure of ~/.claude/agents (frontmatter `model`, and for the Codex wrappers the `codex exec -m <model>` line of the body).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createConversationService } from '../src/global/team/service.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { appendUsageSamples } from '../src/global/observability/usage-samples.js';
import { writeClaudeEntitlementCache } from '../src/global/observability/claude-entitlement-store.js';
import { buildDefaultPreset, formatDefaultPreset } from '../src/global/team/default-preset.js';
import { NATIVE_AGENT_FOR_SEAT, mapSeatsToNativeAgents, parseAgentFile, readInstalledAgents, resolveSeatLaunch } from '../src/global/team/native-agent-map.js';
import { loadProjectRoleCatalog, roleAgentName } from '../src/global/intelligence/role-catalog.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const FIXTURES = new URL('./fixtures/team-default/', import.meta.url);
const agentFixture = (name) => readFile(new URL(`agents/${name}`, FIXTURES), 'utf8');
const roleCatalog = loadProjectRoleCatalog({ projectRoot: null });

async function scratch(t, prefix = 'kairo-default-launch-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Installs fixture agent files into <home>/.claude/agents; `as` renames a variant to the agent name it stands for. */
async function installAgents(home, files) {
  const dir = join(home, '.claude', 'agents');
  await mkdir(dir, { recursive: true });
  for (const [fixture, as = fixture] of files.map((entry) => (Array.isArray(entry) ? entry : [entry]))) await copyFile(new URL(`agents/${fixture}`, FIXTURES), join(dir, as));
  return dir;
}
const NATIVE_KIT = ['team-builder.md', 'kairo-codex.md', 'team-test-runner.md'];

const info = async (fixture, as) => parseAgentFile(await agentFixture(fixture), as ?? fixture);
const agentsOf = (...infos) => new Map(infos.map((entry) => [entry.name, entry]));
const resolve = (seat, installed, userAgents = new Set([...installed.keys()])) => resolveSeatLaunch({ seat, strictAgent: `kairo-${seat.role.toLowerCase().replace(/\s+/g, '-')}`, installedAgents: installed, userAgents, roleCatalog });

const SONNET = { role: 'Builder', provider: 'claude', modelId: 'claude-sonnet-5-5' };

// ---------- the pure resolution ----------

test('a native mapping is launchable when the file is installed, accepted by the launch policy and its pinned model is the seat model', async () => {
  const kit = agentsOf(await info('team-builder.md'), await info('team-test-runner.md'));
  const cases = [
    [{ role: 'Builder', provider: 'claude', modelId: 'claude-sonnet-5-5' }, 'team-builder', 'sonnet'],
    [{ role: 'Test Repro Runner', provider: 'claude', modelId: 'claude-haiku-5-5' }, 'team-test-runner', 'haiku']
  ];
  for (const [seat, agent, pinned] of cases) {
    const launch = resolve(seat, kit);
    assert.deepEqual({ agent: launch.agent, source: launch.source, launchable: launch.launchable, modelPinned: launch.modelPinned, pinnedModel: launch.pinnedModel, reason: launch.reason },
      { agent, source: 'native-mapping', launchable: true, modelPinned: true, pinnedModel: pinned, reason: null }, `${seat.role} on ${seat.provider}`);
  }
  assert.deepEqual(Object.keys(NATIVE_AGENT_FOR_SEAT).sort(), ['Builder', 'Reviewer', 'Test Repro Runner']);
});

test('G1 correction: a Codex seat launches through the governed bridge kairo-codex, which pins no model; a static team-*-codex wrapper is never the launch path', async () => {
  const bridge = agentsOf(await info('kairo-codex.md'));
  for (const role of ['Builder', 'Reviewer']) {
    const launch = resolve({ role, provider: 'codex', modelId: 'gpt-6.1-sol' }, bridge);
    assert.deepEqual({ agent: launch.agent, source: launch.source, launchable: launch.launchable, modelPinned: launch.modelPinned, pinnedModel: launch.pinnedModel, reason: launch.reason },
      { agent: 'kairo-codex', source: 'governed-bridge', launchable: true, modelPinned: false, pinnedModel: null, reason: null }, role);
  }
  // Static wrappers installed on the machine, even pinning the exact seat model, do not make the seat launchable: the bridge is what runs.
  const statics = agentsOf(await info('team-builder-codex.md'), await info('team-reviewer-codex.md'), await info('team-builder-codex-other-model.md', 'team-builder-codex-other.md'));
  for (const role of ['Builder', 'Reviewer']) {
    const launch = resolve({ role, provider: 'codex', modelId: 'gpt-6.1-sol' }, statics);
    assert.equal(launch.launchable, false, role);
    assert.equal(launch.reasonCode, 'agent_not_installed', role);
    assert.equal(launch.agent, 'kairo-codex', role);
  }
  assert.ok(!Object.values(NATIVE_AGENT_FOR_SEAT).flatMap(byProvider => Object.values(byProvider)).some(agent => /^team-.*-codex$/.test(agent)), 'no static wrapper in the map');
});

test('a native mapping is not launchable when its file is missing', async () => {
  const launch = resolve(SONNET, agentsOf(await info('team-test-runner.md')));
  assert.equal(launch.launchable, false);
  assert.equal(launch.source, null);
  assert.equal(launch.reasonCode, 'agent_not_installed');
  assert.match(launch.reason, /team-builder/);
});

test('a native mapping whose agent pins another model is agent_model_mismatch, with both values shown', async () => {
  const opus = resolve(SONNET, agentsOf(await info('team-builder-opus.md', 'team-builder.md')));
  assert.equal(opus.launchable, false);
  assert.equal(opus.reasonCode, 'agent_model_mismatch');
  assert.equal(opus.modelPinned, true);
  assert.equal(opus.pinnedModel, 'opus');
  assert.match(opus.reason, /pins opus/);
  assert.match(opus.reason, /claude-sonnet-5-5/);
  // The Codex half of this case moved with G1: a Codex seat has no pinned wrapper to mismatch, the governed bridge carries the route's model.
});

test('a native mapping whose agent pins no model is agent_model_unpinned; the wrapper own haiku is never the executing model', async () => {
  for (const variant of ['team-builder-unpinned.md', 'team-builder-inherit.md']) {
    const launch = resolve(SONNET, agentsOf(await info(variant, 'team-builder.md')));
    assert.equal(launch.launchable, false, variant);
    assert.equal(launch.reasonCode, 'agent_model_unpinned', variant);
    assert.equal(launch.modelPinned, false);
    assert.equal(launch.pinnedModel, null);
  }
  const wrapper = await info('team-builder-codex.md');
  assert.equal(wrapper.model, 'haiku', 'the frontmatter model is the wrapper itself');
  assert.equal(resolve({ role: 'Builder', provider: 'claude', modelId: 'claude-haiku-5-5' }, agentsOf(wrapper)).launchable, false, 'a claude seat is never launched through a Codex wrapper');
});

test('Reviewer on claude has no native agent (no_native_agent) and is never mapped to RDD-only review or judge agents', async () => {
  const rdd = agentsOf(...(await Promise.all(['team-reviewer-codex.md'].map((name) => info(name)))), { name: 'review-risk', model: 'sonnet', codexModel: null }, { name: 'jd-judge-a', model: 'opus', codexModel: null });
  const launch = resolve({ role: 'Reviewer', provider: 'claude', modelId: 'claude-opus-5-5' }, rdd);
  assert.equal(launch.launchable, false);
  assert.equal(launch.reasonCode, 'no_native_agent');
  assert.ok(!['review-risk', 'jd-judge-a'].includes(launch.agent));
  const runner = resolve({ role: 'Test Repro Runner', provider: 'codex', modelId: 'gpt-6.1-sol' }, rdd);
  assert.equal(runner.reasonCode, 'no_native_agent');
});

test('an installed kairo-<slug> agent still wins over a matching native mapping (the strict rule is preserved)', async () => {
  const both = agentsOf(await info('kairo-builder.md'), await info('team-builder.md'));
  const launch = resolve(SONNET, both);
  assert.equal(launch.agent, 'kairo-builder');
  assert.equal(launch.source, 'kairo-role');
  assert.equal(launch.launchable, true);
  assert.equal(launch.modelPinned, false, 'the kairo role file pins no model; nothing is claimed for it');
  const mapped = mapSeatsToNativeAgents({ seats: [SONNET], installedAgents: agentsOf(await info('team-builder.md')), userAgents: new Set(['team-builder']), roleCatalog });
  assert.equal(mapped[0].source, 'native-mapping');
});

// ---------- the public path ----------

const aaRow = (slug, intelligence, withIndices = true) => ({
  slug, name: slug, creator: null, intelligenceIndex: intelligence, codingIndex: withIndices ? intelligence + 20 : null, mathIndex: null, agenticIndex: withIndices ? intelligence : null,
  costPerTask: null, costPerTaskVariant: null, endToEndSeconds: 5, gpqa: null, hle: null, sciCode: null, mmluPro: null, liveCodeBench: null, ifBench: null,
  terminalBenchHard: null, terminalBenchV2: null, terminalBenchV4: null, tau2: null, tauBanking: null, priceInputPerMTok: 2, priceOutputPerMTok: 10, outputTokensPerSecond: 100
});
const MODELS = { claude: ['claude-sonnet-5-5', 'claude-haiku-5-5'], codex: ['gpt-6.1-sol', 'gpt-6.1-terra'] };
const scores = { 'claude-sonnet-5-5': 70, 'claude-haiku-5-5': 40, 'gpt-6.1-sol': 60, 'gpt-6.1-terra': 50 };
const aaModels = (withIndices) => Object.entries(scores).map(([slug, score]) => aaRow(slug, score, withIndices));
const tbench = [{ source: 'tbench-leaderboard', url: 'https://www.tbench.ai/', retrieved: '2026-11-16', benchmark: 'terminal-bench', benchmarkVersion: '4.1', caveat: 'fixture',
  scores: [...MODELS.claude.map((modelId) => ({ adapterId: 'claude', modelId })), ...MODELS.codex.map((modelId) => ({ adapterId: 'codex', modelId }))].map((entry) => ({ ...entry, value: 60, agent: 'fixture agent', effort: 'max' })) }];

async function seedWorld(home, models) {
  const paths = harnessHomePaths(home);
  await mkdir(paths.root, { recursive: true });
  await writeClaudeEntitlementCache(home, { fetchedAt: iso(NOW - HOUR), subscriptionType: 'pro', models: Object.fromEntries(MODELS.claude.map((id) => [id, { status: 'allowed', probedAt: iso(NOW - HOUR) }])) });
  await writeFile(paths.codexModelsLastGoodPath, JSON.stringify({ savedAt: NOW - 3 * HOUR, models: MODELS.codex.map((id) => ({ id })) }));
  await writeFile(paths.modelIntelligencePath, JSON.stringify({ fetchedAt: iso(NOW - HOUR), models }));
  const at = NOW - 5 * 60_000;
  await appendUsageSamples(home, 'codex', { status: 'measured', source: 'codex app-server account/rateLimits/read', ordinaryUsageAllowed: true, windows: [
    { name: '5h', usedPercent: 57, remainingPercent: 43, windowDurationMins: 300, resetsAt: (NOW + 2 * HOUR) / 1000, resetsAtIso: iso(NOW + 2 * HOUR) },
    { name: 'weekly', usedPercent: 12, remainingPercent: 88, windowDurationMins: 10080, resetsAt: (NOW + 72 * HOUR) / 1000, resetsAtIso: iso(NOW + 72 * HOUR) }] }, { now: () => at });
  await appendUsageSamples(home, 'claude', { status: 'measured', source: 'claude -p "/usage" (local_command, zero-cost)', windows: [
    { label: 'Current session', usedPercent: 10, remainingPercent: 90, resetsAt: iso(NOW + 3 * HOUR) },
    { label: 'Current week (all models)', usedPercent: 8, remainingPercent: 92, resetsAt: iso(NOW + 96 * HOUR) }] }, { now: () => at });
}

async function preset(t, { agents = NATIVE_KIT, withIndices = true, wrappers = [] } = {}) {
  const home = await scratch(t);
  await seedWorld(home, aaModels(withIndices));
  const agentsDir = await installAgents(home, agents);
  // L2 U4: transport wrappers installed by the generator itself (kairo-claude has no fixture file).
  for (const provider of wrappers) await writeFile(join(agentsDir, `kairo-${provider}.md`), renderWrapperAgent(provider).content);
  const service = createConversationService({ homeDir: home, now: () => NOW, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {},
    readClaudeModels: () => ({ status: 'documented', models: MODELS.claude.map((id) => ({ id })) }) });
  return buildDefaultPreset({ service, homeDir: home, now: () => NOW, env: {}, userHome: home, independentSnapshots: withIndices ? tbench : [], officialSnapshots: [] });
}
const seatsOf = (result) => [...result.recommended, ...result.conditional, ...result.provisional];
// What the fixture kit pins: team-builder sonnet, team-test-runner haiku; the kairo-codex bridge fixture pins no Codex model.
const expectedLaunchable = (seat) => {
  // M2 S1: every non-delivering Codex seat launches through the installed kairo-codex bridge; this fixture pins no Codex model, so the seat model never matters.
  // A bridge that pins a model carries only that model's seats (pinned in test/m2-native-agent-route.test.js, R3-001).
  if (seat.provider === 'codex') return roleCatalog.registry[seat.role]?.permission !== 'authorized-delivery';
  const agent = NATIVE_AGENT_FOR_SEAT[seat.role]?.[seat.provider];
  if (!agent) return false;
  return new RegExp(`^claude-${agent === 'team-builder' ? 'sonnet' : 'haiku'}-`).test(seat.modelId);
};

test('every seat, recommended or provisional, carries a launch verdict and authorized false; counts are reported apart', async (t) => {
  const result = await preset(t);
  const seats = seatsOf(result);
  assert.ok(result.recommended.length > 0, 'the control world has recommended seats');
  assert.ok(seats.length >= 3);
  for (const seat of seats) {
    for (const key of ['agent', 'source', 'launchable', 'modelPinned', 'pinnedModel', 'reason']) assert.ok(key in seat.launch, `${seat.role} launch.${key}`);
    assert.equal(seat.authorized, false, `${seat.role} is not authorized`);
    assert.equal(seat.launch.launchable, expectedLaunchable(seat), `${seat.role} ${seat.provider}/${seat.modelId}: ${JSON.stringify(seat.launch)}`);
    // A launchable seat pins its model, except through the governed bridge, which holds none and runs the route's.
    if (seat.launch.launchable) assert.equal(seat.launch.modelPinned, seat.launch.source !== 'governed-bridge');
  }
  const summary = result.launchSummary;
  assert.equal(summary.seats, seats.length);
  assert.equal(summary.launchable, seats.filter((seat) => seat.launch.launchable).length);
  assert.deepEqual(summary.recommended, { seats: result.recommended.length, launchable: result.recommended.filter((seat) => seat.launch.launchable).length });
  assert.deepEqual(summary.conditional, { seats: result.conditional.length, launchable: result.conditional.filter((seat) => seat.launch.launchable).length });
  assert.deepEqual(summary.provisional, { seats: result.provisional.length, launchable: result.provisional.filter((seat) => seat.launch.launchable).length });
  assert.equal(summary.notLaunchable.length, summary.seats - summary.launchable);
  for (const entry of summary.notLaunchable) { assert.ok(entry.reasonCode); assert.ok(entry.reason); }
  const text = formatDefaultPreset(result);
  assert.match(text, new RegExp(`Launchable seats: ${summary.launchable} of ${summary.seats}`));
  assert.match(text, /operational authorization is a separate step/);
});

test('a provisional seat can be launchable and stays provisional: launchability never promotes', async (t) => {
  const result = await preset(t, { withIndices: false });
  assert.equal(result.recommended.length, 0, 'no coding or agentic evidence: nothing is recommended');
  assert.ok(result.provisional.length > 0);
  assert.ok(result.provisional.some((seat) => seat.launch.launchable), JSON.stringify(result.provisional.map((seat) => [seat.role, seat.provider, seat.modelId, seat.launch.reasonCode])));
  assert.deepEqual(result.launchSummary.recommended, { seats: 0, launchable: 0 });
  assert.ok(result.launchSummary.provisional.launchable > 0);
  for (const seat of result.provisional) assert.equal(seat.routable, false);
});

test('an installed kairo-<slug> agent wins over the native kit through the public path', async (t) => {
  const result = await preset(t, { agents: [...NATIVE_KIT, 'kairo-builder.md'] });
  const builder = seatsOf(result).find((seat) => seat.role === 'Builder');
  assert.equal(builder.launch.agent, 'kairo-builder');
  assert.equal(builder.launch.source, 'kairo-role');
  assert.equal(builder.launch.launchable, true);
});

test('with no agent installed no seat is launchable, each with a reason, and the advice names the existing options as text only', async (t) => {
  const result = await preset(t, { agents: [] });
  assert.ok(seatsOf(result).length > 0);
  for (const seat of seatsOf(result)) { assert.equal(seat.launch.launchable, false); assert.ok(seat.launch.reasonCode); }
  assert.equal(result.launchSummary.launchable, 0);
  const text = formatDefaultPreset(result);
  assert.match(text, /kairo setup/);
  assert.match(text, /kairo team roles sync/);
  assert.match(text, /not run by this command/);
});

test('no seat, row or summary carries launchPermitted true; the authorization section is unchanged', async (t) => {
  const result = await preset(t);
  const walk = (value) => { if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { assert.notEqual(key === 'launchPermitted' && inner, true); walk(inner); } };
  walk(JSON.parse(JSON.stringify(result)));
  assert.equal(result.authorization.granted, false);
  assert.equal(result.authorization.governedLaunchPermitted, false);
});

// ---------- previous behavior ----------

const PREVIOUS = {
  top: ['schema', 'action', 'ok', 'scope', 'presetVersion', 'kairoVersion', 'standardTeamVersion', 'observedAt', 'cwd', 'capabilityEvidence', 'recommended', 'provisional', 'unavailable', 'access', 'quota', 'launchability', 'authorization', 'errors'],
  capabilityEvidence: ['source', 'fetchedAt', 'models'],
  recommended: ['role', 'provider', 'modelId', 'displayName', 'source', 'routable', 'reason'],
  provisional: ['role', 'provider', 'modelId', 'displayName', 'source', 'reason', 'withheldCode', 'routable'],
  launchability: ['role', 'agent', 'launchable', 'reason']
};
const hasKeys = (value, keys, label) => { for (const key of keys) assert.ok(key in value, `${label} keeps ${key}`); };

test('--json keeps every previous field and adds launch, authorized and launchSummary', async (t) => {
  const result = await preset(t);
  hasKeys(result, PREVIOUS.top, 'preset');
  hasKeys(result.capabilityEvidence, PREVIOUS.capabilityEvidence, 'capabilityEvidence');
  assert.equal(result.capabilityEvidence.models, 4, 'models stays the snapshot row count');
  for (const seat of result.recommended) hasKeys(seat, PREVIOUS.recommended, 'recommended');
  for (const seat of result.provisional) hasKeys(seat, PREVIOUS.provisional, 'provisional');
  for (const row of result.launchability) hasKeys(row, PREVIOUS.launchability, 'launchability');
  for (const key of ['launchSummary']) assert.ok(key in result, key);
});

test('launchability rows keep the canonical kairo-<slug> agent field; a role is launchable through any accepted-name agent that is installed, and a transport wrapper launches no role', async (t) => {
  const result = await preset(t);
  const through = { Builder: 'team-builder', 'Test Repro Runner': 'team-test-runner' };
  for (const row of result.launchability) {
    assert.equal(row.agent, roleAgentName(row.role), 'the agent field stays the canonical name of the role');
    assert.ok(row.agent.startsWith('kairo-'), row.agent);
    assert.ok('launch' in row, 'the effective verdict rides on the row');
    if (through[row.role]) {
      assert.equal(row.launchable, true, `${row.role} launches through ${through[row.role]}`);
      assert.equal(row.launchAgent, through[row.role]);
      assert.equal(row.reason, null);
    } else {
      assert.equal(row.launchable, false, `${row.role}: no agent under any accepted name is installed (kairo-codex is a transport, not a role agent)`);
      assert.equal(row.launchAgent, null);
      assert.match(row.reason, /no native agent is registered/);
    }
  }
  assert.match(formatDefaultPreset(result), /Builder: kairo-builder: launchable \(through team-builder\)/);
  assert.ok(result.launchability.some((row) => row.launch.launchable), 'the native kit launches at least one seat');
});

test('L2 U4: with kairo-claude installed a Claude seat that no role-named agent launches runs through it, and nothing else changes', async (t) => {
  const without = await preset(t);
  const result = await preset(t, { wrappers: ['claude'] });
  const bySeat = (r) => new Map(seatsOf(r).map((seat) => [`${seat.role}/${seat.provider}/${seat.modelId}`, seat]));
  const before = bySeat(without);
  let through = 0;
  for (const [key, seat] of bySeat(result)) {
    const was = before.get(key);
    assert.ok(was, key);
    const delivers = roleCatalog.registry[seat.role]?.permission === 'authorized-delivery';
    if (delivers && seat.provider === 'claude' && !was.launch.launchable) {
      // A delivering role never launches through the transport until T6 binds delivery authorization (MA55).
      assert.equal(seat.launch.launchable, false, key);
      assert.match(seat.launch.reason, /T6/, key);
    } else if (seat.provider === 'claude' && !was.launch.launchable) {
      through += 1;
      assert.deepEqual({ agent: seat.launch.agent, source: seat.launch.source, launchable: seat.launch.launchable, modelPinned: seat.launch.modelPinned, reason: seat.launch.reason },
        { agent: 'kairo-claude', source: 'governed-transport', launchable: true, modelPinned: false, reason: null }, key);
    } else assert.deepEqual(seat.launch, was.launch, `${key}: the verdict of every other seat is what it was`);
    assert.equal(seat.authorized, false, key);
  }
  assert.ok(through > 0, 'the control world has a Claude seat without a role-named agent');
  assert.equal(result.launchSummary.launchable, without.launchSummary.launchable + through);
  const seatProvider = (role) => seatsOf(result).find((seat) => seat.role === role)?.provider;
  for (const row of result.launchability) {
    const was = without.launchability.find((entry) => entry.role === row.role);
    const viaTransport = seatProvider(row.role) === 'claude' && !was.launchable && roleCatalog.registry[row.role]?.permission !== 'authorized-delivery';
    if (viaTransport) assert.deepEqual({ launchable: row.launchable, state: row.state, launchAgent: row.launchAgent, transport: row.transport, agent: row.agent },
      { launchable: true, state: 'launchable', launchAgent: 'kairo-claude', transport: 'kairo-claude', agent: roleAgentName(row.role) }, row.role);
    else { assert.equal(Object.hasOwn(row, 'transport'), false, row.role); assert.deepEqual({ ...row, launch: null, reason: null }, { ...was, launch: null, reason: null }, row.role); }
  }
  assert.ok(result.launchability.some((row) => row.transport === 'kairo-claude'));
  assert.match(formatDefaultPreset(result), /: kairo-[a-z-]+: launchable \(through kairo-claude\)/);
  assert.equal(formatDefaultPreset(without).includes('kairo-claude'), false, 'without the wrapper the output never names it');
});

test('previous behavior: readInstalledAgents reads names from frontmatter, else the file name, and survives an unreadable entry', async (t) => {
  const home = await scratch(t);
  const dir = await installAgents(home, [['team-builder.md'], ['kairo-builder.md']]);
  await writeFile(join(dir, 'plain.md'), 'no frontmatter at all\n');
  await mkdir(join(dir, 'a-directory.md'));
  const agents = await readInstalledAgents(dir);
  assert.deepEqual([...agents.keys()].sort(), ['kairo-builder', 'plain', 'team-builder']);
  assert.equal(agents.get('team-builder').model, 'sonnet');
  assert.equal(agents.get('plain').model, null);
  assert.equal((await readInstalledAgents(join(home, 'missing'))).size, 0);
});

// ---------- first start: no Git, no project analysis, scratch HOME and HARNESS_HOME, no network ----------

const sha = (data) => createHash('sha256').update(data).digest('hex');
async function snapshotTree(root) {
  const map = new Map();
  async function walk(dir) {
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { map.set(`${relative(root, path)}/`, 'dir'); await walk(path); } else map.set(relative(root, path), sha(await readFile(path)));
    }
  }
  await walk(root);
  return map;
}

test('first start in a plain directory: no Git, no analysis, no sync or setup; seats with launch fields, exit 0, nothing written, no network', async (t) => {
  const home = await scratch(t, 'kairo-default-launch-home-');
  const cwd = await scratch(t, 'kairo-default-launch-cwd-');
  const aux = await scratch(t, 'kairo-default-launch-aux-');
  await seedWorld(home, aaModels(true));
  await installAgents(home, NATIVE_KIT);
  const marker = join(aux, 'network.log');
  const stub = join(aux, 'no-network.cjs');
  await writeFile(stub, `const fs = require('node:fs');\nconst note = (what) => { fs.appendFileSync(${JSON.stringify(marker)}, what + '\\n'); throw new Error('network is forbidden: ' + what); };\n`
    + `globalThis.fetch = () => note('fetch');\nconst net = require('node:net');\nconst connect = net.Socket.prototype.connect;\nnet.Socket.prototype.connect = function (...args) { note('socket'); };\nvoid connect;\n`);
  await assert.rejects(stat(join(cwd, '.git')));
  const before = await snapshotTree(home);
  const run = spawnSync(process.execPath, [join(process.cwd(), 'bin/kairo.js'), 'team', 'default', '--json'], {
    encoding: 'utf8', cwd, env: { PATH: process.env.PATH, HARNESS_HOME: home, HOME: home, TMPDIR: aux, NODE_OPTIONS: `--require ${stub}` }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(run.stderr, '');
  const out = JSON.parse(run.stdout);
  assert.equal(out.cwd.gitRoot, null);
  const seats = [...out.recommended, ...out.provisional];
  assert.ok(seats.length > 0, 'the first start produces seats');
  for (const seat of seats) { assert.ok(seat.launch && 'launchable' in seat.launch, `${seat.role} has a launch verdict`); assert.equal(seat.authorized, false); }
  assert.ok(seats.some((seat) => seat.launch.launchable), 'the installed native kit launches at least one seat');
  await assert.rejects(stat(marker), 'no network access was attempted');
  const after = await snapshotTree(home);
  assert.deepEqual([...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)), [], 'the harness home and HOME are byte-identical');
  const text = spawnSync(process.execPath, [join(process.cwd(), 'bin/kairo.js'), 'team', 'default', '--details'], { encoding: 'utf8', cwd, env: { PATH: process.env.PATH, HARNESS_HOME: home, HOME: home, TMPDIR: aux } });
  assert.equal(text.status, 0, text.stderr || text.stdout);
  assert.match(text.stdout, /Launchable seats: \d+ of \d+/);
});
