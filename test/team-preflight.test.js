// MA52 / R3: the provider preflight is independent of the strategy and of any approved team.
// Offline: every provider behavior is a fixture or a recording fake injected through the existing
// service deps; local mode is also proven end to end through the real CLI process with sentinel
// executables on PATH. No provider CLI, no network, no model call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { harness, draftTeam } from './helpers/setup-harness.js';
import { parseArgs } from '../src/cli.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { createConversationService } from '../src/global/team/service.js';
import { formatPreflight } from '../src/global/team/preflight.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { routingInputCachePath } from '../src/global/team/routing-input-cache.js';
import { appendUsageSamples, latestObservedWindows, readUsageSamples, usageSamplesPath } from '../src/global/observability/usage-samples.js';
import { writeClaudeEntitlementCache } from '../src/global/observability/claude-entitlement-store.js';
import { CLAUDE_AUTH_ERRORS } from '../src/global/runtime/execution-adapters/claude.js';
import { activateCatalogRoles } from '../src/global/intelligence/role-registry.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const sha = (data) => createHash('sha256').update(data).digest('hex');
const VALIDITY = new Set(['fresh', 'expired', 'unknown']);

async function scratch(t, prefix = 'kairo-preflight-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file below root as relative path -> content hash, directories included. */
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

async function seedEvidence(home, { samplesAt = NOW - 5 * 60_000 } = {}) {
  const paths = harnessHomePaths(home);
  await appendUsageSamples(home, 'codex', codexUsage(), { now: () => samplesAt });
  await appendUsageSamples(home, 'claude', claudeUsage(), { now: () => samplesAt });
  await writeClaudeEntitlementCache(home, { fetchedAt: iso(NOW - HOUR), subscriptionType: 'pro', models: {
    'claude-a': { status: 'allowed', probedAt: iso(NOW - HOUR) },
    'claude-b': { status: 'allowed', probedAt: iso(NOW - 8 * 24 * HOUR) }
  } });
  await mkdir(paths.root, { recursive: true });
  await writeFile(paths.codexModelsLastGoodPath, JSON.stringify({ savedAt: NOW - 3 * HOUR, models: [{ id: 'gpt-x' }] }));
}

/** Recording fakes for every reader, probe and store the preflight must or must not touch. */
function recorder() {
  const calls = [];
  const fake = (name, impl = async () => null) => async (...args) => { calls.push(name); return impl(...args); };
  const store = new Proxy({}, { get: (_target, prop) => (prop === 'then' ? undefined : () => { calls.push(`ownedEvidenceStore.${String(prop)}`); }) });
  return { calls, fake, store };
}

function serviceDeps(home, rec, overrides = {}) {
  const { fake } = rec;
  return {
    homeDir: home, now: () => NOW, enableProviderProbes: true, recoverRuns: async () => {},
    resolveRoot: async () => { rec.calls.push('resolveRoot'); throw new Error('preflight must not resolve a project root'); },
    ownedEvidenceStore: rec.store,
    readCodexUsage: fake('readCodexUsage', async () => codexUsage()),
    readClaudeUsage: fake('readClaudeUsage', async () => claudeUsage()),
    readCodexModels: fake('readCodexModels', async () => ({ status: 'measured', models: [{ id: 'gpt-x' }] })),
    verifyClaudeSubscriptionAuth: fake('verifyClaudeSubscriptionAuth', async () => ({ mode: 'subscription', subscriptionType: 'pro' })),
    readClaudeModels: () => ({ status: 'documented', models: [{ id: 'claude-a' }, { id: 'claude-b' }] }),
    readOpenCodeUsage: fake('readOpenCodeUsage'), readOpenCodeGoUsage: fake('readOpenCodeGoUsage'),
    readOpenCodeStats: fake('readOpenCodeStats'), readOpenCodeModels: fake('readOpenCodeModels', async () => ({ models: [] })),
    readCursorModels: fake('readCursorModels', async () => ({ models: [] })),
    readArtificialAnalysisModels: fake('readArtificialAnalysisModels', async () => ({ models: [] })),
    readOpenRouterBenchmarks: fake('readOpenRouterBenchmarks'),
    readHuggingFaceLeaderboard: fake('readHuggingFaceLeaderboard', async () => ({ entries: [] })),
    readAgentSessionTelemetry: fake('readAgentSessionTelemetry'),
    probeClaudeModelEntitlements: fake('probeClaudeModelEntitlements', async () => { throw new Error('entitlement probe must not run'); }),
    probeCursorPoolAccess: fake('probeCursorPoolAccess', async () => { throw new Error('cursor probe must not run'); }),
    catalogRefreshDeps: {
      readAa: fake('catalog.readAa'), readOpenRouter: fake('catalog.readOpenRouter'),
      fetchImpl: fake('catalog.fetch', async () => { throw new Error('catalog must not fetch'); })
    },
    ...overrides
  };
}

/** A service plus spies on the strategy-coupled methods the preflight must never reach. */
function spied(service, rec) {
  for (const method of ['snapshot', 'reformTeamOnStructuralChange']) {
    const original = service[method].bind(service);
    service[method] = async (...args) => { rec.calls.push(method); return original(...args); };
  }
  return service;
}

async function freshWorld(t, overrides = {}) {
  const home = await scratch(t, 'kairo-preflight-home-');
  const rec = recorder();
  const service = spied(createConversationService(serviceDeps(home, rec, overrides)), rec);
  return { home, rec, service };
}

// ---------- required test 1, 2, 3 (local), 4: the real CLI process ----------

test('local mode through the real CLI: no .git, no approved team, no spawn, no write, no model call', async (t) => {
  const home = await scratch(t, 'kairo-preflight-home-');
  const outside = await scratch(t, 'kairo-preflight-out-');
  const cwd = await scratch(t, 'kairo-preflight-cwd-');
  const bin = join(outside, 'bin');
  const marker = join(outside, 'spawned.log');
  await mkdir(bin);
  for (const name of ['claude', 'codex', 'opencode', 'cursor-agent', 'git']) {
    await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $@" >> "${marker}"\nexit 1\n`);
    await chmod(join(bin, name), 0o755);
  }
  await seedEvidence(home, { samplesAt: Date.now() - 60_000 });
  const before = await snapshotTree(home);
  await assert.rejects(stat(join(cwd, '.git')));
  const run = spawnSync(process.execPath, ['bin/kairo.js', 'team', 'preflight', '--json', '--cwd', cwd], {
    encoding: 'utf8', env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HARNESS_HOME: home, HOME: home }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(run.stderr, '');
  assert.doesNotMatch(run.stdout, /No approved team/);
  const out = JSON.parse(run.stdout);
  assert.equal(out.mode, 'local');
  assert.equal(out.ok, true);
  assert.deepEqual(out.providers.map((p) => p.providerId), ['claude', 'codex']);
  await assert.rejects(stat(marker), 'no provider executable was started');
  assert.deepEqual(changedPaths(before, await snapshotTree(home)), [], 'the harness home is byte-identical');
});

// Blocker 2: the inherited environment of a real agent session carries host markers that the routing commands need
// and the account-level preflight must not. The sanitized-environment test above cannot see this.
test('local mode through the real CLI with inherited mixed host markers: exit 0 and the normal report', async (t) => {
  const home = await scratch(t, 'kairo-preflight-home-');
  await seedEvidence(home, { samplesAt: Date.now() - 60_000 });
  const env = { PATH: process.env.PATH, HARNESS_HOME: home, HOME: home, CLAUDECODE: '1', CODEX_THREAD_ID: 'thread-1' };
  const run = spawnSync(process.execPath, ['bin/kairo.js', 'team', 'preflight', '--json'], { encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const out = JSON.parse(run.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.mode, 'local');
  assert.deepEqual(out.providers.map((p) => p.providerId), ['claude', 'codex']);
  assert.doesNotMatch(run.stdout, /Multiple active CLI markers/);
});

test('a routing command still fails on mixed host markers exactly as before', async (t) => {
  const home = await scratch(t, 'kairo-preflight-home-');
  const env = { PATH: process.env.PATH, HARNESS_HOME: home, HOME: home, CLAUDECODE: '1', CODEX_THREAD_ID: 'thread-1' };
  const run = spawnSync(process.execPath, ['bin/kairo.js', 'team', 'route', '--role', 'Explorer'], { encoding: 'utf8', env });
  assert.equal(run.status, 1);
  assert.match(run.stdout + run.stderr, /Multiple active CLI markers\. Bind the current host with --host claude-code\|codex\|opencode\|gentle-shell or KAIRO_HOST before routing\./);
});

test('the service keeps resolving the routing host eagerly unless it is built for the account-level preflight', () => {
  const env = { CLAUDECODE: '1', CODEX_THREAD_ID: 'thread-1' };
  assert.throws(() => createConversationService({ homeDir: '/nowhere', env }), /Multiple active CLI markers/);
  assert.doesNotThrow(() => createConversationService({ homeDir: '/nowhere', env, accountScope: true }));
});

// ---------- required tests 2, 3, 4 on the service ----------

test('local mode: zero calls of any kind, no write, no project root, nothing strategy coupled', async (t) => {
  const { home, rec, service } = await freshWorld(t);
  await seedEvidence(home);
  const before = await snapshotTree(home);
  const result = await service.preflight({ cwd: '/does/not/exist' });
  assert.equal(result.mode, 'local');
  assert.deepEqual(rec.calls, []);
  assert.deepEqual(changedPaths(before, await snapshotTree(home)), []);
});

test('local mode on an empty home reports unknown evidence and writes nothing', async (t) => {
  const { home, rec, service } = await freshWorld(t);
  const result = await service.preflight({});
  assert.equal(result.ok, true);
  for (const provider of result.providers) {
    assert.equal(provider.quota.available, false);
    assert.equal(provider.quota.validity, 'unknown');
    assert.deepEqual(provider.quota.windows, []);
    assert.ok(provider.access.models.every((model) => model.available === false));
  }
  assert.equal(result.catalog.claude.snapshot, null);
  assert.equal(result.catalog.claude.validity, 'unknown');
  assert.deepEqual(rec.calls, []);
  assert.equal((await snapshotTree(home)).size, 0);
});

// ---------- required tests 5, 3 (refresh), 7, 8, plus the OpenCode Go and benchmark fakes ----------

test('refresh works without a team or strategy and touches only the claude and codex readers', async (t) => {
  const { home, rec, service } = await freshWorld(t);
  const result = await service.preflight({ refresh: true });
  assert.equal(result.mode, 'refresh');
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  // The catalog step reads the local Artificial Analysis and OpenRouter cache files (cache-only, offline), exactly as the
  // routing refresh does; those two readers are the catalog's own, not the service's benchmark sources.
  const catalogCacheReads = ['catalog.readAa', 'catalog.readOpenRouter'];
  assert.deepEqual(rec.calls.filter((name) => !catalogCacheReads.includes(name)).sort(),
    ['readClaudeUsage', 'readCodexModels', 'readCodexUsage', 'verifyClaudeSubscriptionAuth']);
  const forbidden = rec.calls.filter((name) => !catalogCacheReads.includes(name)).filter((name) => /opencode|cursor|artificial|openrouter|hugging|probe|snapshot|reform|ownedEvidenceStore|resolveRoot|fetch|telemetry/i.test(name));
  assert.deepEqual(forbidden, [], 'no OpenCode Go, Cursor, benchmark source, probe, snapshot, re-form or aptitude call');
  const claude = result.providers.find((p) => p.providerId === 'claude');
  const codex = result.providers.find((p) => p.providerId === 'codex');
  assert.equal(claude.quota.available, true);
  assert.equal(codex.quota.available, true);
  assert.equal(codex.access.models[0].modelId, 'gpt-x');
  assert.equal(codex.access.models[0].available, true);
});

test('refresh writes only provider evidence stores: never a strategy, a routing-input cache or a team', async (t) => {
  const { home, service } = await freshWorld(t);
  const before = await snapshotTree(home);
  await service.preflight({ refresh: true });
  const written = changedPaths(before, await snapshotTree(home)).filter((path) => !path.endsWith('/'));
  assert.ok(written.length > 0, 'refresh records evidence');
  for (const path of written) {
    assert.ok([/^\.harness\/sessions\/usage-samples\//, /^\.harness\/codex-models-last-good\.json$/, /^\.harness\/catalog\//].some((rx) => rx.test(path)),
      `unexpected write: ${path}`);
  }
  assert.ok(written.some((path) => path.startsWith('.harness/sessions/usage-samples/')));
  assert.ok(written.includes('.harness/codex-models-last-good.json'));
  assert.ok(written.some((path) => path.startsWith('.harness/catalog/claude/')));
  assert.ok(!written.some((path) => /strategy|routing-input|team|reform|ledger/.test(path)));
});

// ---------- required tests 6, 7, 8 in a project that already has an active approved strategy ----------

async function approvedWorld(t) {
  const profile = () => ({ projectName: 'repo', stack: ['Node.js'], architecture: { pattern: 'x' },
    quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: 'fp-1', signals: {},
    roleRequirements: activateCatalogRoles([{ role: 'Explorer', capabilities: ['reasoning'], reason: '' }], { signals: {} }) });
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { enableProviderProbes: true, computeProjectProfile: async () => profile() } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const evidence = { codex: { terminalBenchV2: 0.8, ifBench: 0.9, endToEndSeconds: 10 }, claude: { terminalBenchV2: 0.6, ifBench: 0.8, endToEndSeconds: 20 } };
  h.modelIntelligence.scoredAll = h.modelIntelligence.scoredAll.map((row) => ({ ...row, ...evidence[row.adapterId] }));
  h.modelIntelligence.manualSelectionScoredPool = h.modelIntelligence.scoredAll;
  await draftTeam(h);
  await h.service.approveProjectStrategy({ cwd: h.root });
  const rec = recorder();
  const timestamp = iso(NOW - 60_000);
  const service = spied(createConversationService(serviceDeps(h.home, rec, {
    resolveRoot: async () => h.root, computeProjectProfile: async () => profile(), listPlans: async () => [], listRunRecords: async () => [],
    inspectExecutionAdapters: () => ['claude', 'codex'].map((id) => ({ id, available: true, launchable: true })),
    inspectEngramIntegration: () => ({}), readCursorAccessCache: async () => null,
    readCodexModels: rec.fake('readCodexModels', async () => ({ status: 'measured', models: [{ id: 'codex-model' }] })),
    readClaudeModels: () => ({ status: 'documented', models: [{ id: 'claude-opus-3-5' }] }),
    readArtificialAnalysisModels: rec.fake('readArtificialAnalysisModels', async () => ({ models: [
      { slug: 'codex-model', name: 'Codex Model', intelligenceIndex: 50, gpqa: 0.9, hle: 0.9, codingIndex: 40, terminalBenchV2: 0.8 },
      { slug: 'claude-opus-3-5', name: 'Claude Model', intelligenceIndex: 40, gpqa: 0.4, hle: 0.4, codingIndex: 90, terminalBenchV2: 0.6 }
    ] })),
    readClaudeEntitlementCache: async () => ({ fetchedAt: timestamp, subscriptionType: 'pro', models: { 'claude-opus-3-5': { status: 'allowed', probedAt: timestamp } } }),
    providerStatus: async () => ({ providers: ['claude', 'codex'].map((providerId) => ({ providerId,
      installation: { state: 'installed' }, authentication: { state: 'authenticated' } })) })
  })), rec);
  const strategyPath = join(harnessHomePaths(h.home).sessionsDir, projectKeyForPath(h.root), 'project-strategy.json');
  return { h, rec, service, strategyPath, cachePath: routingInputCachePath(h.home, h.root) };
}

test('refresh never writes a strategy or the routing-input cache, never re-forms a team, never runs an aptitude probe', async (t) => {
  const { h, rec, service, strategyPath, cachePath } = await approvedWorld(t);
  await service.refreshRoutingInputs({ cwd: h.root });
  assert.ok((await stat(cachePath)).isFile(), 'the routing-input cache exists before the preflight');
  const strategyBytes = await readFile(strategyPath);
  const cacheBytes = await readFile(cachePath);
  const strategyMtime = (await stat(strategyPath)).mtimeMs;
  const cacheMtime = (await stat(cachePath)).mtimeMs;
  const treeBefore = await snapshotTree(h.home);
  rec.calls.length = 0;
  const result = await service.preflight({ cwd: h.root, refresh: true });
  assert.equal(result.mode, 'refresh');
  assert.ok(Buffer.from(strategyBytes).equals(await readFile(strategyPath)), 'strategy bytes unchanged');
  assert.ok(Buffer.from(cacheBytes).equals(await readFile(cachePath)), 'routing-input cache bytes unchanged');
  assert.equal((await stat(strategyPath)).mtimeMs, strategyMtime, 'strategy untouched');
  assert.equal((await stat(cachePath)).mtimeMs, cacheMtime, 'routing-input cache untouched');
  const written = changedPaths(treeBefore, await snapshotTree(h.home)).filter((path) => !path.endsWith('/'));
  assert.ok(!written.some((path) => /project-strategy|routing-input|reform|ledger|manual-picks/.test(path)), written.join(','));
  assert.ok(!rec.calls.includes('reformTeamOnStructuralChange'), 'no team re-formation');
  assert.ok(!rec.calls.includes('snapshot'), 'no snapshot');
  assert.deepEqual(rec.calls.filter((name) => name.startsWith('ownedEvidenceStore')), [], 'no aptitude probe');
  assert.deepEqual(rec.calls.filter((name) => /probe/i.test(name)), [], 'no entitlement or pool probe');
});

// ---------- required test 9: configured projects keep their previous behavior ----------

test('refreshRoutingInputs keeps its previous behavior: no team throws before any read; an approved team refreshes, re-forms and re-reads', async (t) => {
  const home = await scratch(t, 'kairo-preflight-home-');
  const rec = recorder();
  const noTeam = createConversationService(serviceDeps(home, rec, { resolveRoot: async (cwd) => cwd }));
  await assert.rejects(noTeam.refreshRoutingInputs({ cwd: '/repo' }), /No approved team for this project\. Analyze and approve a project team first\./);
  assert.deepEqual(rec.calls, [], 'the guard fires before any reader is invalidated or called');

  const { h, rec: approvedRec, service } = await approvedWorld(t);
  const first = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(first.refreshed, true);
  assert.ok(first.approvedAt);
  const reads = () => approvedRec.calls.filter((name) => name === 'readCodexModels').length;
  assert.equal(reads(), 1);
  await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(reads(), 2, 'refresh invalidates the model readers, so the second refresh reads again');
  assert.equal(approvedRec.calls.filter((name) => name === 'reformTeamOnStructuralChange').length, 2, 'the structural re-form check still runs');
  await service.preflight({ refresh: true });
  assert.equal(reads(), 3, 'the preflight invalidates the shared readers too');
});

// ---------- required test 10: structured errors and exit code ----------

async function runCli(argv, service, { homeDir }) {
  const lines = [];
  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    const { options } = parseArgs(argv);
    const result = await runTeamCli(options, { homeDir, getService: () => service, log: (line) => lines.push(line) });
    return { lines, result, exitCode: process.exitCode };
  } finally { process.exitCode = before; }
}

test('a provider that does not respond yields a structured error while the other provider is still reported; exit code 1', async (t) => {
  const { home, service } = await freshWorld(t, {
    readCodexUsage: async () => ({ status: 'unknown', source: 'codex app-server account/rateLimits/read', windows: [], error: 'codex app-server timed out' }),
    readCodexModels: async () => { throw new Error('codex app-server closed'); }
  });
  const { lines, exitCode } = await runCli(['team', 'preflight', '--refresh', '--json'], service, { homeDir: home });
  const out = JSON.parse(lines.join('\n'));
  assert.equal(exitCode, 1);
  assert.equal(out.ok, false);
  const codexErrors = out.errors.filter((e) => e.provider === 'codex');
  assert.ok(codexErrors.length >= 1);
  for (const error of codexErrors) {
    assert.equal(error.code, 'provider_unresponsive');
    assert.equal(typeof error.message, 'string');
  }
  assert.ok(codexErrors.some((e) => /timed out/.test(e.message)));
  assert.ok(codexErrors.some((e) => /closed/.test(e.message)));
  const claude = out.providers.find((p) => p.providerId === 'claude');
  assert.equal(claude.quota.available, true, 'the healthy provider is still reported');
  assert.ok(claude.access.models.some((m) => m.modelId === 'claude-a'));
  assert.deepEqual(out.errors.filter((e) => e.provider === 'claude'), []);
  const codex = out.providers.find((p) => p.providerId === 'codex');
  assert.equal(codex.quota.available, false);
});

test('not installed and not authenticated keep their own error codes and never crash the command', async (t) => {
  const notInstalled = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
  const notLoggedIn = Object.assign(new Error('Claude execution requires a first-party claude.ai Pro, Max, Team, or Enterprise subscription.'),
    { code: CLAUDE_AUTH_ERRORS.SUBSCRIPTION_REQUIRED });
  for (const [failure, code] of [[notInstalled, 'provider_not_installed'], [notLoggedIn, 'provider_not_authenticated']]) {
    const { home, service } = await freshWorld(t, { verifyClaudeSubscriptionAuth: async () => { throw failure; } });
    const { lines, exitCode } = await runCli(['team', 'preflight', '--refresh', '--json'], service, { homeDir: home });
    const out = JSON.parse(lines.join('\n'));
    assert.equal(exitCode, 1);
    assert.deepEqual(out.errors.filter((e) => e.provider === 'claude').map((e) => e.code), [code]);
    assert.equal(out.providers.find((p) => p.providerId === 'codex').quota.available, true);
  }
});

test('exit code is 0 when evidence is merely unknown or expired and 1 only for errors; the text output names the error', async (t) => {
  const { home, service } = await freshWorld(t);
  const local = await runCli(['team', 'preflight'], service, { homeDir: home });
  assert.equal(local.exitCode, undefined);
  assert.match(local.lines.join('\n'), /Team preflight \(local/);
  const broken = await freshWorld(t, { readClaudeUsage: async () => ({ status: 'unknown', windows: [], error: 'claude -p "\/usage" timed out' }) });
  const refreshed = await runCli(['team', 'preflight', '--refresh'], broken.service, { homeDir: broken.home });
  assert.equal(refreshed.exitCode, 1);
  assert.match(refreshed.lines.join('\n'), /claude provider_unresponsive: claude -p "\/usage" timed out/);
});

// ---------- unknown or expired quota is never available; provenance on every observation ----------

test('unknown and expired quota are never reported as available (persisted and live)', async (t) => {
  const { home, service } = await freshWorld(t);
  // Persisted: a reset that already passed, and a sample older than the trusted quota age.
  await appendUsageSamples(home, 'codex', codexUsage(), { now: () => NOW - 3 * HOUR });
  await appendUsageSamples(home, 'claude', claudeUsage(), { now: () => NOW - 5 * 60_000 });
  const stale = await service.preflight({});
  const codexStale = stale.providers.find((p) => p.providerId === 'codex').quota;
  assert.equal(codexStale.available, false);
  assert.ok(codexStale.windows.length > 0);
  assert.ok(codexStale.windows.every((w) => w.validity === 'expired' && w.available === false), 'older than the trusted quota age');
  assert.equal(stale.providers.find((p) => p.providerId === 'claude').quota.available, true);
  // Live: reset in the past (numeric and ISO), and an unparseable reset text.
  const live = await freshWorld(t, {
    readCodexUsage: async () => codexUsage({ windows: [
      { name: '5h', remainingPercent: 40, windowDurationMins: 300, resetsAt: (NOW - HOUR) / 1000, resetsAtIso: iso(NOW - HOUR) },
      { name: 'weekly', remainingPercent: 70, windowDurationMins: 10080, resetsAt: (NOW + 3 * 24 * HOUR) / 1000 }
    ] }),
    readClaudeUsage: async () => claudeUsage({ windows: [
      { label: 'Current session', remainingPercent: 90, resetsAt: 'Sep 11 at 7:09pm (America/Mexico_City)' },
      { label: 'Current week (all models)', remainingPercent: 92, resetsAt: iso(NOW - 2 * HOUR) }
    ] })
  });
  const result = await live.service.preflight({ refresh: true });
  const codexWindows = result.providers.find((p) => p.providerId === 'codex').quota.windows;
  assert.equal(codexWindows.find((w) => w.kind === '5h').validity, 'expired');
  assert.equal(codexWindows.find((w) => w.kind === 'weekly').validity, 'fresh');
  const claudeWindows = result.providers.find((p) => p.providerId === 'claude').quota.windows;
  assert.deepEqual(claudeWindows.map((w) => w.validity).sort(), ['expired', 'unknown']);
  for (const provider of result.providers) {
    assert.equal(provider.quota.available, false, `${provider.providerId} has an expired or unknown window`);
    for (const window of provider.quota.windows) assert.equal(window.available, window.validity === 'fresh' && window.remainingPercent > 0);
  }
  const exhausted = await freshWorld(t, { readCodexUsage: async () => codexUsage({ status: 'exhausted', ordinaryUsageAllowed: false }) });
  const exhaustedResult = await exhausted.service.preflight({ refresh: true });
  assert.equal(exhaustedResult.providers.find((p) => p.providerId === 'codex').quota.available, false);
});

test('stage 02 Unit 2: the Claude /usage probe records trusted rows; unregistered Claude rows are unknown, never available or exhausted', async (t) => {
  // Refresh through the service's own Claude /usage probe (a stub of its result): the rows carry the registered 'claude-usage' source.
  const { home, service } = await freshWorld(t);
  await service.preflight({ refresh: true });
  const rows = await readUsageSamples(home, 'claude', { now: () => NOW });
  assert.ok(rows.length === 2 && rows.every((row) => row.source === 'claude-usage' && row.kind === 'observed'), JSON.stringify(rows));
  assert.deepEqual((await latestObservedWindows(home, 'claude', { now: () => NOW })).map((w) => w.state), ['observed', 'observed']);
  const local = (await service.preflight({})).providers.find((p) => p.providerId === 'claude').quota;
  assert.equal(local.available, true);
  assert.equal('unknownWindows' in local, false);
  // Rows of an older build, written as 'unregistered', prove nothing: the local preflight reports the Claude quota unknown.
  const old = await scratch(t, 'kairo-preflight-unregistered-');
  const path = usageSamplesPath(old, 'claude');
  await mkdir(dirname(path), { recursive: true });
  const row = (window, remaining, resets) => JSON.stringify({ provider: 'claude', window, remainingPercent: remaining, resetsAt: resets, timestamp: NOW - 60_000,
    source: 'unregistered', kind: 'observed', observedAt: NOW - 60_000, validUntil: NOW + 29 * 60_000, account: { identity: 'unknown' } });
  await writeFile(path, `${row('5h', 90, NOW + 3 * HOUR)}\n${row('weekly', 92, NOW + 4 * 24 * HOUR)}\n`);
  const unknown = (await createConversationService(serviceDeps(old, recorder())).preflight({})).providers.find((p) => p.providerId === 'claude').quota;
  assert.equal(unknown.available, false);
  assert.equal(unknown.validity, 'unknown');
  assert.equal('exhausted' in unknown, false);
  assert.deepEqual(unknown.unknownWindows, [{ kind: '5h', reason: 'no-trusted-evidence' }, { kind: 'weekly', reason: 'no-trusted-evidence' }]);
});

test('stage 02 Unit 2 previous behavior: an expired trusted window keeps validity expired when the other window has no evidence', async (t) => {
  // Probes recorded three days ago: the five-hour reset is outside its window then, so only the weekly row is stored, and it is expired.
  const { home, service } = await freshWorld(t);
  await appendUsageSamples(home, 'codex', codexUsage(), { now: () => NOW - 3 * 24 * HOUR });
  await appendUsageSamples(home, 'claude', claudeUsage(), { now: () => NOW - 3 * 24 * HOUR });
  const result = await service.preflight({});
  for (const providerId of ['claude', 'codex']) {
    const quota = result.providers.find((p) => p.providerId === providerId).quota;
    assert.equal(quota.validity, 'expired', providerId);
    assert.equal(quota.available, false, providerId);
    assert.equal('exhausted' in quota, false, providerId);
    assert.deepEqual(quota.windows.map((w) => [w.kind, w.validity]), [['weekly', 'expired']], providerId);
    assert.deepEqual(quota.unknownWindows, [{ kind: '5h', reason: 'no-observation' }], providerId);
  }
});

test('an account-level denial survives the sample store: refresh then local never reports available', async (t) => {
  const home = await scratch(t, 'kairo-preflight-home-');
  const rec = recorder();
  const refreshing = createConversationService(serviceDeps(home, rec, {
    readCodexUsage: async () => codexUsage({ status: 'measured', ordinaryUsageAllowed: false })
  }));
  const refreshed = await refreshing.preflight({ refresh: true });
  const live = refreshed.providers.find((p) => p.providerId === 'codex').quota;
  assert.ok(live.windows.every((w) => w.remainingPercent > 0), 'the denial is not explained by an empty window');
  assert.equal(live.available, false);
  const local = await createConversationService(serviceDeps(home, recorder())).preflight({});
  const persisted = local.providers.find((p) => p.providerId === 'codex').quota;
  assert.equal(persisted.available, false, 'local mode must not claim what refresh refused');
  assert.equal(persisted.exhausted, true);
  assert.ok(persisted.windows.length > 0 && persisted.windows.every((w) => w.remainingPercent > 0));
  // The other provider, whose usage was allowed, is still available.
  assert.equal(local.providers.find((p) => p.providerId === 'claude').quota.available, true);
});

test('a later probe without the denial supersedes it, and samples written before the field existed still load', async (t) => {
  const home = await scratch(t, 'kairo-preflight-home-');
  const denied = codexUsage({ ordinaryUsageAllowed: false });
  await appendUsageSamples(home, 'codex', denied, { now: () => NOW - 10 * 60_000 });
  await appendUsageSamples(home, 'codex', codexUsage(), { now: () => NOW - 60_000 });
  const service = createConversationService(serviceDeps(home, recorder()));
  assert.equal((await service.preflight({})).providers.find((p) => p.providerId === 'codex').quota.available, true);

  // A sample file written by an older build: no denial field at all.
  const legacy = await scratch(t, 'kairo-preflight-legacy-');
  const path = usageSamplesPath(legacy, 'codex');
  await mkdir(dirname(path), { recursive: true });
  const row = (window, remaining, resets) => JSON.stringify({ provider: 'codex', window, remainingPercent: remaining, resetsAt: resets, timestamp: NOW - 60_000 });
  await writeFile(path, `${row('5h', 43, NOW + 2 * HOUR)}\n${row('weekly', 88, NOW + 3 * 24 * HOUR)}\n`);
  assert.equal((await readUsageSamples(legacy, 'codex', { now: () => NOW })).length, 2);
  const old = await createConversationService(serviceDeps(legacy, recorder())).preflight({});
  const quota = old.providers.find((p) => p.providerId === 'codex').quota;
  // Stage 02 Unit 2: legacy rows still load but prove nothing (trusted-observation rule): unknown, not available and not exhausted.
  // Before, the local preflight reported them available.
  assert.equal(quota.available, false);
  assert.equal(quota.validity, 'unknown');
  assert.deepEqual(quota.unknownWindows, [{ kind: '5h', reason: 'legacy-only' }, { kind: 'weekly', reason: 'legacy-only' }]);
  assert.equal('exhausted' in quota, false);
  // Appending next to legacy rows keeps them and the new field is only present when a denial was observed.
  const written = await appendUsageSamples(legacy, 'codex', codexUsage(), { now: () => NOW });
  assert.ok(written.every((r) => !('exhausted' in r)));
  assert.equal((await readUsageSamples(legacy, 'codex', { now: () => NOW })).length, 4);
});

test('an expired Claude entitlement and an expired Codex catalog are not available; the 7 day and 24 hour rules apply', async (t) => {
  const { home, service } = await freshWorld(t);
  await seedEvidence(home);
  await writeFile(harnessHomePaths(home).codexModelsLastGoodPath, JSON.stringify({ savedAt: NOW - 25 * HOUR, models: [{ id: 'gpt-x' }] }));
  const result = await service.preflight({});
  const claude = result.providers.find((p) => p.providerId === 'claude').access.models;
  assert.equal(claude.find((m) => m.modelId === 'claude-a').available, true);
  assert.equal(claude.find((m) => m.modelId === 'claude-a').validity, 'fresh');
  assert.equal(claude.find((m) => m.modelId === 'claude-b').available, false);
  assert.equal(claude.find((m) => m.modelId === 'claude-b').validity, 'expired');
  const codex = result.providers.find((p) => p.providerId === 'codex').access.models;
  assert.ok(codex.length > 0 && codex.every((m) => m.available === false && m.validity === 'expired'));
});

test('every observation carries source, observedAt, age and validity in both modes', async (t) => {
  for (const refresh of [false, true]) {
    const { home, service } = await freshWorld(t);
    await seedEvidence(home);
    const result = await service.preflight({ refresh });
    const observations = [
      ...result.providers.flatMap((p) => p.quota.windows.map((o) => ['quota', o])),
      ...result.providers.flatMap((p) => p.access.models.map((o) => ['access', o])),
      ['catalog', result.catalog.claude]
    ];
    assert.ok(observations.length >= 7, `${refresh}: ${observations.length}`);
    for (const [kind, observation] of observations) {
      const label = `${refresh ? 'refresh' : 'local'} ${kind} ${observation.modelId ?? observation.kind ?? ''}`;
      assert.equal(typeof observation.source, 'string', label);
      assert.ok(observation.source.length > 0, label);
      assert.ok(VALIDITY.has(observation.validity), label);
      assert.ok('observedAt' in observation && 'ageSeconds' in observation, label);
      if (observation.validity === 'fresh') {
        assert.ok(Number.isFinite(Date.parse(observation.observedAt)), label);
        assert.ok(Number.isInteger(observation.ageSeconds) && observation.ageSeconds >= 0, label);
      }
    }
    assert.equal(result.catalog.claude.validity, refresh ? 'fresh' : 'unknown');
    assert.ok(JSON.stringify(result).length > 0);
    assert.match(formatPreflight(result), /source/);
  }
});

test('the preflight refresh and the routing refresh publish the same catalog snapshot for equivalent inputs', async (t) => {
  // Routing side: an approved team, so refreshRoutingInputs is allowed to run.
  const { h, service: routing } = await approvedWorld(t);
  await routing.refreshRoutingInputs({ cwd: h.root });
  // Preflight side: no team, a separate home, the same Claude catalog, entitlement cache and offline catalog readers.
  const timestamp = iso(NOW - 60_000);
  const { home, service: preflight } = await freshWorld(t, {
    readClaudeModels: () => ({ status: 'documented', models: [{ id: 'claude-opus-3-5' }] }),
    readClaudeEntitlementCache: async () => ({ fetchedAt: timestamp, subscriptionType: 'pro', models: { 'claude-opus-3-5': { status: 'allowed', probedAt: timestamp } } })
  });
  const result = await preflight.preflight({ refresh: true });
  assert.notEqual(result.catalog.claude.refresh.state, 'failed');
  const read = async (dir) => JSON.parse(await readFile(join(harnessHomePaths(dir).catalogDir, 'claude', 'current.json'), 'utf8'));
  const fromRouting = await read(h.home);
  const fromPreflight = await read(home);
  assert.equal(fromPreflight.provider, 'claude');
  assert.equal(fromPreflight.digest, fromRouting.digest);
});

test('team preflight is a real command: parseArgs and help know it', () => {
  const parsed = parseArgs(['team', 'preflight', '--refresh', '--json', '--cwd', '/x']).options;
  assert.equal(parsed.teamAction, 'preflight');
  assert.equal(parsed.refresh, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.cwd, '/x');
  assert.notEqual(parseArgs(['team', 'preflight']).options.refresh, true);
});
