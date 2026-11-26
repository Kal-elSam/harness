// Official Team Readiness T1, T2, T7 (C1, C3, C7 through the CLI): `kairo team catalog --refresh` is the explicit refresh of
// the published sources (Anthropic docs, Artificial Analysis free, LMArena) and records the catalog snapshot through the
// existing catalog refresh; `kairo team catalog --json` shows, per Claude and Codex model, its sources, efforts, default
// effort, context window and lifecycle, and the external evidence names with their association (unmatched ones kept).
// Offline: scratch home, fixture fetch, injected readers (the Codex model/list reader included); no claude or codex process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harnessHomePaths } from '../src/global/paths.js';
import { runTeamCatalogCli } from '../src/global/catalog/catalog-cli.js';
import { publishedDocsPath } from '../src/global/catalog/adapters/anthropic-docs.js';
import { listSnapshotHistory } from '../src/global/catalog/store.js';
import { lmarenaCachePath } from '../src/global/intelligence/lmarena-models.js';
import { createConversationService } from '../src/global/team/service.js';
import { parseArgs } from '../src/cli.js';
import { docsFetch } from './helpers/anthropic-docs-fetch.js';

const STATIC = { status: 'documented', models: [{ id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' }, { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5' }] };
const CODEX_ROWS = [
  { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', isDefault: true, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium', contextWindow: 400000 },
  { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', isDefault: false, hidden: false, upgrade: 'gpt-6.2-sol', supportedReasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'gpt-plain', displayName: 'Plain', isDefault: false, hidden: false }
];
const AA_ROWS = [
  { slug: 'claude-sonnet-5-5', rawSlug: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5', intelligenceIndex: 61.2, codingIndex: null },
  { slug: 'gpt-6-1-sol', rawSlug: 'gpt-6-1-sol-xhigh', name: 'GPT-6.1 Sol', intelligenceIndex: 63, codingIndex: null },
  { slug: 'llama-9-405b', rawSlug: 'llama-9-405b', name: 'Llama 9', intelligenceIndex: 40, codingIndex: null }
];

async function lmarenaFetch() {
  const data = JSON.parse(await readFile(new URL('./fixtures/evidence/lmarena-datasets-server.json', import.meta.url), 'utf8'));
  return async (url) => {
    const parsed = new URL(url);
    const doc = data[parsed.searchParams.get('config')];
    const offset = Number(parsed.searchParams.get('offset')), length = Number(parsed.searchParams.get('length'));
    return { ok: true, status: 200, json: async () => ({ rows: doc.rows.slice(offset, offset + length), num_rows_total: doc.num_rows_total }) };
  };
}

async function scratch(t) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-catalog-published-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = harnessHomePaths(home).codexModelsLastGoodPath;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ savedAt: Date.now(), models: CODEX_ROWS }));
  return home;
}

/**
 * A real account-scope service whose only network is the recorded fixture fetch; AA is an injected reader that stores its rows.
 * The Codex model/list reader is injected (`codexList`: its answer; default: the account rows of a model/list read) and every
 * account probe the preflight uses (Codex and Claude usage, Claude auth) is a recording stub that must stay unused.
 */
async function refreshWorld(t, { codexList = { status: 'measured', source: 'codex app-server model/list', models: CODEX_ROWS, error: null } } = {}) {
  const home = await scratch(t);
  const codexCalls = [];
  const probes = [];
  const probe = name => async () => { probes.push(name); throw new Error(`${name} must not run on a catalog refresh`); };
  const docs = docsFetch();
  const arena = await lmarenaFetch();
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(String(url));
    return String(url).startsWith('https://datasets-server.huggingface.co/') ? arena(url, init) : docs.fetchImpl(url, init);
  };
  const aaCalls = [];
  const service = createConversationService({ homeDir: home, env: {}, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {},
    fetchImpl, readClaudeModels: () => STATIC, readClaudeEntitlementCache: async () => null,
    readArtificialAnalysisModels: async (args) => {
      aaCalls.push(args);
      const doc = { fetchedAt: new Date().toISOString(), models: AA_ROWS };
      await writeFile(harnessHomePaths(home).modelIntelligencePath, JSON.stringify(doc));
      return { status: 'live', fetchedAt: doc.fetchedAt, models: AA_ROWS, error: null };
    },
    readCodexModels: async (args) => { codexCalls.push(args); return codexList; },
    readCodexUsage: probe('readCodexUsage'), readClaudeUsage: probe('readClaudeUsage'), verifyClaudeSubscriptionAuth: probe('verifyClaudeSubscriptionAuth') });
  return { home, urls, aaCalls, codexCalls, probes, deps: { homeDir: home, getService: async () => service } };
}

const catalogJson = async (options, deps) => {
  const lines = [];
  const result = await runTeamCatalogCli({ json: true, ...options }, { ...deps, log: line => lines.push(line) });
  return { result, out: JSON.parse(lines.join('\n')) };
};

test('team catalog --refresh parses on the catalog action and cannot be combined with --ack', async t => {
  assert.equal(parseArgs(['team', 'catalog', '--refresh', '--json']).options.refresh, true);
  const home = await scratch(t);
  const lines = [];
  const previous = process.exitCode;
  const result = await runTeamCatalogCli({ refresh: true, ack: true }, { homeDir: home, log: line => lines.push(line) });
  assert.equal(result, null);
  assert.match(lines.join('\n'), /Use --refresh or --ack, not both/);
  assert.equal(process.exitCode, 1);
  process.exitCode = previous;
});

test('C1: team catalog --refresh fetches the published sources once and records the catalog snapshot with them', async t => {
  const w = await refreshWorld(t);
  const { out } = await catalogJson({ refresh: true }, w.deps);
  assert.ok(w.urls.includes('https://platform.claude.com/llms.txt'), 'the docs page index was read');
  assert.ok(w.urls.some(url => url.includes('config=agent_capability')), 'LMArena was read');
  assert.equal(w.aaCalls.length, 1, 'the Artificial Analysis reader ran once');
  assert.notEqual(w.aaCalls[0].cacheOnly, true, 'the Artificial Analysis read is a refresh, not cache-only');
  assert.deepEqual(out.publishedRefresh.anthropicDocs, { status: 'live', fetchedAt: out.publishedRefresh.anthropicDocs.fetchedAt, entries: 6, reason: null });
  assert.equal(out.publishedRefresh.artificialAnalysis.status, 'live');
  assert.equal(out.publishedRefresh.lmarena.status, 'live');
  assert.equal(out.publishedRefresh.lmarena.rows, 7);
  // The first snapshot of a home records no change notice: the shared catalog step reports a clean refresh.
  assert.deepEqual(out.publishedRefresh.catalog, { state: 'complete', changed: false });
  await stat(publishedDocsPath(w.home));
  await stat(lmarenaCachePath(w.home));
  assert.equal((await listSnapshotHistory(w.home, 'claude')).length, 1);
  // The new current id of the docs (not in the static list) is now in the catalog, with its source.
  const haiku = out.providerModels.claude.find(m => m.id === 'claude-haiku-5-5');
  assert.deepEqual(haiku.sources, ['anthropic-docs']);
  assert.ok(out.models.some(m => m.id === 'claude-haiku-5-5'));
});

test('C10: team catalog --refresh refreshes the Codex model/list (reader only) into the last-good store; no usage, auth or Claude probe', async t => {
  const fresh = [{ id: 'gpt-7-nova', displayName: 'GPT-7 Nova', isDefault: true, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high'], contextWindow: 600000 }];
  const w = await refreshWorld(t, { codexList: { status: 'measured', source: 'codex app-server model/list', models: fresh, error: null } });
  const { out } = await catalogJson({ refresh: true }, w.deps);
  assert.equal(w.codexCalls.length, 1, 'model/list was read once');
  assert.deepEqual(w.probes, [], 'no usage, auth or entitlement probe ran');
  assert.deepEqual(out.publishedRefresh.codexModels, { status: 'measured', source: 'codex app-server model/list', models: 1, cachedAt: null, error: null });
  const saved = JSON.parse(await readFile(harnessHomePaths(w.home).codexModelsLastGoodPath, 'utf8'));
  assert.deepEqual(saved.models, fresh, 'the last-good store holds the fresh list');
  const nova = out.providerModels.codex.models.find(m => m.id === 'gpt-7-nova');
  assert.deepEqual([nova.sources, nova.efforts, nova.contextWindow], [['codex app-server model/list'], ['low', 'medium', 'high'], 600000]);
});

test('C10: a failed Codex model/list read on team catalog --refresh keeps the last good list and reports it as cached', async t => {
  const w = await refreshWorld(t, { codexList: { status: 'unknown', source: 'codex app-server model/list', models: [], error: 'codex app-server timeout' } });
  const { out } = await catalogJson({ refresh: true }, w.deps);
  assert.equal(out.publishedRefresh.codexModels.status, 'cached');
  assert.equal(out.publishedRefresh.codexModels.error, 'codex app-server timeout');
  assert.equal(out.publishedRefresh.codexModels.models, CODEX_ROWS.length);
  assert.deepEqual(JSON.parse(await readFile(harnessHomePaths(w.home).codexModelsLastGoodPath, 'utf8')).models, CODEX_ROWS, 'the last good list is untouched');
  assert.deepEqual(out.providerModels.codex.models.map(m => m.id), CODEX_ROWS.map(row => row.id));
  assert.deepEqual(w.probes, []);
  // The text report names the Codex step.
  const lines = [];
  await runTeamCatalogCli({ refresh: true }, { ...w.deps, log: line => lines.push(line) });
  assert.match(lines.join('\n'), /Codex model\/list: cached, 3 models \(codex app-server timeout\)/);
});

test('C1, C3: team catalog --json shows sources, efforts, default effort, context window and lifecycle per Claude model', async t => {
  const w = await refreshWorld(t);
  await catalogJson({ refresh: true }, w.deps);
  const { out } = await catalogJson({}, { homeDir: w.home });
  const opus = out.providerModels.claude.find(m => m.id === 'claude-opus-5-5');
  assert.deepEqual(opus, {
    provider: 'claude', id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', sources: ['anthropic-docs', 'documented'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], effortSource: 'model', defaultEffort: 'medium', contextWindow: 1000000,
    lifecycle: { state: 'active', retirementDate: null, replacement: null },
    configurations: ['claude::claude-opus-5-5::low', 'claude::claude-opus-5-5::medium', 'claude::claude-opus-5-5::high', 'claude::claude-opus-5-5::xhigh', 'claude::claude-opus-5-5::max']
  });
  const sonnet5 = out.providerModels.claude.find(m => m.id === 'claude-sonnet-5');
  assert.deepEqual(sonnet5.lifecycle, { state: 'deprecated', retirementDate: '2027-01-15', replacement: 'claude-sonnet-5-5' });
  // Fable is listed (discovered, visible) with its published efforts; listing grants nothing.
  assert.ok(out.providerModels.claude.some(m => m.id === 'claude-fable-5-2'));
});

test('C1, C3: team catalog --json shows the Codex models of the stored account catalog with their efforts, context and upgrade', async t => {
  const home = await scratch(t);
  const { out } = await catalogJson({}, { homeDir: home });
  assert.equal(out.providerModels.codex.status, 'cached');
  assert.equal(out.providerModels.codex.source, 'codex app-server model/list (last good)');
  assert.deepEqual(out.providerModels.codex.models.map(m => [m.id, m.efforts, m.effortSource, m.defaultEffort, m.contextWindow, m.lifecycle.replacement, m.configurations.length]), [
    ['gpt-6.2-sol', ['low', 'medium', 'high', 'xhigh'], 'model', 'medium', 400000, null, 4],
    ['gpt-6.1-sol', ['low', 'medium', 'high'], 'model', null, null, 'gpt-6.2-sol', 3],
    ['gpt-plain', null, 'provider_fallback', null, null, null, 1]
  ]);
  assert.deepEqual(out.providerModels.codex.models[2].configurations, ['codex::gpt-plain']);
  assert.deepEqual(out.providerModels.codex.models[0].sources, ['codex app-server model/list']);
});

test('C3: without a stored Codex catalog the Codex section says so instead of inventing models', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kairo-catalog-nocodex-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { out } = await catalogJson({}, { homeDir: home });
  assert.deepEqual(out.providerModels.codex, { status: 'unavailable', source: 'codex app-server model/list (last good)', savedAt: null, models: [],
    reason: 'no stored Codex model list; run kairo team catalog --refresh' });
  assert.ok(out.providerModels.claude.length > 0, 'the documented Claude list is still shown');
  assert.ok(out.providerModels.claude.every(m => m.effortSource === 'provider_fallback' && m.efforts === null), 'no published efforts were stored');
});

test('C7: team catalog --json shows the external evidence association, unmatched names kept with their reason, LMArena unweighted', async t => {
  const w = await refreshWorld(t);
  await catalogJson({ refresh: true }, w.deps);
  const { out } = await catalogJson({}, { homeDir: w.home });
  const aa = out.externalEvidence.artificialAnalysis;
  assert.equal(aa.status, 'cached');
  assert.deepEqual(aa.matched.map(row => [row.name, row.configurationKey]), [
    ['claude-sonnet-5-5-medium', 'claude::claude-sonnet-5-5::medium'], ['gpt-6-1-sol-xhigh', 'codex::gpt-6.1-sol::xhigh']]);
  assert.deepEqual(aa.unmatched, [{ name: 'llama-9-405b', reason: 'unmatched_name' }]);
  assert.ok(aa.provenance.notProvided.includes('codingIndex'), 'the coding index is reported as not provided');
  const arena = out.externalEvidence.lmarena;
  assert.equal(arena.weight, null);
  assert.equal(arena.attribution.license, 'CC-BY-4.0');
  assert.deepEqual(arena.matched.map(row => [row.name, row.signal, row.configurationKey]), [
    ['Claude Opus 5.5 (Max)', 'agent_capability', 'claude::claude-opus-5-5::max'],
    ['GPT-6.1 Sol (Medium)', 'agent_capability', 'codex::gpt-6.1-sol::medium'],
    ['gpt-6.1-sol', 'webdev', 'codex::gpt-6.1-sol'],
    ['claude-opus-5-5', 'text:coding', 'claude::claude-opus-5-5'],
    ['gpt-6.1-sol', 'text:coding', 'codex::gpt-6.1-sol']
  ]);
  assert.deepEqual(arena.unmatched, [
    { name: 'open-model-x', signal: 'agent_capability', reason: 'unmatched_name' },
    { name: 'claude-opus-5-5-thinking', signal: 'webdev', reason: 'unmatched_name' }
  ]);
});

test('team catalog text shows the model details and the external association counts', async t => {
  const w = await refreshWorld(t);
  await catalogJson({ refresh: true }, w.deps);
  const lines = [];
  await runTeamCatalogCli({}, { homeDir: w.home, log: line => lines.push(line) });
  const text = lines.join('\n');
  assert.match(text, /Model details \(sources, efforts, default effort, context window, lifecycle\):/);
  assert.match(text, /claude claude-opus-5-5 sources=anthropic-docs,documented efforts=low,medium,high,xhigh,max \(model\) default=medium context=1000000 lifecycle=active/);
  assert.match(text, /codex gpt-6\.1-sol sources=codex app-server model\/list efforts=low,medium,high \(model\) default=none context=unknown lifecycle=unknown replacement=gpt-6\.2-sol/);
  assert.match(text, /External evidence: Artificial Analysis 2 matched, 1 unmatched; LMArena 5 matched, 2 unmatched \(no numeric weight\)/);
  assert.match(text, /Unmatched Artificial Analysis names: llama-9-405b \(unmatched_name\)/);
  assert.match(text, /Unmatched LMArena names: open-model-x \(unmatched_name\), claude-opus-5-5-thinking \(unmatched_name\)/);
});

test('team catalog without --refresh still reaches no network and writes nothing with the new sections', async t => {
  const home = await scratch(t);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network is forbidden'); };
  t.after(() => { globalThis.fetch = realFetch; });
  const { out } = await catalogJson({}, { homeDir: home });
  assert.equal(out.publishedRefresh, undefined);
  await assert.rejects(stat(publishedDocsPath(home)));
  await assert.rejects(stat(lmarenaCachePath(home)));
  assert.deepEqual(await listSnapshotHistory(home, 'claude'), []);
});
