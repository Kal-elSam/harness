// An approved team is never changed because a provider catalog read came back
// empty, failed or timed out. The refresh keeps the team, marks the catalog
// unavailable with a reason and a time, and records what would have changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, readFile } from 'node:fs/promises';
import { harness, draftTeam } from './helpers/setup-harness.js';
import { createConversationService } from '../src/global/team/service.js';
import { readProjectStrategy, readTeamReform } from '../src/global/team/project-strategy-store.js';
import { activateCatalogRoles } from '../src/global/intelligence/role-registry.js';
import { routingInputCachePath, runTeamRouteCli } from '../src/global/team/routing-input-cache.js';

async function world(t) {
  const state = { signals: {}, auth: 'authenticated', claudeModels: [{ id: 'claude-opus-3-5' }],
    codexCatalog: { status: 'measured', models: [{ id: 'codex-model' }] } };
  const profile = () => ({ projectName: 'repo', stack: ['Node.js'], architecture: { pattern: 'x' },
    quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: 'fp-1', signals: state.signals,
    roleRequirements: activateCatalogRoles([{ role: 'Explorer', capabilities: ['reasoning'], reason: '' }], { signals: state.signals }) });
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
    readOpenCodeUsage: async () => null, readCodexModels: async () => state.codexCatalog,
    readClaudeModels: () => ({ models: state.claudeModels }), readOpenCodeModels: async () => ({ models: [] }),
    readCursorModels: async () => ({ models: [] }), readCursorAccessCache: async () => null,
    readArtificialAnalysisModels: async () => ({ models: [
      { slug: 'codex-model', name: 'Codex Model', intelligenceIndex: 50, gpqa: 0.9, hle: 0.9, codingIndex: 40, terminalBenchV2: 0.8 },
      { slug: 'claude-opus-3-5', name: 'Claude Model', intelligenceIndex: 40, gpqa: 0.4, hle: 0.4, codingIndex: 90, terminalBenchV2: 0.6 }
    ] }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: 'subscription', subscriptionType: 'pro' }),
    readClaudeEntitlementCache: async () => ({ fetchedAt: timestamp, subscriptionType: 'pro', models: {
      'claude-opus-3-5': { status: 'allowed', probedAt: timestamp } } }),
    readHuggingFaceLeaderboard: async () => ({ entries: [] }), readAgentSessionTelemetry: async () => null,
    providerStatus: async () => ({ providers: ['claude', 'codex'].map(providerId => ({ providerId,
      installation: { state: 'installed' }, authentication: { state: providerId === 'codex' ? state.auth : 'authenticated' } })) })
  });
  return { h, state, service };
}

const unchanged = async (h, before) => {
  assert.deepEqual(await readProjectStrategy(h.home, h.root), before, 'the approved team is byte-for-byte unchanged');
  assert.deepEqual((await readTeamReform(h.home, h.root)).entries, [], 'no re-form was recorded');
};

test('an empty provider catalog never re-forms the approved team and is traced as would-reform', async t => {
  const { h, state, service } = await world(t);
  const before = await readProjectStrategy(h.home, h.root);
  state.claudeModels = [];
  const result = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(result.refreshed, true);
  assert.equal(result.reformError, undefined);
  assert.equal(result.reform ?? null, null);
  await unchanged(h, before);
  assert.equal(result.catalogUnavailable.length, 1);
  assert.equal(result.catalogUnavailable[0].provider, 'claude');
  assert.equal(result.catalogUnavailable[0].reason, 'catalog_empty');
  assert.ok(Number.isFinite(Date.parse(result.catalogUnavailable[0].at)), 'a timestamp is recorded');
  assert.equal(result.reformHeld.wouldReform, true);
  assert.equal(result.reformHeld.reason, 'catalog_unavailable');
  assert.deepEqual(result.reformHeld.reasons.map(({ kind, provider, reason }) => [kind, provider, reason]), [['provider_lost', 'claude', 'catalog_unknown']]);
});

test('a failed or timed-out catalog read never re-forms the approved team', async t => {
  const { h, state, service } = await world(t);
  const before = await readProjectStrategy(h.home, h.root);
  state.codexCatalog = { status: 'unknown', models: [], error: 'codex app-server timeout' };
  const result = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(result.reform ?? null, null);
  assert.equal(result.reformError, undefined);
  await unchanged(h, before);
  assert.equal(result.catalogUnavailable[0].provider, 'codex');
  assert.equal(result.catalogUnavailable[0].reason, 'catalog_read_failed');
  assert.equal(result.reformHeld.wouldReform, true);
  assert.ok(before.projectTeam.some(entry => entry.model?.adapterId === 'codex'), 'codex stays assigned');
});

test('a transient failure followed by a good read leaves the team untouched at every step', async t => {
  const { h, state, service } = await world(t);
  const before = await readProjectStrategy(h.home, h.root);
  state.codexCatalog = { status: 'unknown', models: [], error: 'codex app-server timeout' };
  assert.equal((await service.refreshRoutingInputs({ cwd: h.root })).reformHeld.wouldReform, true);
  state.codexCatalog = { status: 'measured', models: [{ id: 'codex-model' }] };
  const restored = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(restored.reform ?? null, null);
  assert.equal(restored.catalogUnavailable, undefined);
  assert.equal(restored.reformHeld, undefined);
  await unchanged(h, before);
});

test('with an unavailable catalog even an unrelated structural change is held, not applied', async t => {
  const { h, state, service } = await world(t);
  const before = await readProjectStrategy(h.home, h.root);
  state.claudeModels = [];
  state.signals.gitRemote = true;
  const result = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(result.reform ?? null, null);
  await unchanged(h, before);
  assert.equal(result.reformHeld.wouldReform, true);
  const kinds = result.reformHeld.reasons.map(reason => reason.kind).sort();
  assert.deepEqual(kinds, ['provider_lost', 'role_activated']);
});

test('the explicit service entry point holds the same way and writes nothing', async t => {
  const { h, state, service } = await world(t);
  const before = await readProjectStrategy(h.home, h.root);
  state.claudeModels = [];
  const outcome = await service.reformTeamOnStructuralChange({ projectRoot: h.root });
  assert.equal(outcome.outcome, 'kept-previous');
  assert.equal(outcome.reason, 'catalog_unavailable');
  assert.equal(outcome.wouldReform, true);
  await unchanged(h, before);
});

test('the routing-input state marks the unavailable catalog with a reason code and a time', async t => {
  const { h, state, service } = await world(t);
  await service.refreshRoutingInputs({ cwd: h.root });
  const healthy = JSON.parse(await readFile(routingInputCachePath(h.home, h.root), 'utf8'));
  assert.equal(healthy.catalogAvailability, undefined, 'a healthy refresh keeps the previous key set');
  state.claudeModels = [];
  await service.refreshRoutingInputs({ cwd: h.root });
  const marked = JSON.parse(await readFile(routingInputCachePath(h.home, h.root), 'utf8'));
  assert.equal(marked.catalogAvailability.claude.state, 'unavailable');
  assert.equal(marked.catalogAvailability.claude.reason, 'catalog_empty');
  assert.ok(Number.isFinite(Date.parse(marked.catalogAvailability.claude.at)));
  assert.equal(marked.catalogAvailability.codex, undefined);
  state.claudeModels = [{ id: 'claude-opus-3-5' }];
  await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(JSON.parse(await readFile(routingInputCachePath(h.home, h.root), 'utf8')).catalogAvailability, undefined);
});

test('team route --refresh shows the held re-form and keeps the plain refresh line otherwise', async t => {
  const { h, state, service } = await world(t);
  const run = async (options = {}) => {
    const lines = [];
    const result = await runTeamRouteCli({ refresh: true, cwd: h.root, ...options }, { homeDir: h.home, service, resolveRoot: async () => h.root, log: line => lines.push(line) });
    return { lines, result };
  };
  const plain = await run();
  assert.deepEqual(plain.lines, ['Routing inputs refreshed.']);
  state.claudeModels = [];
  const held = await run();
  assert.ok(held.lines.some(line => /claude catalog unavailable \(catalog_empty\)/.test(line) && /approved team unchanged/i.test(line) && /kairo team rebuild/.test(line)), held.lines.join('\n'));
  assert.equal(held.lines.at(-1), 'Routing inputs refreshed.');
  const json = await run({ json: true });
  const parsed = JSON.parse(json.lines.at(-1));
  assert.equal(parsed.reformHeld.wouldReform, true);
  assert.equal(parsed.catalogUnavailable[0].provider, 'claude');
});

// Existing semantics that must not move: only catalog emptiness is held.
test('a logged-out provider still re-forms the team exactly as before', async t => {
  const { h, state, service } = await world(t);
  state.auth = 'unauthenticated';
  const result = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(result.reform?.reasons.find(r => r.provider === 'codex')?.reason, 'not_authenticated');
  assert.equal(result.reformHeld, undefined);
  assert.equal(result.catalogUnavailable, undefined);
  assert.equal((await readTeamReform(h.home, h.root)).entries.length, 1);
});

test('a real loss (codex logged out) together with an unavailable claude catalog is held, never applied', async t => {
  const { h, state, service } = await world(t);
  const before = await readProjectStrategy(h.home, h.root);
  state.auth = 'unauthenticated';
  state.claudeModels = [];
  const result = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(result.reform ?? null, null, 'nothing was re-formed');
  assert.equal(result.reformError, undefined);
  await unchanged(h, before);
  assert.equal(result.reformHeld.wouldReform, true);
  assert.equal(result.reformHeld.reason, 'catalog_unavailable');
  const reasons = result.reformHeld.reasons.map(({ kind, provider, reason }) => [kind, provider, reason]);
  assert.ok(reasons.some(([kind, provider, reason]) => kind === 'provider_lost' && provider === 'codex' && reason === 'not_authenticated'), JSON.stringify(reasons));
  assert.ok(reasons.some(([kind, provider, reason]) => kind === 'provider_lost' && provider === 'claude' && reason === 'catalog_unknown'), JSON.stringify(reasons));
  assert.equal(result.catalogUnavailable.length, 1);
  assert.equal(result.catalogUnavailable[0].provider, 'claude');
  // Once the catalog is readable again the real loss re-forms as before.
  state.claudeModels = [{ id: 'claude-opus-3-5' }];
  const restored = await service.refreshRoutingInputs({ cwd: h.root });
  assert.equal(restored.reform?.reasons.find(r => r.provider === 'codex')?.reason, 'not_authenticated');
  assert.equal(restored.reformHeld, undefined);
});

test('a role activation with healthy catalogs still re-forms the team exactly as before', async t => {
  const { h, state, service } = await world(t);
  state.signals.gitRemote = true;
  const result = await service.refreshRoutingInputs({ cwd: h.root });
  assert.ok(result.reform?.reasons.some(reason => reason.kind === 'role_activated' && reason.role === 'Deliverer'));
  assert.equal(result.reformHeld, undefined);
  const strategy = await readProjectStrategy(h.home, h.root);
  assert.ok(strategy.projectTeam.some(entry => entry.role === 'Deliverer'));
});

test('a healthy refresh with nothing changed keeps its previous result shape', async t => {
  const { h, service } = await world(t);
  const result = await service.refreshRoutingInputs({ cwd: h.root });
  assert.deepEqual(Object.keys(result).sort(), ['approvedAt', 'refreshed']);
});
