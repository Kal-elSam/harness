// C1 integration: the catalog refresh rides the routing refresh without ever
// touching routing. Offline: injected readers, no provider call, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { harness, draftTeam } from './helpers/setup-harness.js';
import { createConversationService } from '../src/global/team/service.js';
import { activateCatalogRoles } from '../src/global/intelligence/role-registry.js';
import { routingInputCachePath, runTeamRouteCli } from '../src/global/team/routing-input-cache.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { resolveClaudeEntitlements } from '../src/global/observability/claude-entitlement-store.js';
import { readClaudeModels } from '../src/global/observability/claude-models.js';
import { claudeEntitlementsToAccessMap } from '../src/global/catalog/entitlement-map.js';
import { mergeCatalogSources } from '../src/global/catalog/merge.js';
import { refreshClaudeCatalog } from '../src/global/catalog/refresh.js';
import { readClaudeCatalog } from '../src/global/catalog/adapters/claude-compat.js';
import { readPendingReevaluation, clearPendingReevaluation, readCatalogAcks, readCatalogChanges } from '../src/global/catalog/notice.js';
import { runTeamCatalogCli } from '../src/global/catalog/catalog-cli.js';
import { runTeamProvidersCli } from '../src/global/team/providers-cli.js';
import { parseArgs } from '../src/cli.js';

const HINT = 'claude-fable-5-2';
const NOW = Date.parse('2026-11-18T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 3_600_000;
const sha = (text) => createHash('sha256').update(text).digest('hex');

// ---------- entitlement -> access mapping ----------

test('entitlement states map onto the catalog access enum; never-tested, expired and temporary stay unmapped', () => {
  const cache = { subscriptionType: 'pro', fetchedAt: iso(NOW), models: {
    'm-allowed': { status: 'allowed', probedAt: iso(NOW - HOUR) },
    'm-denied': { status: 'denied', reason: 'credits_required', probedAt: iso(NOW - HOUR) },
    'm-timeout': { status: 'probe_timeout', cause: 'timeout', attempts: 2, timeoutMs: 1000, probedAt: iso(NOW - 5 * 60_000) },
    'm-timeout-old': { status: 'probe_timeout', cause: 'timeout', probedAt: iso(NOW - 2 * HOUR) },
    'm-expired': { status: 'allowed', probedAt: iso(NOW - 8 * 24 * HOUR) },
    'm-limit': { status: 'unverified', limit: 'temporary', retryAfterMs: 300000, probedAt: iso(NOW - 60_000) }
  } };
  const resolved = resolveClaudeEntitlements({ cache, subscriptionType: 'pro', now: NOW,
    catalogIds: ['m-allowed', 'm-denied', 'm-timeout', 'm-timeout-old', 'm-expired', 'm-limit', 'm-never'] });
  const map = claudeEntitlementsToAccessMap(resolved);
  assert.deepEqual(map, {
    'm-allowed': { access: 'allowed', fetchedAt: iso(NOW - HOUR) },
    'm-denied': { access: 'denied', fetchedAt: iso(NOW - HOUR) },
    'm-timeout': { access: 'probe_timeout', fetchedAt: iso(NOW - 5 * 60_000) }
  });
});

test('the access mapper tolerates junk and never throws', () => {
  for (const input of [null, undefined, 'x', 3, [], { a: null }, { a: { status: 'allowed' } }, { a: { status: 'bogus', probedAt: iso(NOW) } }]) {
    assert.doesNotThrow(() => claudeEntitlementsToAccessMap(input));
  }
  assert.deepEqual(claudeEntitlementsToAccessMap(null), {});
  // An allowed state without a usable time is not proof: it is not mapped.
  assert.deepEqual(claudeEntitlementsToAccessMap({ a: { status: 'allowed' } }), {});
});

test('a mapped probe_timeout reaches the merged view and an unmapped never-tested id stays unverified', () => {
  const documented = ['claude-opus-5-5', 'claude-sonnet-5-5'].map((id) => ({ id, existence: 'documented', displayName: id,
    evidenceRefs: [{ source: 'documented', slug: id, fetchedAt: null }] }));
  const accessMap = claudeEntitlementsToAccessMap({
    'claude-opus-5-5': { status: 'unverified', evidenceState: 'probe_timeout', probedAt: iso(NOW - 60_000) },
    'claude-sonnet-5-5': { status: 'unverified', evidenceState: 'never_tested', probedAt: null }
  });
  const models = mergeCatalogSources({ documented, accessMap, nowMs: NOW });
  assert.equal(models.find((m) => m.id === 'claude-opus-5-5').access, 'probe_timeout');
  assert.equal(models.find((m) => m.id === 'claude-sonnet-5-5').access, 'unverified');
});

// ---------- service world ----------

async function world(t, { extra = {}, aa } = {}) {
  const state = { aa: aa ?? { fetchedAt: new Date().toISOString(), models: [] }, throwFetch: 0, probeCalls: 0 };
  const profile = () => ({ projectName: 'repo', stack: ['Node.js'], architecture: { pattern: 'x' },
    quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: 'fp-1', signals: {},
    roleRequirements: activateCatalogRoles([{ role: 'Explorer', capabilities: ['reasoning'], reason: '' }], { signals: {} }) });
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { enableProviderProbes: true, computeProjectProfile: async () => profile() } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const evidence = { codex: { terminalBenchV2: 0.8, ifBench: 0.9, endToEndSeconds: 10 }, claude: { terminalBenchV2: 0.6, ifBench: 0.8, endToEndSeconds: 20 } };
  h.modelIntelligence.scoredAll = h.modelIntelligence.scoredAll.map(row => ({ ...row, ...evidence[row.adapterId] }));
  h.modelIntelligence.manualSelectionScoredPool = h.modelIntelligence.scoredAll;
  await draftTeam(h);
  await h.service.approveProjectStrategy({ cwd: h.root });
  const timestamp = new Date().toISOString();
  const service = createConversationService({ homeDir: h.home, resolveRoot: async () => h.root, enableProviderProbes: true,
    computeProjectProfile: async () => profile(), listPlans: async () => [], recoverRuns: async () => {}, listRunRecords: async () => [],
    inspectExecutionAdapters: () => ['claude', 'codex'].map(id => ({ id, available: true, launchable: true })),
    inspectEngramIntegration: () => ({}), readCodexUsage: async () => null, readClaudeUsage: async () => null,
    readOpenCodeUsage: async () => null, readCodexModels: async () => ({ status: 'measured', models: [{ id: 'codex-model' }] }),
    readClaudeModels: () => ({ status: 'documented', models: [{ id: 'claude-opus-3-5' }] }), readOpenCodeModels: async () => ({ models: [] }),
    readCursorModels: async () => ({ models: [] }), readCursorAccessCache: async () => null,
    readArtificialAnalysisModels: async () => ({ models: [
      { slug: 'codex-model', name: 'Codex Model', intelligenceIndex: 50, gpqa: 0.9, hle: 0.9, codingIndex: 40, terminalBenchV2: 0.8 },
      { slug: 'claude-opus-3-5', name: 'Claude Model', intelligenceIndex: 40, gpqa: 0.4, hle: 0.4, codingIndex: 90, terminalBenchV2: 0.6 }
    ] }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: 'subscription', subscriptionType: 'pro' }),
    readClaudeEntitlementCache: async () => ({ fetchedAt: timestamp, subscriptionType: 'pro', models: {
      'claude-opus-3-5': { status: 'allowed', probedAt: timestamp } } }),
    probeClaudeModelEntitlements: async () => { state.probeCalls += 1; throw new Error('probe must not run'); },
    catalogRefreshDeps: {
      readAa: async () => state.aa, readOpenRouter: async () => null,
      fetchImpl: async () => { state.throwFetch += 1; throw new Error('catalog must not fetch'); }
    },
    readHuggingFaceLeaderboard: async () => ({ entries: [] }), readAgentSessionTelemetry: async () => null,
    providerStatus: async () => ({ providers: ['claude', 'codex'].map(providerId => ({ providerId,
      installation: { state: 'installed' }, authentication: { state: 'authenticated' } })) }),
    ...extra
  });
  const strategyPath = join(harnessHomePaths(h.home).sessionsDir, projectKeyForPath(h.root), 'project-strategy.json');
  return { h, state, service, strategyPath };
}

const withHint = (state) => { state.aa = { fetchedAt: new Date().toISOString(), models: [{ slug: HINT, creator: 'anthropic' }, { slug: `${HINT}-high`, creator: 'anthropic' }] }; };

test('a changed catalog leaves a pending notice and never touches the approved team or strategy bytes', async t => {
  const { h, state, service, strategyPath } = await world(t);
  const baseline = await service.refreshRoutingInputs({ cwd: h.root });
  assert.deepEqual(Object.keys(baseline).sort(), ['approvedAt', 'refreshed'], 'a baseline snapshot adds nothing to the result shape');
  assert.equal(await readPendingReevaluation(h.home, 'claude'), null);
  const bytesBefore = readFileSync(strategyPath);
  withHint(state);
  const changed = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(changed.refreshed, true);
  assert.equal(changed.catalogRefresh.state, 'written');
  assert.equal(changed.catalogRefresh.changed, true);
  assert.equal(sha(readFileSync(strategyPath)), sha(bytesBefore), 'strategy store bytes unchanged');
  const pending = await readPendingReevaluation(h.home, 'claude');
  assert.ok(pending, 'a pending re-evaluation notice exists');
  assert.deepEqual(pending.changes.at(-1).summary.added, [HINT]);
});

test('a hint-only id never reaches routing inputs, only the catalog candidates', async t => {
  const { h, state, service } = await world(t);
  await service.refreshRoutingInputs({ cwd: h.root });
  withHint(state);
  await service.refreshRoutingInputs({ cwd: h.root });
  const cacheText = await readFile(routingInputCachePath(h.home, h.root), 'utf8');
  assert.doesNotMatch(cacheText, new RegExp(HINT), 'routing cache holds no hint id');
  const snap = await service.snapshot({ cwd: h.root });
  assert.doesNotMatch(JSON.stringify(snap.modelIntelligence), new RegExp(HINT), 'routing candidates hold no hint id');
  assert.ok(!readClaudeModels().models.some(m => m.id === HINT), 'readClaudeModels is unchanged');
  const view = await readClaudeCatalog({ homeDir: h.home, nowMs: Date.now() });
  assert.ok(view.candidates.some(m => m.id === HINT && m.discoveryState === 'discovered' && m.launchable === false));
  assert.ok(!view.models.some(m => m.id === HINT));
  const lines = [];
  await runTeamCatalogCli({ json: true }, { homeDir: h.home, log: line => lines.push(line) });
  const out = JSON.parse(lines.join('\n'));
  assert.ok(out.candidates.some(m => m.id === HINT));
  assert.ok(!out.models.some(m => m.id === HINT));
});

test('the catalog refresh never probes, fetches or spawns', async t => {
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched += 1; throw new Error('network is forbidden'); };
  t.after(() => { globalThis.fetch = realFetch; });
  const { h, state, service } = await world(t);
  await service.refreshRoutingInputs({ cwd: h.root });
  withHint(state);
  await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(state.probeCalls, 0, 'no entitlement probe');
  assert.equal(state.throwFetch, 0, 'the injected fetch was never called');
  assert.equal(fetched, 0, 'no global fetch');
});

test('the entitlement store state feeds the catalog access of a documented id', async t => {
  const timestamp = new Date().toISOString();
  const { h, service } = await world(t, { extra: {
    readClaudeModels: () => ({ status: 'documented', models: [{ id: 'claude-opus-3-5' }] }),
    readClaudeEntitlementCache: async () => ({ fetchedAt: timestamp, subscriptionType: 'pro', models: {
      'claude-opus-3-5': { status: 'probe_timeout', cause: 'timeout', probedAt: timestamp } } })
  } });
  await service.refreshRoutingInputs({ cwd: h.root });
  const view = await readClaudeCatalog({ homeDir: h.home, nowMs: Date.now() });
  assert.equal(view.models.find(m => m.id === 'claude-opus-3-5').access, 'probe_timeout');
});

test('a catalog refresh failure never breaks the routing refresh nor changes the team', async t => {
  for (const failure of [
    { refreshClaudeCatalog: async () => { throw new Error('disk exploded /secret/path'); } },
    { refreshClaudeCatalog: async () => ({ status: 'failed', reason: 'collect_failed' }) },
    { refreshClaudeCatalog: () => { throw new Error('sync boom'); } }
  ]) {
    const { h, service, strategyPath } = await world(t, { extra: failure });
    const before = readFileSync(strategyPath);
    const result = await service.refreshRoutingInputs({ cwd: h.root });
    assert.equal(result.refreshed, true);
    assert.equal(result.reformError, undefined);
    assert.equal(result.catalogRefresh.state, 'failed');
    assert.match(result.catalogRefresh.reason, /^[a-z_]+$/, 'a reason code, never a raw message');
    assert.doesNotMatch(JSON.stringify(result.catalogRefresh), /secret|exploded|boom/);
    assert.equal(sha(readFileSync(strategyPath)), sha(before));
  }
});

test('an unreadable documented list is skipped silently so the plain result shape is kept', async t => {
  const { h, service } = await world(t, { extra: { readClaudeModels: () => ({ models: [{ id: 'claude-opus-3-5' }] }) } });
  const result = await service.refreshRoutingInputs({ cwd: h.root });
  assert.deepEqual(Object.keys(result).sort(), ['approvedAt', 'refreshed']);
});

// ---------- team route --refresh surface ----------

test('team route --refresh adds one notice line and an additive JSON field only while a notice is pending', async t => {
  const { h, state, service } = await world(t);
  const run = async (options = {}) => {
    const lines = [];
    const result = await runTeamRouteCli({ refresh: true, cwd: h.root, ...options }, { homeDir: h.home, service, resolveRoot: async () => h.root, log: line => lines.push(line) });
    return { lines, result };
  };
  const plain = await run();
  assert.deepEqual(plain.lines, ['Routing inputs refreshed.'], 'no notice: output is unchanged');
  const plainJson = await run({ json: true });
  assert.equal(Object.hasOwn(JSON.parse(plainJson.lines.at(-1)), 'catalogReevaluation'), false);
  withHint(state);
  const noted = await run();
  assert.equal(noted.lines.length, 2, noted.lines.join('\n'));
  assert.match(noted.lines[0], /^Model catalog changed \(claude\): 1 new \(claude-fable-5-2\)/);
  assert.match(noted.lines[0], /approved teams? unchanged/i);
  assert.match(noted.lines[0], /kairo team catalog/);
  assert.equal(noted.lines.at(-1), 'Routing inputs refreshed.');
  const json = JSON.parse((await run({ json: true })).lines.at(-1));
  assert.equal(json.catalogReevaluation.pending, true);
  assert.equal(json.catalogReevaluation.provider, 'claude');
  assert.deepEqual(json.catalogReevaluation.added, [HINT]);
  await clearPendingReevaluation(h.home, 'claude');
  assert.deepEqual((await run()).lines, ['Routing inputs refreshed.'], 'cleared notice: output is plain again');
});

test('team route without --refresh never reads or prints the catalog notice', async t => {
  const { h, state, service } = await world(t);
  await service.refreshRoutingInputs({ cwd: h.root });
  withHint(state);
  await service.refreshRoutingInputs({ cwd: h.root });
  const lines = [];
  await runTeamRouteCli({ role: 'Explorer', cwd: h.root }, { homeDir: h.home, resolveRoot: async () => h.root, log: line => lines.push(line) });
  assert.doesNotMatch(lines.join('\n'), /catalog/i);
});

// ---------- team providers unchanged ----------

test('team providers output is identical with and without a pending catalog notice', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kairo-catalog-providers-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const status = async () => ({ providers: [{ providerId: 'claude', installation: { state: 'installed' }, authentication: { state: 'authenticated' },
    quota: { state: 'available', remainingPercent: 80 }, modelAccess: { models: [{ modelId: 'claude-opus-5-5', state: 'allowed', evidence: 'allowed' }] } }] });
  const run = async (json) => {
    const lines = [];
    await runTeamProvidersCli({ json, cwd: home }, { homeDir: home, teamProviders: ['claude'], status, log: line => lines.push(line) });
    return lines;
  };
  const before = [await run(false), await run(true)];
  await refreshClaudeCatalog({ homeDir: home, now: () => NOW, deps: { readAa: async () => ({ fetchedAt: iso(NOW), models: [] }), readOpenRouter: async () => null } });
  await refreshClaudeCatalog({ homeDir: home, now: () => NOW + 1000, deps: { readAa: async () => ({ fetchedAt: iso(NOW), models: [{ slug: HINT, creator: 'anthropic' }] }), readOpenRouter: async () => null } });
  assert.ok(await readPendingReevaluation(home, 'claude'));
  assert.deepEqual([await run(false), await run(true)], before);
  assert.doesNotMatch(JSON.stringify(before), new RegExp(HINT));
});

// ---------- team catalog read command ----------

async function treeHashes(dir) {
  const out = {};
  const walk = async (current) => {
    let entries = [];
    try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path); else out[path] = sha(await readFile(path));
    }
  };
  await walk(dir);
  return out;
}

async function catalogHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-catalog-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const refresh = (at, models) => refreshClaudeCatalog({ homeDir: home, now: () => at, deps: {
    readAa: async () => ({ fetchedAt: iso(at), models }), readOpenRouter: async () => null,
    readModels: () => ({ status: 'documented', models: [{ id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' }, { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5' }] }),
    readAccessMap: async () => ({ 'claude-opus-5-5': { access: 'allowed', fetchedAt: iso(at - HOUR) } })
  } });
  await refresh(NOW, []);
  await refresh(NOW + 60_000, [{ slug: HINT, creator: 'anthropic' }]);
  return home;
}

test('team catalog --json prints launchable models, hint candidates, last diff and the pending notice', async t => {
  const home = await catalogHome(t);
  const lines = [];
  await runTeamCatalogCli({ json: true }, { homeDir: home, nowMs: NOW + 120_000, log: line => lines.push(line) });
  const out = JSON.parse(lines.join('\n'));
  assert.equal(out.provider, 'claude');
  const opus = out.models.find(m => m.id === 'claude-opus-5-5');
  assert.deepEqual([opus.existence, opus.access, opus.discoveryState, opus.launchable], ['documented', 'allowed', 'access_verified', true]);
  const sonnet = out.models.find(m => m.id === 'claude-sonnet-5-5');
  assert.deepEqual([sonnet.access, sonnet.discoveryState, sonnet.launchable], ['unverified', 'listed', false]);
  const hint = out.candidates.find(m => m.id === HINT);
  assert.deepEqual([hint.existence, hint.discoveryState, hint.launchable, hint.probePolicy], ['hint', 'discovered', false, 'owner_consent']);
  assert.deepEqual(out.lastChange.summary.added, [HINT]);
  assert.equal(out.pendingReevaluation.pending, true);
  assert.equal(out.snapshot.digest.length > 8, true);
});

test('team catalog text separates launchable models from candidates and names the pending notice', async t => {
  const home = await catalogHome(t);
  const lines = [];
  await runTeamCatalogCli({}, { homeDir: home, nowMs: NOW + 120_000, log: line => lines.push(line) });
  const text = lines.join('\n');
  assert.match(text, /Launchable models/);
  assert.match(text, /claude-opus-5-5.*existence=documented.*access=allowed.*state=access_verified/);
  assert.match(text, /Listed, not launchable/);
  assert.match(text, /claude-sonnet-5-5.*access=unverified/);
  assert.match(text, /Candidates \(hints: discovered, not routable\)/);
  assert.match(text, /claude-fable-5-2.*probePolicy=owner_consent/);
  assert.match(text, /Last change/);
  assert.match(text, /Pending re-evaluation: yes/);
});

test('team catalog is read-only: no write, no probe, no network, same bytes before and after', async t => {
  const home = await catalogHome(t);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network is forbidden'); };
  t.after(() => { globalThis.fetch = realFetch; });
  const before = await treeHashes(home);
  await runTeamCatalogCli({ json: true }, { homeDir: home, log: () => {} });
  await runTeamCatalogCli({}, { homeDir: home, log: () => {} });
  assert.deepEqual(await treeHashes(home), before);
});

test('team catalog without a snapshot shows the documented list and no notice', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kairo-catalog-empty-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const lines = [];
  await runTeamCatalogCli({ json: true }, { homeDir: home, log: line => lines.push(line) });
  const out = JSON.parse(lines.join('\n'));
  assert.equal(out.snapshot, null);
  assert.deepEqual(out.candidates, []);
  assert.equal(out.lastChange, null);
  assert.equal(out.pendingReevaluation.pending, false);
  assert.ok(out.models.length > 0);
});

test('team catalog accepts only the claude provider', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kairo-catalog-prov-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const lines = [];
  const previous = process.exitCode;
  const ok = await runTeamCatalogCli({ json: true, provider: 'claude' }, { homeDir: home, log: line => lines.push(line) });
  assert.equal(ok.provider, 'claude');
  const bad = await runTeamCatalogCli({ provider: 'codex' }, { homeDir: home, log: line => lines.push(line) });
  assert.equal(bad, null);
  assert.match(lines.at(-1), /Unknown catalog provider "codex"/);
  assert.equal(process.exitCode, 1);
  process.exitCode = previous;
});

test('team catalog --ack clears the pending notice, records the ack and keeps history and snapshots', async t => {
  const home = await catalogHome(t);
  const before = await treeHashes(harnessHomePaths(home).catalogDir);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network is forbidden'); };
  t.after(() => { globalThis.fetch = realFetch; });
  const changesBefore = await readCatalogChanges(home, 'claude');
  const pending = await readPendingReevaluation(home, 'claude');
  const lines = [];
  const probes = [];
  const report = await runTeamCatalogCli({ ack: true }, { homeDir: home, log: line => lines.push(line),
    readModels: () => { probes.push('models'); return { status: 'documented', models: [] }; } });
  assert.equal(report.acknowledged, true);
  assert.equal(await readPendingReevaluation(home, 'claude'), null);
  assert.match(lines.join('\n'), /Acknowledged/);
  assert.match(lines.join('\n'), new RegExp(pending.toDigest.slice(0, 8)));
  assert.match(lines.join('\n'), /approved teams (are )?(not modified|unchanged)/i);
  assert.deepEqual(probes, [], 'no model reader, probe or fetch');
  const acks = await readCatalogAcks(home, 'claude');
  assert.equal(acks.length, 1);
  assert.equal(acks[0].digest, pending.toDigest);
  assert.deepEqual(await readCatalogChanges(home, 'claude'), changesBefore, 'change history preserved');
  const after = await treeHashes(harnessHomePaths(home).catalogDir);
  for (const [path, hash] of Object.entries(before)) {
    if (path.endsWith('pending-reevaluation.json')) assert.equal(after[path], undefined);
    else if (path.endsWith('changes.jsonl')) assert.ok(after[path]);
    else assert.equal(after[path], hash, `${path} untouched`);
  }
  const text = [];
  await runTeamCatalogCli({}, { homeDir: home, nowMs: NOW + 120_000, log: line => text.push(line) });
  assert.match(text.join('\n'), /Pending re-evaluation: none/);
});

test('team catalog --ack is idempotent and says plainly that nothing is pending, exit 0', async t => {
  const home = await catalogHome(t);
  await runTeamCatalogCli({ ack: true }, { homeDir: home, log: () => {} });
  const snapshot = await treeHashes(harnessHomePaths(home).catalogDir);
  const previous = process.exitCode;
  process.exitCode = 0;
  const lines = [];
  const result = await runTeamCatalogCli({ ack: true }, { homeDir: home, log: line => lines.push(line) });
  assert.equal(result.acknowledged, false);
  assert.equal(result.pending, false);
  assert.match(lines.join('\n'), /No pending re-evaluation notice to acknowledge \(claude\)/);
  assert.equal(process.exitCode, 0);
  process.exitCode = previous;
  assert.deepEqual(await treeHashes(harnessHomePaths(home).catalogDir), snapshot, 'nothing written');
  const json = [];
  await runTeamCatalogCli({ ack: true, json: true }, { homeDir: home, log: line => json.push(line) });
  assert.deepEqual(JSON.parse(json.join('\n')), { provider: 'claude', acknowledged: false, pending: false });
  const bare = await mkdtemp(join(tmpdir(), 'kairo-catalog-ack-empty-'));
  t.after(() => rm(bare, { recursive: true, force: true }));
  await runTeamCatalogCli({ ack: true }, { homeDir: bare, log: () => {} });
  assert.deepEqual(await treeHashes(harnessHomePaths(bare).catalogDir), {}, 'a home without a catalog stays empty');
});

test('team catalog --ack --json reports what was acknowledged', async t => {
  const home = await catalogHome(t);
  const pending = await readPendingReevaluation(home, 'claude');
  const lines = [];
  await runTeamCatalogCli({ ack: true, json: true }, { homeDir: home, log: line => lines.push(line) });
  const out = JSON.parse(lines.join('\n'));
  assert.equal(out.acknowledged, true);
  assert.equal(out.provider, 'claude');
  assert.equal(out.digest, pending.toDigest);
  assert.equal(out.changeCount, pending.changeCount);
  assert.equal(out.firstDetectedAt, pending.firstDetectedAt);
});

test('team catalog --ack refuses when the notice changed under it and leaves everything in place', async t => {
  const home = await catalogHome(t);
  const stale = await readPendingReevaluation(home, 'claude');
  // A newer change lands between the read and the lock: injected as the digest the command read.
  const lines = [];
  const previous = process.exitCode;
  process.exitCode = 0;
  const result = await runTeamCatalogCli({ ack: true }, { homeDir: home, log: line => lines.push(line),
    readPending: async () => ({ ...stale, toDigest: 'f'.repeat(64) }) });
  assert.equal(result.acknowledged, false);
  assert.equal(result.reason, 'digest_mismatch');
  assert.match(lines.join('\n'), /changed/i);
  assert.equal(process.exitCode, 1);
  process.exitCode = previous;
  assert.ok(await readPendingReevaluation(home, 'claude'));
  assert.equal((await readCatalogAcks(home, 'claude')).length, 0);
});

test('team catalog --ack rejects an unknown provider like the read command', async t => {
  const home = await catalogHome(t);
  const previous = process.exitCode;
  const lines = [];
  const result = await runTeamCatalogCli({ ack: true, provider: 'codex' }, { homeDir: home, log: line => lines.push(line) });
  assert.equal(result, null);
  assert.match(lines.join('\n'), /Unknown catalog provider "codex"/);
  assert.ok(await readPendingReevaluation(home, 'claude'));
  process.exitCode = previous;
});

test('after team catalog --ack, team route --refresh stops printing the notice line until a later change re-raises it', async t => {
  const { h, state, service, strategyPath } = await world(t);
  const run = async () => {
    const lines = [];
    await runTeamRouteCli({ refresh: true, cwd: h.root }, { homeDir: h.home, service, resolveRoot: async () => h.root, log: line => lines.push(line) });
    return lines;
  };
  await service.refreshRoutingInputs({ cwd: h.root });
  withHint(state);
  assert.match((await run())[0], /^Model catalog changed/);
  const strategyBefore = sha(readFileSync(strategyPath));
  await runTeamCatalogCli({ ack: true }, { homeDir: h.home, log: () => {} });
  assert.deepEqual(await run(), ['Routing inputs refreshed.'], 'acknowledged: plain output again');
  assert.deepEqual(await run(), ['Routing inputs refreshed.'], 'and it stays plain on later refreshes with no change');
  assert.equal(sha(readFileSync(strategyPath)), strategyBefore, 'strategy bytes unchanged by the ack');
  state.aa = { fetchedAt: new Date().toISOString(), models: [{ slug: HINT, creator: 'anthropic' }, { slug: 'claude-fable-5-3', creator: 'anthropic' }] };
  const again = await run();
  assert.match(again[0], /^Model catalog changed \(claude\)/, 'a later change creates a new pending notice');
  assert.equal(sha(readFileSync(strategyPath)), strategyBefore);
});

test('the CLI parses team catalog with --json, --provider and --ack', () => {
  const { command, options } = parseArgs(['team', 'catalog', '--json', '--provider', 'claude']);
  assert.equal(command, 'team');
  assert.equal(options.teamAction, 'catalog');
  assert.equal(options.json, true);
  assert.equal(options.provider, 'claude');
  assert.equal(options.ack, undefined);
  const acked = parseArgs(['team', 'catalog', '--ack', '--json']);
  assert.equal(acked.options.teamAction, 'catalog');
  assert.equal(acked.options.ack, true);
  assert.equal(acked.options.json, true);
  assert.throws(() => parseArgs(['team', 'route', '--ack']), /Unknown option "--ack"/);
  assert.throws(() => parseArgs(['team', 'providers', '--ack']), /Unknown option "--ack"/);
});

test('help text and docs describe team catalog and the integration', () => {
  assert.match(readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8'), /team catalog \[--json\] \[--provider claude\]/);
  assert.match(readFileSync(new URL('../docs/cli-reference.md', import.meta.url), 'utf8'), /kairo team catalog/);
  const catalogDoc = readFileSync(new URL('../docs/catalog.md', import.meta.url), 'utf8');
  assert.match(catalogDoc, /## Integration/);
  assert.match(catalogDoc, /kairo team catalog/);
  assert.match(catalogDoc, /newerGenerationKnown/);
});
