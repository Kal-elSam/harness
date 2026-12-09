// Official Team Readiness, deliverable 2 closure (T11 rules and owner decisions, L8).
//
// 1. Two-level evaluation: the physical model keeps the orientative ranking with every signal; each seat also names its seated
//    configuration (adapter::model::effort, the effort the route would use) and its qualification tier comes from that
//    configuration's own evidence. A signal measured at one effort never qualifies another effort.
// 2. Reviewer tie-break: among roles of equal criticality, the Reviewer is seated before Security Reviewer and Quality Lead (an
//    ordering rule, not a weight); the model cap, provider independence and the F6 constraints stay in force.
// 3. Alias equivalence: the undated Claude alias and its published dated snapshot are the same physical model (Anthropic published
//    identities; with no published data, the documented list relation, marked fallback). aa-identity.js imports nothing.
// Offline: scratch HOME fixtures only (test/helpers/official-team-world.js); no process, no network, no inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { aa, runDefault, scratch, seedWorld, serviceFor, terminalBenchFor, NOW } from './helpers/official-team-world.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { buildAiTeam, matchArtificialAnalysisScore, scoreAvailableModels } from '../src/global/intelligence/model-intelligence.js';
import * as aaIdentity from '../src/global/intelligence/aa-identity.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { ingestArtificialAnalysisEvidence } from '../src/global/intelligence/model-capability-registry-sources.js';
import * as preset from '../src/global/team/default-preset.js';
import { chooseEffort } from '../src/global/team/effort-policy.js';
import { currentRegistry } from '../src/global/intelligence/role-registry.js';

const { EXTERNAL_NAME_SOURCES, resolveExternalModelName } = aaIdentity;
const AA = EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS;
const HAIKU_ROW = { slug: 'claude-4-5-haiku', name: 'Claude 4.5 Haiku', intelligenceIndex: 40, codingIndex: null, priceInputPerMTok: 1, priceOutputPerMTok: 5 };
const UNDATED = 'claude-haiku-4-5';
const DATED = 'claude-haiku-4-5-20251001';

// ---------- 3. alias equivalence ----------

test('L8 item 3: aa-identity.js imports nothing and no longer carries the aliasDivertedName exception', async () => {
  const source = await readFile(new URL('../src/global/intelligence/aa-identity.js', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s/m.test(source), false, 'aa-identity.js stays dependency-free (model-intelligence.js imports it)');
  assert.equal('aliasDivertedName' in aaIdentity, false);
  assert.equal(source.includes('aliasDivertedName'), false);
});

test('L8 item 3: the published alias map comes from the Anthropic overview entries (alias to dated snapshot)', () => {
  const published = { status: 'cached', fetchedAt: '2026-11-20T00:00:00.000Z', entries: [
    { id: DATED, alias: UNDATED }, { id: 'claude-opus-8-2', alias: null }, { id: 'claude-sonnet-8-3-20261001', alias: 'claude-sonnet-8-3' }] };
  const equivalence = aaIdentity.aliasEquivalenceFromPublished(published);
  assert.deepEqual(equivalence, { source: 'anthropic-docs', fallback: false, fetchedAt: '2026-11-20T00:00:00.000Z',
    pairs: [{ alias: UNDATED, snapshot: DATED }, { alias: 'claude-sonnet-8-3', snapshot: 'claude-sonnet-8-3-20261001' }] });
  assert.equal(aaIdentity.aliasEquivalenceFromPublished({ entries: [] }), null, 'no published entries: no published map');
  assert.equal(aaIdentity.aliasEquivalenceFromPublished(null), null);
});

test('L8 item 3: without published data the documented list relation is the fallback, marked fallback', () => {
  const equivalence = aaIdentity.aliasEquivalenceFromDocumented([
    { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' }, { id: UNDATED, displayName: 'Claude Haiku 4.5' }, { id: DATED, displayName: 'Claude Haiku 4.5' },
    { id: 'claude-sonnet-9-20270101', displayName: 'Claude Sonnet 9' }, { id: 'claude-opus-4-8', displayName: 'Claude Opus 4.8' }]);
  assert.deepEqual(equivalence, { source: 'documented-claude-models', fallback: true, fetchedAt: null, pairs: [{ alias: UNDATED, snapshot: DATED }] },
    'only a dated id whose undated base is listed with the same display name is related');
  assert.equal(aaIdentity.aliasEquivalenceFromDocumented([{ id: 'claude-opus-5-5', displayName: 'x' }]), null);
});

test('L8 item 3: the undated alias scores its published snapshot\'s AA row as the same physical model; the resolver is unchanged', () => {
  const published = aaIdentity.aliasEquivalenceFromPublished({ fetchedAt: '2026-11-20T00:00:00.000Z', entries: [{ id: DATED, alias: UNDATED }] });
  const catalogs = [{ adapterId: 'claude', models: [{ id: UNDATED }], aliasEquivalence: published }];
  const [row] = scoreAvailableModels(catalogs, [HAIKU_ROW]);
  assert.equal(row.modelId, UNDATED);
  assert.equal(row.slug, 'claude-4-5-haiku');
  assert.deepEqual(row.aliasEquivalence, { alias: UNDATED, snapshot: DATED, source: 'anthropic-docs', fallback: false });
  // The registry ingests through the same catalogs, so scoring and evidence agree.
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, catalogs, [HAIKU_ROW], { fetchedAt: '2026-11-21T00:00:00Z' });
  assert.ok((registry.getEvidence(`claude:${UNDATED}`) ?? []).some((entry) => entry.metric === 'intelligenceIndex'));
  // The AA alias still names the dated release.
  assert.equal(resolveExternalModelName({ source: AA, name: 'claude-4-5-haiku', catalogIds: [UNDATED, DATED] }).modelId, DATED);
});

test('L8 item 3: published data decides; an alias the published pages do not relate is not scored by the snapshot row', () => {
  const published = aaIdentity.aliasEquivalenceFromPublished({ fetchedAt: '2026-11-20T00:00:00.000Z', entries: [{ id: 'claude-opus-8-2', alias: null }, { id: 'claude-sonnet-8-3-20261001', alias: 'claude-sonnet-8-3' }] });
  const catalogs = [{ adapterId: 'claude', models: [{ id: UNDATED }], aliasEquivalence: published }];
  assert.deepEqual(scoreAvailableModels(catalogs, [HAIKU_ROW]), [], 'no published relation: the undated id is not the snapshot');
  assert.equal(matchArtificialAnalysisScore(UNDATED, [HAIKU_ROW], [UNDATED], published), null);
});

test('L8 item 3: with no published map the documented list relation scores the alias, and the row says fallback', () => {
  const [row] = scoreAvailableModels([{ adapterId: 'claude', models: [{ id: UNDATED }] }], [HAIKU_ROW]);
  assert.equal(row?.modelId, UNDATED);
  assert.deepEqual(row.aliasEquivalence, { alias: UNDATED, snapshot: DATED, source: 'documented-claude-models', fallback: true });
  assert.equal(matchArtificialAnalysisScore(UNDATED, [HAIKU_ROW]), HAIKU_ROW);
  // The dated id resolves directly: no equivalence is recorded on its row.
  const [dated] = scoreAvailableModels([{ adapterId: 'claude', models: [{ id: DATED }] }], [HAIKU_ROW]);
  assert.equal(dated.modelId, DATED);
  assert.equal('aliasEquivalence' in dated, false);
});

test('L8 item 3: kairo team default shows which alias map it used', async (t) => {
  const withPublished = await runDefault(t, { claude: ['claude-haiku-8-1'], codex: ['gpt-c1'], aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 60)],
    published: { entries: [{ id: 'claude-haiku-8-1-20261101', alias: 'claude-haiku-8-1', efforts: ['low', 'medium', 'high'] }], lifecycle: [] } });
  assert.deepEqual(withPublished.capabilityEvidence.aliasEquivalence, { source: 'anthropic-docs', fallback: false, fetchedAt: '2026-11-23T11:00:00.000Z',
    pairs: [{ alias: 'claude-haiku-8-1', snapshot: 'claude-haiku-8-1-20261101' }] });
  const without = await runDefault(t, { claude: ['claude-haiku-8-1'], codex: ['gpt-c1'], aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 60)] });
  assert.equal(without.capabilityEvidence.aliasEquivalence.source, 'documented-claude-models');
  assert.equal(without.capabilityEvidence.aliasEquivalence.fallback, true);
});

// ---------- 2. Reviewer tie-break ----------

const SMALL = { claude: ['claude-haiku-8-1'], codex: ['gpt-c1'], aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 60)] };

test('L8 item 2: with one model per provider the Reviewer is seated on the independent provider and review independence holds', async (t) => {
  const out = await runDefault(t, SMALL);
  const builder = out.seats.find((seat) => seat.role === 'Builder');
  const reviewer = out.seats.find((seat) => seat.role === 'Reviewer');
  assert.ok(builder.available, 'the Builder is seated');
  assert.ok(reviewer.available, JSON.stringify(out.seats.map((seat) => [seat.role, seat.provider, seat.modelId])));
  assert.notEqual(reviewer.provider, builder.provider, 'the Reviewer is on a provider other than the Builder\'s');
  assert.equal(out.reviewIndependence.satisfied, true);
  assert.equal(out.reviewIndependence.reasonCode, null);
  // The hard cap: at most two roles per physical model.
  const load = new Map();
  for (const seat of out.seats.filter((entry) => entry.available)) load.set(`${seat.provider}::${seat.modelId}`, (load.get(`${seat.provider}::${seat.modelId}`) ?? 0) + 1);
  for (const [key, count] of load) assert.ok(count <= 2, `${key} holds ${count} roles`);
  // Every independent-review seat that is seated is off the Builder provider.
  for (const seat of out.seats.filter((entry) => entry.available && currentRegistry()[entry.role]?.independentReview === true)) {
    assert.notEqual(seat.provider, builder.provider, seat.role);
  }
});

const model = (adapterId, modelId, score) => ({ adapterId, modelId, displayName: modelId, slug: modelId, name: modelId, evidenceStatus: 'scored',
  accessMode: 'automatic', entitlement: 'allowed', intelligenceIndex: score, codingIndex: score, agenticIndex: score, mathIndex: score, gpqa: score / 100, hle: score / 100,
  priceInputPerMTok: 1, priceOutputPerMTok: 1, terminalBenchHard: score / 100 });
const TWO = [model('claude', 'claude-haiku-8-1', 80), model('codex', 'gpt-c1', 60)];
const capabilitiesOf = (roles) => Object.fromEntries(roles.map((role) => [role, currentRegistry()[role].capabilities]));
const seatedRoles = (team) => team.filter((entry) => entry.primary?.available).map((entry) => entry.role);

test('L8 item 2: the tie-break never removes a security review a task requires', () => {
  const eligibility = { claude: { ok: true }, codex: { ok: true } };
  const security = buildAiTeam(TWO, eligibility, null, capabilitiesOf(['Builder', 'Security Reviewer']), { teamProviders: ['claude', 'codex'] });
  assert.deepEqual(seatedRoles(security).sort(), ['Builder', 'Security Reviewer']);
  const both = buildAiTeam(TWO, eligibility, null, capabilitiesOf(['Builder', 'Reviewer', 'Security Reviewer']), { teamProviders: ['claude', 'codex'] });
  assert.deepEqual(seatedRoles(both).sort(), ['Builder', 'Reviewer', 'Security Reviewer'], 'the independent model has room for both review roles');
  const builder = both.find((entry) => entry.role === 'Builder').primary;
  for (const role of ['Reviewer', 'Security Reviewer']) assert.notEqual(both.find((entry) => entry.role === role).primary.adapterId, builder.adapterId, role);
});

// ---------- 1. two-level evaluation ----------

const PUBLISHED = { entries: [{ id: 'claude-opus-8-2', displayName: 'Claude Opus 8.2', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', contextWindow: 1000000 }], lifecycle: [] };
const WORLD = {
  claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
  codex: [{ id: 'gpt-c1', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', contextWindow: 400000 }, 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: PUBLISHED
};

test('L8 item 1: each seat names its seated configuration with the effort the route would use', async (t) => {
  const out = await runDefault(t, WORLD);
  const declared = { 'claude::claude-opus-8-2': ['low', 'medium', 'high', 'max'], 'codex::gpt-c1': ['low', 'medium', 'high'] };
  for (const seat of out.seats.filter((entry) => entry.available)) {
    const listed = declared[`${seat.provider}::${seat.modelId}`] ?? null;
    const route = chooseEffort({ role: seat.role, tier: currentRegistry()[seat.role].tier, provider: seat.provider, supportedEfforts: listed,
      quotaRemainingPercent: seat.provider === 'codex' ? 43 : 90 });
    assert.ok(route, seat.role);
    assert.equal(seat.configuration.effort, route.effort, seat.role);
    assert.equal(seat.configuration.effortSource, listed ? 'model' : 'provider_fallback', seat.role);
    assert.equal(seat.configurationKey, `${seat.provider}::${seat.modelId}::${route.effort}`, seat.role);
    assert.equal(seat.configuration.configurationKey, seat.configurationKey, seat.role);
    assert.equal(seat.physicalKey, `${seat.provider}::${seat.modelId}`, seat.role);
  }
});

test('L8 item 1: a seat whose configuration lacks its own evidence is provisional even when the physical model ranks first', async (t) => {
  const out = await runDefault(t, WORLD);
  const builder = out.seats.find((seat) => seat.role === 'Builder');
  // Physical level: the selector's orientative ranking with every signal keeps its tier.
  assert.equal(builder.physicalTier, 'recommended', JSON.stringify(builder));
  assert.equal(builder.physicalRanking.tier, 'recommended');
  assert.ok(out.recommended.some((seat) => seat.role === 'Builder'), 'the physical ranking section keeps the Builder');
  // Configuration level: the AA rows measured the effort-unspecified configuration and Terminal-Bench measured max; the routed effort
  // (medium) has no signal of its own, so nothing is transferred and the seat is provisional.
  assert.equal(builder.configuration.evidence.status, 'insufficient');
  assert.deepEqual(builder.configuration.evidence.signals, 0);
  assert.deepEqual(builder.configuration.evidence.missingCapabilities, ['coding', 'terminalExecution', 'agenticExecution']);
  assert.equal(builder.configuration.tier, 'provisional');
  assert.equal(builder.tier, 'provisional');
  assert.equal(builder.routable, false, 'a provisional seat is never routable');
  assert.equal(builder.provisionalReason.level, 'configuration');
  assert.equal(builder.provisionalReason.code, 'configuration_evidence_insufficient');
  assert.match(builder.provisionalReason.reason, /never transferred/);
  // A seat the physical ranking already made provisional keeps that reason at the physical level.
  for (const seat of out.seats.filter((entry) => entry.available && entry.physicalTier === 'provisional')) {
    assert.equal(seat.tier, 'provisional', seat.role);
    assert.equal(seat.provisionalReason.level, 'physical', seat.role);
  }
  // Recommended only when both levels qualify.
  for (const seat of out.seats.filter((entry) => entry.tier === 'recommended')) {
    assert.equal(seat.physicalTier, 'recommended', seat.role);
    assert.equal(seat.configuration.tier, 'qualified', seat.role);
  }
});

test('L8 item 1: configuration evidence counts only the signals measured at that exact configuration (same evidence policy)', () => {
  const tbench = { source: 'tbench-leaderboard', metric: 'terminal-bench', benchmarkVersion: '4.1', value: 60, modelConfig: 'fixture agent, effort max.', verified: false, provenance: 'measured' };
  const aaRow = { source: 'artificial-analysis-free', metric: 'intelligenceIndex', value: 60, modelConfig: null, verified: false, provenance: 'measured' };
  const capabilities = { required: ['terminalExecution'], optional: [] };
  const { seatConfigurationEvidence } = preset;
  const atMax = seatConfigurationEvidence({ adapterId: 'claude', modelId: 'claude-opus-8-2', effort: 'max', capabilities, rows: [tbench, aaRow] });
  assert.equal(atMax.status, 'qualified', JSON.stringify(atMax));
  assert.equal(atMax.signals, 1);
  assert.deepEqual(atMax.missingCapabilities, []);
  const atHigh = seatConfigurationEvidence({ adapterId: 'claude', modelId: 'claude-opus-8-2', effort: 'high', capabilities, rows: [tbench, aaRow] });
  assert.equal(atHigh.status, 'insufficient', 'a max measurement never qualifies high');
  assert.deepEqual(atHigh.missingCapabilities, ['terminalExecution']);
  const unspecified = seatConfigurationEvidence({ adapterId: 'claude', modelId: 'claude-opus-8-2', effort: null, capabilities: { required: ['reasoning'], optional: [] }, rows: [tbench, aaRow] });
  assert.equal(unspecified.signals, 1, 'the effort-unspecified configuration holds only the AA row');
  const medium = seatConfigurationEvidence({ adapterId: 'claude', modelId: 'claude-opus-8-2', effort: 'medium', capabilities: { required: ['reasoning'], optional: [] }, rows: [tbench, aaRow] });
  assert.equal(medium.status, 'insufficient', 'an effort-unspecified signal never qualifies a named effort');
  assert.equal(medium.signals, 0);
});

test('L8 item 1: the text output shows both levels and the provisional reason', async (t) => {
  const home = await scratch(t);
  await seedWorld(home, WORLD);
  const lines = [];
  const previous = process.exitCode;
  await runTeamCli({ teamAction: 'default', json: false, cwd: home }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, WORLD.claude), now: () => NOW, env: {}, userHome: home,
    defaultPresetEvidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(WORLD) }
  });
  process.exitCode = previous;
  const text = lines.join('\n');
  assert.match(text, /^ {2}Builder: provisional: \S+; /m);
  assert.match(text, /^ {4}physical ranking recommended; configuration \S+::\S+::medium \(effort medium, [^)]+\): evidence insufficient \(missing coding, terminalExecution, agenticExecution\); provisional: configuration_evidence_insufficient/m);
});
