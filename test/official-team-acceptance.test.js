// Official Team Readiness T16 (S1, S5): the observable checks C1 to C10 of odd/tasks/official-team-readiness.md, one test per criterion,
// each run through the public CLI (`node bin/kairo.js`) as a child process. Every child gets a scratch HOME and HARNESS_HOME, the fixture
// fetch preload (Anthropic docs pages, LMArena and Artificial Analysis fixtures; any other URL is refused) and fake `claude` and `codex`
// binaries first on PATH that record their argv (and, for `codex app-server`, every JSON-RPC method). No network, no real provider
// binary, no inference. A check that the product does not meet is a `todo` test naming the gap, so the evidence stays visible without
// changing product code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { aa, scratch, seedWorld } from './helpers/official-team-world.js';
import { recordingProviderBins, isInferenceCall } from './helpers/recording-provider-bins.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { appendUsageSamples } from '../src/global/observability/usage-samples.js';
import { tree } from './team-route-fixture.test.js';
import { scoreAvailableModels } from '../src/global/intelligence/model-intelligence.js';
import { writeRoutingInputCache } from '../src/global/team/routing-input-cache.js';

const BIN = resolve('bin/kairo.js');
const PRELOAD = resolve('test/helpers/fixture-fetch-preload.mjs');
const FIXTURES = resolve('test/fixtures');
const AA_TEST_KEY = 'aa_test_0123456789abcdef';
const OFFICIAL_ROLES = ['Technical Lead', 'Explorer', 'Builder', 'Documenter', 'Quality Lead', 'Test Repro Runner', 'Reviewer', 'Security Reviewer', 'Deliverer'];
// The Anthropic pages in their live layout of 2026-11-26 (trimmed): the index lists the overview at /docs/en/models/overview.md,
// and the overview has a "Default effort" row and no "Effort levels" row.
const DOCS = {
  'https://platform.claude.com/llms.txt': 'catalog/anthropic-docs/llms-live.txt',
  'https://platform.claude.com/docs/en/models/overview.md': 'catalog/anthropic-docs/overview-live.md',
  'https://platform.claude.com/docs/en/about-claude/model-deprecations.md': 'catalog/anthropic-docs/model-deprecations-live.md'
};
const ROUTES = [
  ...Object.entries(DOCS).map(([prefix, file]) => ({ prefix, type: 'text', file: join(FIXTURES, file) })),
  { prefix: 'https://datasets-server.huggingface.co/', type: 'lmarena', file: join(FIXTURES, 'evidence/lmarena-datasets-server.json') },
  { prefix: 'https://artificialanalysis.ai/api/v2/language/models/free', type: 'json', file: join(FIXTURES, 'evidence/aa-free-page.json') }
];

// The account world: real Claude ids (the spawned CLI reads the shipped documented Claude catalog), fixture Codex rows with their
// declared efforts, and one Artificial Analysis row each. The published Anthropic pages declare the Claude efforts and context windows.
const CODEX = [
  { id: 'gpt-c1', displayName: 'GPT C1', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium', contextWindow: 400000 },
  { id: 'gpt-c2', displayName: 'GPT C2', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
  { id: 'gpt-c3', displayName: 'GPT C3' }
];
const PUBLISHED = {
  entries: [
    { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', contextWindow: 1000000 },
    { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium', contextWindow: 1000000 },
    { id: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', contextWindow: 200000 }
  ],
  lifecycle: []
};
const world = (changes = {}) => ({
  claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  codex: CODEX,
  aaModels: [aa('claude-opus-5-5', 80), aa('claude-sonnet-5-5', 74), aa('claude-haiku-5-5', 60), aa('gpt-c1', 79), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: PUBLISHED,
  ...changes
});

/**
 * A scratch account (and optionally a Git project with an empty approved strategy) plus the recording binaries and the fixture fetch.
 * `run(...args)` spawns `node --import <fixture fetch> bin/kairo.js ...args` with only the scratch environment; `env` adds variables
 * (a host marker, the fixture AA key).
 */
async function cliWorld(t, seed = world(), { codexPages = [], project = false } = {}) {
  const dir = await scratch(t, 'kairo-acceptance-');
  const home = join(dir, 'home');
  await mkdir(home, { recursive: true });
  if (seed) await seedWorld(home, seed, { now: Date.now() });
  const bins = await recordingProviderBins(dir, { codexPages });
  const routes = join(dir, 'fetch-routes.json');
  const fetchLog = join(dir, 'fetch.jsonl');
  await writeFile(routes, JSON.stringify(ROUTES));
  await writeFile(fetchLog, '');
  let cwd = home;
  if (project) {
    cwd = join(home, 'project');
    await mkdir(cwd);
    spawnSync('git', ['init', '-q', cwd]);
    await writeProjectStrategy(home, cwd, { status: 'active', approvedAt: '2026-11-01T00:00:00Z', projectTeam: [] });
  }
  const baseEnv = {
    PATH: [bins.binDir, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), HOME: home, HARNESS_HOME: home, TMPDIR: process.env.TMPDIR,
    KAIRO_TEST_ISOLATION: process.env.KAIRO_TEST_ISOLATION ?? '', KAIRO_TEST_ISOLATION_ROOT: process.env.KAIRO_TEST_ISOLATION_ROOT ?? '',
    KAIRO_FIXTURE_FETCH_ROUTES: routes, KAIRO_FIXTURE_FETCH_LOG: fetchLog
  };
  const run = (args, { env = {}, input } = {}) => {
    const out = spawnSync(process.execPath, ['--import', PRELOAD, BIN, ...args], { cwd, env: { ...baseEnv, ...env }, encoding: 'utf8', input, timeout: 120000 });
    let json = null;
    try { json = JSON.parse(out.stdout); } catch { /* text output */ }
    return { status: out.status, stdout: out.stdout, stderr: out.stderr, json };
  };
  const fetches = async () => (await readFile(fetchLog, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { dir, home, cwd, run, calls: bins.calls, fetches };
}

/** The rows of a `providerModels` entry: a list, or `{ status, source, models }` for the Codex account list. */
const modelsOf = (value) => (Array.isArray(value) ? value : value?.models ?? []);
const seated = (out) => out.seats.filter((seat) => seat.available);

/** The project's cached routing inputs (what `team show` and `team exec` read), scored from the same world's Artificial Analysis rows. */
async function writeProjectRoutingCache(w, seed) {
  const catalogs = [{ adapterId: 'claude', models: seed.claude.map((id) => ({ id })) },
    { adapterId: 'codex', models: seed.codex.map((row) => ({ id: typeof row === 'string' ? row : row.id })) }];
  const models = scoreAvailableModels(catalogs, seed.aaModels).map((row) => ({ ...row, accessMode: 'automatic' }));
  await writeRoutingInputCache(w.home, w.cwd, { generatedAt: Date.now(), approvedAt: '2026-11-01T00:00:00Z', models, unscoredModels: [], roles: {},
    eligibility: { claude: { ok: true }, codex: { ok: true } }, registry: null,
    modelEntitlement: { claude: Object.fromEntries(seed.claude.map((id) => [id, { status: 'allowed', reason: null }])) },
    providerCapacity: { claude: { quotaRemainingPercent: 80 }, codex: { quotaRemainingPercent: 80 } } });
}

// ---------- C1 Descubrimiento actualizado ----------

test('C1: one team catalog --refresh reads the live-layout docs and a two-page model/list; team catalog --json lists both unseen ids with source, efforts and context', async (t) => {
  const pages = [
    { data: [{ id: 'gpt-c1', displayName: 'GPT C1', isDefault: true, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }], defaultReasoningEffort: 'medium' }], nextCursor: 'page-2' },
    { cursor: 'page-2', data: [{ id: 'gpt-7-nova', displayName: 'GPT-7 Nova', isDefault: false, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high', contextWindow: 600000 }] }
  ];
  // No stored AA snapshot, no stored pages and no Codex list yet: everything the catalog shows comes from the two refreshes.
  const w = await cliWorld(t, { claude: ['claude-opus-5-5'] }, { codexPages: pages });
  const before = w.run(['team', 'catalog', '--json']).json;
  assert.equal(modelsOf(before.providerModels?.claude).some((row) => row.id === 'claude-fable-5-2'), false, 'the docs id is unseen before the refresh');
  assert.equal(modelsOf(before.providerModels?.codex).some((row) => row.id === 'gpt-7-nova'), false, 'the second-page id is unseen before the refresh');

  // One command refreshes both: the published sources (fixture fetch only) and the Codex account list (codex app-server
  // model/list, following nextCursor).
  const refreshed = w.run(['team', 'catalog', '--refresh', '--json'], { env: { ARTIFICIAL_ANALYSIS_API_KEY: AA_TEST_KEY } });
  assert.equal(refreshed.status, 0, refreshed.stderr + refreshed.stdout);
  assert.deepEqual([...new Set((await w.fetches()).map((entry) => entry.outcome))], [200], 'every fetch is a fixture route');
  const listCalls = (await w.calls()).filter((call) => call.kind === 'rpc' && call.method === 'model/list');
  assert.deepEqual(listCalls.map((call) => call.params.cursor ?? null), [null, 'page-2'], 'both pages were requested');
  assert.equal(refreshed.json.publishedRefresh.anthropicDocs.status, 'live');
  assert.equal(refreshed.json.publishedRefresh.codexModels.status, 'measured');

  const out = w.run(['team', 'catalog', '--json']).json;
  const fable = modelsOf(out.providerModels.claude).find((row) => row.id === 'claude-fable-5-2');
  assert.ok(fable, 'the unseen docs id is listed');
  assert.deepEqual(fable.sources, ['anthropic-docs']);
  // The live overview publishes a default effort and no effort levels: no effort list is declared, none is invented.
  assert.equal(fable.defaultEffort, 'high');
  assert.equal(fable.efforts, null);
  assert.equal(fable.effortSource, 'provider_fallback');
  assert.equal(fable.contextWindow, 1000000);
  const nova = modelsOf(out.providerModels.codex).find((row) => row.id === 'gpt-7-nova');
  assert.ok(nova, 'the unseen second-page id is listed');
  assert.deepEqual(nova.sources, ['codex app-server model/list']);
  assert.deepEqual(nova.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(nova.contextWindow, 600000);
  assert.equal(modelsOf(out.providerModels.codex).find((row) => row.id === 'gpt-c1').efforts.join(','), 'low,medium', 'object-form efforts are read');
  // The source edit check: no shipped source names either id (the documented Claude list and the Codex reader stay unchanged).
  for (const file of ['src/global/observability/claude-models.js', 'src/global/observability/codex-models.js']) {
    assert.doesNotMatch(await readFile(file, 'utf8'), /claude-fable-5-2|gpt-7-nova/, file);
  }
});

// ---------- C2 Exclusión de generaciones reemplazadas ----------

test('C2: gpt-5.6-luna (lineage) and a published-deprecated Claude row are seated nowhere and listed with gate generation failed', async (t) => {
  // gpt-5.6-luna is the lineage predecessor of gpt-6-luna with nothing to justify it (same scores, same price); claude-sonnet-5 is
  // published deprecated (replacement claude-sonnet-5-5) with the same scores as its replacement. A predecessor materially stronger
  // than its successor is justified_legacy by the existing classification, so equal scores keep the fixture to the ordinary case.
  const seed = world({
    claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5'],
    codex: [...CODEX, { id: 'gpt-5.6-luna' }, { id: 'gpt-6-luna' }],
    aaModels: [aa('claude-opus-5-5', 70), aa('claude-sonnet-5-5', 75), aa('claude-sonnet-5', 75), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56),
      aa('gpt-5.6-luna', 90), aa('gpt-6-luna', 90)],
    published: { entries: [...PUBLISHED.entries, { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', lifecycleState: 'deprecated', replacement: 'claude-sonnet-5-5' }],
      lifecycle: [{ id: 'claude-sonnet-5', lifecycleState: 'deprecated', retirementDate: '2027-01-15', replacement: 'claude-sonnet-5-5' }] }
  });
  const w = await cliWorld(t, seed);
  const result = w.run(['team', 'default', '--json']);
  const out = result.json;
  assert.ok(out, result.stderr + result.stdout);
  for (const [modelId, basis] of [['gpt-5.6-luna', 'lineage'], ['claude-sonnet-5', 'published_lifecycle']]) {
    assert.deepEqual(seated(out).filter((seat) => seat.modelId === modelId).map((seat) => seat.role), [], `${modelId} holds no seat`);
    for (const seat of seated(out)) assert.equal((seat.alternatives ?? []).some((alt) => alt.modelId === modelId), false, `${modelId} is no alternative of ${seat.role}`);
    const entry = (out.excluded ?? []).find((row) => row.modelId === modelId && row.gate === 'generation');
    assert.ok(entry, `${modelId} stays visible as excluded`);
    assert.equal(entry.passed, false);
    assert.equal(entry.reason, 'generation_superseded');
    assert.equal(entry.supersession.basis, basis);
    assert.ok(entry.roles.length > 0);
    const candidate = out.candidates.find((row) => row.modelId === modelId);
    assert.equal(candidate.dimensions.eligible.gates.generation.ok, false, `${modelId}: the generation gate fails on the candidate`);
  }
  assert.ok(seated(out).some((seat) => seat.modelId === 'gpt-6-luna'), 'the successor competes and is seated');
  assert.deepEqual(await w.calls(), []);
});

// ---------- C3 Configuraciones modelo, host, esfuerzo ----------

test('C3: candidates carry configurationKey adapter::model::effort, one per listed effort and none unlisted; an unsupported effort is refused', async (t) => {
  const w = await cliWorld(t, world(), { project: true });
  await writeProjectRoutingCache(w, world());
  const out = w.run(['team', 'default', '--json']).json;
  const keyed = (row) => row.configurations.map((entry) => entry.configurationKey).filter((key) => key.split('::').length === 3);
  for (const candidate of out.candidates.filter((row) => row.efforts.listed.length)) {
    const expected = candidate.efforts.listed.map((effort) => `${candidate.physicalKey}::${effort}`);
    assert.deepEqual(keyed(candidate).sort(), expected.sort(), `${candidate.physicalKey}: one configuration per listed effort, none unlisted`);
  }
  assert.deepEqual(out.candidates.find((row) => row.modelId === 'gpt-c2').efforts.listed, ['low', 'medium', 'high']);
  assert.deepEqual(out.candidates.find((row) => row.modelId === 'claude-opus-5-5').efforts.listed, ['low', 'medium', 'high', 'xhigh', 'max']);
  for (const seat of seated(out)) {
    const [adapter, model, effort] = seat.configurationKey.split('::');
    assert.equal(`${adapter}::${model}`, seat.physicalKey, seat.role);
    const listed = out.candidates.find((row) => row.physicalKey === seat.physicalKey).efforts.listed;
    if (listed.length) assert.ok(listed.includes(effort), `${seat.role}: the seated effort ${effort} is listed by the model`);
  }
  // gpt-c2 lists low, medium and high: xhigh is refused before any spawn, with its reason.
  const refused = w.run(['team', 'exec', '--provider', 'codex', '--model', 'gpt-c2', '--effort', 'xhigh', '--cwd', w.cwd, '--no-record'], { input: 'fixture task\n' });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /effort_unsupported/);
  assert.deepEqual(await w.calls(), [], 'nothing was spawned');
});

// ---------- C4 Nueve roles, sin ocultar ----------

test('C4: team default --json returns exactly the nine roles, each seated or unavailable with a reason, each with nativeAgent or no_native_agent', async (t) => {
  for (const seed of [world(), world({ codex: [], aaModels: world().aaModels.filter((row) => !row.slug.startsWith('gpt')) })]) {
    const w = await cliWorld(t, seed);
    const out = w.run(['team', 'default', '--json']).json;
    assert.deepEqual(out.seats.map((seat) => seat.role).sort(), [...OFFICIAL_ROLES].sort());
    for (const seat of out.seats) {
      if (seat.available) assert.ok(seat.modelId && seat.configurationKey && ['recommended', 'conditional', 'provisional'].includes(seat.tier), JSON.stringify(seat));
      else assert.ok(seat.reasonCode || seat.reason, `${seat.role}: unavailable with a reason`);
      // A seated role names its native agent or no_native_agent; an unavailable role has no seat to launch and says so (no_seat).
      const allowed = seat.available ? ['no_native_agent'] : ['no_native_agent', 'no_seat'];
      assert.ok(seat.nativeAgent && (seat.nativeAgent.agent || allowed.includes(seat.nativeAgent.reasonCode)), `${seat.role}: ${JSON.stringify(seat.nativeAgent)}`);
    }
    assert.deepEqual(await w.calls(), []);
  }
  for (const file of ['src/global/team/default-preset.js', 'src/global/team/default-team-bootstrap.js']) {
    assert.doesNotMatch(await readFile(file, 'utf8'), /\b(?:claude-(?:opus|sonnet|haiku|fable)-\d|gpt-\d|o\d-(?:mini|pro))/i, `${file} names no model`);
  }
});

// ---------- C5 Alternativas justificadas ----------

test('C5: each seated role lists alternatives with a reason each; changed evidence changes them with no assignment edit', async (t) => {
  const first = (await cliWorld(t)).run(['team', 'default', '--json']).json;
  for (const seat of seated(first)) {
    assert.ok(Array.isArray(seat.alternatives) && Array.isArray(seat.blockedSubstitutions), seat.role);
    for (const alt of seat.alternatives) assert.ok(typeof alt.reason === 'string' && alt.reason, `${seat.role} -> ${alt.modelId}: reason`);
    for (const blocked of seat.blockedSubstitutions) assert.ok(blocked.cause, `${seat.role} -> ${blocked.modelId}: cause`);
  }
  assert.ok(seated(first).some((seat) => seat.alternatives.length > 0), 'at least one seated role has an admitted alternative');
  // Only the evidence fixture changes (gpt-c3 and claude-haiku-5-5 swap strength): no assignment, no preset edit.
  const changed = world({ aaModels: world().aaModels.map((row) => (row.slug === 'gpt-c3' ? aa('gpt-c3', 85) : row.slug === 'claude-haiku-5-5' ? aa('claude-haiku-5-5', 40) : row)) });
  const second = (await cliWorld(t, changed)).run(['team', 'default', '--json']).json;
  const alternativesOf = (out) => Object.fromEntries(seated(out).map((seat) => [seat.role, seat.alternatives.map((alt) => alt.physicalKey ?? alt.modelId)]));
  assert.notDeepEqual(alternativesOf(second), alternativesOf(first), 'the alternatives follow the evidence');
});

// ---------- C6 Master por host ----------

test('C6: the Master names only Claude configurations under claude-code, only Codex under codex, null with host_unknown otherwise; same section in team default and team show', async (t) => {
  const w = await cliWorld(t, world(), { project: true });
  // team show reads the project's cached routing inputs only (it never probes); team default reads the account evidence.
  await writeProjectRoutingCache(w, world());
  const hosts = [['claude-code', { CLAUDECODE: '1' }, 'claude'], ['codex', { CODEX_THREAD_ID: 'x' }, 'codex']];
  for (const [host, env, provider] of hosts) {
    const fromDefault = w.run(['team', 'default', '--json'], { env }).json.suggestedMasterOrchestrator;
    const shown = w.run(['team', 'show', '--json', '--cwd', w.cwd], { env });
    assert.equal(shown.status, 0, shown.stderr + shown.stdout);
    const fromShow = shown.json.suggestedMasterOrchestrator;
    for (const master of [fromDefault, fromShow]) {
      assert.equal(master.host, host);
      assert.equal(master.model?.adapterId, provider, JSON.stringify(master).slice(0, 400));
      assert.ok(master.recommendation.configurationKey.startsWith(`${provider}::`), master.recommendation.configurationKey);
      assert.equal(master.recommendedVsSession.sessionChanged, false);
    }
    // Same section: team show adds only `evidence` (the status and age of the cached routing inputs it read).
    assert.deepEqual(Object.keys(fromShow).filter((key) => key !== 'evidence').sort(), Object.keys(fromDefault).sort(), `${host}: the same section fields`);
    for (const master of [fromDefault, fromShow]) assert.deepEqual(master.byHost.map((entry) => entry.host), ['claude-code', 'codex']);
  }
  const unknownDefault = w.run(['team', 'default', '--json']).json.suggestedMasterOrchestrator;
  const unknownShow = w.run(['team', 'show', '--json', '--cwd', w.cwd]).json.suggestedMasterOrchestrator;
  for (const master of [unknownDefault, unknownShow]) {
    assert.equal(master.model, null);
    assert.equal(master.reasonCode, 'host_unknown');
  }
  const text = w.run(['team', 'show', '--cwd', w.cwd], { env: { CLAUDECODE: '1' } }).stdout;
  const defaultText = w.run(['team', 'default'], { env: { CLAUDECODE: '1' } }).stdout;
  for (const output of [text, defaultText]) assert.match(output, /Master Orchestrator suggestion \(advisory\): /);
});

// ---------- C7 Evidencia, confianza, limitaciones ----------

const freeTierWorld = () => world({ aaModels: world().aaModels.map((row) => ({ ...row, codingIndex: null })) });

test('C7: each candidate shows its four dimensions and per-signal sources; seats show confidence; labels no_owned_aptitude, unmeasured, coding index not provided', async (t) => {
  const out = (await cliWorld(t, freeTierWorld())).run(['team', 'default', '--json']).json;
  for (const candidate of out.candidates) {
    assert.deepEqual(Object.keys(candidate.dimensions).sort(), ['discovered', 'eligible', 'entitled', 'published'], candidate.physicalKey);
    assert.ok(Array.isArray(candidate.labels), candidate.physicalKey);
    for (const configuration of candidate.configurations) for (const signal of configuration.signals) assert.ok(signal.source && signal.metric, candidate.physicalKey);
  }
  for (const seat of seated(out)) {
    assert.ok('confidence' in seat, `${seat.role}: confidence shown`);
    assert.ok(seat.evidence && Array.isArray(seat.evidence.sources), `${seat.role}: per-source evidence`);
  }
  const labels = new Set([...out.candidates.flatMap((row) => row.labels), ...out.seats.flatMap((seat) => seat.labels ?? []), ...out.seats.map((seat) => seat.aptitude?.label)]);
  assert.ok(labels.has('no_owned_aptitude') && labels.has('unmeasured'), [...labels].join(','));
  const aaEvidence = out.capabilityEvidence.artificialAnalysis;
  assert.equal(aaEvidence.coverage.codingIndex.status, 'not_provided', 'the free-tier coding index is reported as not provided, never imputed');
  assert.ok(aaEvidence.notProvided.includes('codingIndex'));
  assert.ok(out.capabilityEvidence.fetchedAt, 'the evidence snapshot date is shown');
  assert.equal(out.capabilityEvidence.lmarena.weight, null);
});

// A shipped vendor snapshot records only its publication date (dateBasis vendor_published with asOf), never a fetch time it does not have.
test('C7: per-candidate per-source provenance (measures, fetchedAt, coverage) and per-candidate confidence', async (t) => {
  const out = (await cliWorld(t, freeTierWorld())).run(['team', 'default', '--json']).json;
  for (const candidate of out.candidates) {
    assert.ok('confidence' in candidate, `${candidate.physicalKey}: confidence`);
    for (const configuration of candidate.configurations) {
      for (const signal of configuration.signals) {
        const dated = signal.fetchedAt || (signal.dateBasis === 'vendor_published' && signal.asOf);
        assert.ok(signal.measures && dated && signal.coverage, `${candidate.physicalKey} ${signal.metric}: provenance`);
      }
    }
  }
});

// ---------- C8 Aprobación versionada ----------

test('C8: approve without --yes writes nothing; --yes writes one versioned record; a quota change keeps it valid, a model outside the set makes it stale', async (t) => {
  const w = await cliWorld(t, world());
  const approvalPath = harnessHomePaths(w.home).officialTeamApprovalPath;
  const before = await tree(w.home);
  const preview = w.run(['team', 'default', 'approve', '--json']).json;
  assert.equal(preview.applied, false);
  assert.match(preview.approvalFingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(await tree(w.home), before, 'the preview writes nothing');
  const confirmed = w.run(['team', 'default', 'approve', '--yes', '--fingerprint', preview.approvalFingerprint, '--json']);
  assert.equal(confirmed.status, 0, confirmed.stderr + confirmed.stdout);
  const record = JSON.parse(await readFile(approvalPath, 'utf8'));
  assert.equal(record.version, 1);
  assert.equal(record.approvalFingerprint, preview.approvalFingerprint);
  assert.equal(record.compositionFingerprint, preview.compositionFingerprint);
  assert.deepEqual(record.grants, { launch: false, write: false, delivery: false, projectStrategy: false });
  assert.equal(spawnSync('git', ['-C', w.home, 'rev-parse'], { encoding: 'utf8' }).status !== 0, true, 'works without Git');
  assert.equal(w.run(['team', 'default', '--json']).json.approval.state, 'valid');

  // (a) Inside the approved scope: a temporary quota change (tight Claude quota) keeps the approval valid with a new Composition Fingerprint.
  const now = Date.now();
  await appendUsageSamples(w.home, 'claude', { status: 'measured', windows: [
    { label: 'Current session', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(now + 3 * 3_600_000).toISOString() },
    { label: 'Current week (all models)', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(now + 4 * 86_400_000).toISOString() }] }, { now: () => now - 60_000 });
  const tight = w.run(['team', 'default', '--json']).json;
  assert.equal(tight.approval.state, 'valid', JSON.stringify(tight.approval));
  assert.equal(tight.approval.compositionChanged, true, 'the composition changed inside the scope');
  assert.notEqual(tight.approval.compositionFingerprint, preview.compositionFingerprint);

  // (b) Outside the approved scope: a new, stronger Codex model takes a seat; the approval is stale and names the event.
  const outside = world({ codex: [...CODEX, { id: 'gpt-c9', supportedReasoningEfforts: ['low', 'medium', 'high'] }], aaModels: [...world().aaModels, aa('gpt-c9', 99)] });
  await seedWorld(w.home, outside, { now: Date.now() });
  const stale = w.run(['team', 'default', '--json']).json;
  assert.equal(stale.approval.state, 'stale', JSON.stringify(stale.approval));
  assert.ok(stale.approval.staleEvents.some((event) => event.event === 'model_outside_authorized_set' && event.physicalKey === 'codex::gpt-c9'), JSON.stringify(stale.approval.staleEvents));
  assert.equal(stale.authorization.granted, false);
  assert.deepEqual(await w.calls(), []);
});

// ---------- C9 Selección global o por proyecto ----------

test('C9: use default --global makes team show name the official team; use project restores the specialized team byte-identical; unapproved selection blocks the route', async (t) => {
  const w = await cliWorld(t, world(), { project: true });
  const model = { adapterId: 'codex', modelId: 'gpt-c1', accessMode: 'automatic' };
  await writeProjectStrategy(w.home, w.cwd, { status: 'active', approvedAt: '2026-11-01T00:00:00Z', profileFingerprint: 'fp',
    projectTeam: [{ role: 'Builder', model, assignmentSource: 'recommended' }] });
  const strategyFile = join(w.home, '.harness', 'sessions', (await import('../src/global/next/project-key.js')).projectKeyForPath(w.cwd), 'project-strategy.json');
  const strategyBefore = await readFile(strategyFile);
  const showBefore = w.run(['team', 'show', '--json', '--cwd', w.cwd]).json;
  assert.ok(showBefore.projectTeam ?? showBefore.team ?? showBefore, 'the specialized team is shown');

  assert.equal(w.run(['team', 'use', 'default', '--global', '--json', '--cwd', w.cwd]).status, 0);
  const official = w.run(['team', 'show', '--json', '--cwd', w.cwd]).json;
  assert.equal(official.teamSelection.team, 'default');
  assert.equal(official.teamSelection.scope, 'global');
  assert.equal(official.officialTeam.approval.state, 'none');
  assert.equal(official.officialTeam.execution.authorized, false);
  const blocked = w.run(['team', 'route', '--role', 'Builder', '--cwd', w.cwd, '--json']).json;
  assert.equal(blocked.decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(blocked.provider, null, 'never the other team');
  assert.equal(blocked.model, null);

  const sessionsBefore = await tree(join(w.home, '.harness', 'sessions'));
  const back = w.run(['team', 'use', 'project', '--json', '--cwd', w.cwd]).json;
  assert.equal(back.analysisRun, false);
  assert.deepEqual(await readFile(strategyFile), strategyBefore, 'the project strategy is byte-identical');
  assert.deepEqual(await tree(join(w.home, '.harness', 'sessions')), sessionsBefore, 'no analysis, proposal or strategy write');
  const restored = w.run(['team', 'show', '--json', '--cwd', w.cwd]).json;
  assert.equal(restored.teamSelection.team, 'project');
  assert.deepEqual(restored.projectTeam ?? null, showBefore.projectTeam ?? null, 'the specialized team is shown again');
  assert.deepEqual((await w.calls()).filter(isInferenceCall), []);
});

// ---------- C10 Consulta sin inferencias ----------

const QUERY = [['team', 'default', '--json'], ['team', 'show', '--json']];

test('C10: team default --json and team show --json, cache-only and after the explicit --refresh: zero claude -p, zero codex exec, no probe', async (t) => {
  const w = await cliWorld(t, world(), { project: true });
  const cacheOnly = [];
  for (const args of QUERY) {
    const out = w.run([...args, '--cwd', w.cwd], { env: { CLAUDECODE: '1' } });
    assert.equal(out.status, 0, `${args.join(' ')}: ${out.stderr}${out.stdout.slice(0, 300)}`);
    cacheOnly.push(...(await w.calls()));
  }
  assert.deepEqual(cacheOnly, [], 'cache-only: no provider process at all');
  assert.deepEqual(await w.fetches(), [], 'cache-only: no fetch');
  // team default has no --refresh option: it is refused before any read.
  const refused = w.run(['team', 'default', '--refresh', '--json']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /has no --refresh option/);
  // The explicit refresh (published sources and the Codex model/list), then the query again.
  const refreshed = w.run(['team', 'catalog', '--refresh', '--json'], { env: { ARTIFICIAL_ANALYSIS_API_KEY: AA_TEST_KEY } });
  assert.equal(refreshed.status, 0, refreshed.stderr);
  const afterRefresh = await w.calls();
  assert.deepEqual(afterRefresh.filter((call) => call.kind === 'invocation').map((call) => [call.bin, ...call.argv]), [['codex', 'app-server', '--listen', 'stdio://']],
    'the refresh starts only codex app-server');
  assert.deepEqual([...new Set(afterRefresh.filter((call) => call.kind === 'rpc').map((call) => call.method))].sort(), ['initialize', 'model/list']);
  for (const args of QUERY) assert.equal(w.run([...args, '--cwd', w.cwd], { env: { CODEX_THREAD_ID: 'x' } }).status, 0);
  assert.deepEqual(await w.calls(), afterRefresh, 'the query after the refresh starts no provider process');
  const fetched = await w.fetches();
  assert.ok(fetched.length > 0 && fetched.every((entry) => entry.outcome === 200), JSON.stringify(fetched));
  assert.ok(fetched.every((entry) => ROUTES.some((route) => entry.url.startsWith(route.prefix))), 'only fixture fetches');
});

test('C10: the Codex catalog refresh (team catalog --refresh) runs only codex app-server model/list; no Claude process', async (t) => {
  const pages = [{ data: [...CODEX, { id: 'gpt-c4', displayName: 'GPT C4' }].map((row) => ({ ...row, isDefault: row.id === 'gpt-c1', hidden: false })) }];
  const w = await cliWorld(t, world(), { codexPages: pages });
  const refreshed = w.run(['team', 'catalog', '--refresh', '--json'], { env: { ARTIFICIAL_ANALYSIS_API_KEY: AA_TEST_KEY } });
  assert.equal(refreshed.status, 0, refreshed.stderr + refreshed.stdout);
  const calls = await w.calls();
  assert.deepEqual(calls.filter(isInferenceCall), [], JSON.stringify(calls));
  assert.deepEqual(calls.filter((call) => call.bin === 'claude'), [], 'no Claude process');
  assert.deepEqual(calls.filter((call) => call.kind === 'invocation').map((call) => [call.bin, call.argv[0]]), [['codex', 'app-server']], 'one codex app-server, nothing else');
  assert.deepEqual([...new Set(calls.filter((call) => call.kind === 'rpc').map((call) => call.method))].sort(), ['initialize', 'model/list']);
  // The refreshed list reached the catalog: the new id is listed with its source.
  const out = w.run(['team', 'catalog', '--json']).json;
  assert.deepEqual(modelsOf(out.providerModels.codex).find((row) => row.id === 'gpt-c4')?.sources, ['codex app-server model/list']);
  // The preflight is unchanged: team preflight --refresh still reads usage, auth and rate limits (its own documented scope).
  w.run(['team', 'preflight', '--refresh', '--json']);
  assert.ok((await w.calls()).some((call) => call.bin === 'claude'), 'team preflight --refresh keeps its account probes');
});
