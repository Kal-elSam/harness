// `kairo team default`: what may be called recommended. Offline: every reader is a fixture under a scratch HOME. The AA fixture has the REAL
// structural shape of the snapshot (codingIndex and agenticIndex are null on every row; only intelligenceIndex carries numbers); the OpenRouter
// fixture has the real row shapes (relayed AA indices, Design Arena, OpenRouter-native benchmarks).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConversationService } from '../src/global/team/service.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { appendUsageSamples } from '../src/global/observability/usage-samples.js';
import { writeClaudeEntitlementCache, DEFAULT_ENTITLEMENT_TTL_MS } from '../src/global/observability/claude-entitlement-store.js';
import { openRouterBenchmarkPaths } from '../src/global/observability/openrouter-benchmarks.js';
import { QUOTA_CACHE_MAX_AGE_MS } from '../src/global/team/quota-snapshot.js';
import { bootstrapRoleCapabilities, buildDefaultTeamBootstrap } from '../src/global/team/default-team-bootstrap.js';
import { buildDefaultPreset, formatDefaultPreset, mapSeatsToNativeAgents, ttlText } from '../src/global/team/default-preset.js';
import { buildDefaultEvidenceRegistry, classifyRoleEvidence, describeEvidenceRow, evidenceOrigin } from '../src/global/team/default-evidence.js';
import { COMPOSITE_FALLBACKS } from '../src/global/intelligence/capability-scoring.js';
import { claudeAccess, formatPreflight } from '../src/global/team/preflight.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const fixture = async (name) => JSON.parse(await readFile(new URL(`./fixtures/team-default/${name}`, import.meta.url), 'utf8'));
const CODEX_TTL_MS = 24 * HOUR;

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kairo-default-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const codexUsage = () => ({
  status: 'measured', source: 'codex app-server account/rateLimits/read', ordinaryUsageAllowed: true,
  windows: [
    { name: '5h', usedPercent: 57, remainingPercent: 43, windowDurationMins: 300, resetsAt: (NOW + 2 * HOUR) / 1000, resetsAtIso: iso(NOW + 2 * HOUR) },
    { name: 'weekly', usedPercent: 12, remainingPercent: 88, windowDurationMins: 10080, resetsAt: (NOW + 72 * HOUR) / 1000, resetsAtIso: iso(NOW + 72 * HOUR) }
  ]
});
const claudeUsage = () => ({
  status: 'measured', source: 'claude -p "/usage" (local_command, zero-cost)',
  windows: [
    { label: 'Current session', usedPercent: 10, remainingPercent: 90, resetsAt: iso(NOW + 3 * HOUR) },
    { label: 'Current week (all models)', usedPercent: 8, remainingPercent: 92, resetsAt: iso(NOW + 96 * HOUR) }
  ]
});

/** A scratch account: Claude entitlements, a Codex last-good list, fresh quota samples, the AA snapshot and (optionally) the OpenRouter snapshot. */
async function seedWorld(home, { claude, codex, aaModels, openRouterRows = null }) {
  const paths = harnessHomePaths(home);
  await mkdir(paths.root, { recursive: true });
  const models = Object.fromEntries(claude.map((id) => [id, { status: 'allowed', probedAt: iso(NOW - HOUR) }]));
  await writeClaudeEntitlementCache(home, { fetchedAt: iso(NOW - HOUR), subscriptionType: 'pro', models });
  await writeFile(paths.codexModelsLastGoodPath, JSON.stringify({ savedAt: NOW - 3 * HOUR, models: codex.map((id) => ({ id })) }));
  await writeFile(paths.modelIntelligencePath, JSON.stringify({ fetchedAt: iso(NOW - HOUR), models: aaModels }));
  if (openRouterRows) await writeFile(openRouterBenchmarkPaths(home).snapshot, JSON.stringify({ fetchedAt: iso(NOW - HOUR), rows: openRouterRows, meta: {} }));
  const at = NOW - 5 * 60_000;
  await appendUsageSamples(home, 'codex', codexUsage(), { now: () => at });
  await appendUsageSamples(home, 'claude', claudeUsage(), { now: () => at });
}

const serviceFor = (home, claude) => createConversationService({
  homeDir: home, now: () => NOW, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {},
  resolveRoot: async () => { throw new Error('the default preset must not resolve a project root'); },
  readClaudeModels: () => ({ status: 'documented', models: claude.map((id) => ({ id })) })
});

/** The public path of `kairo team default`: the real service in account scope plus the cache-only readers. */
async function preset(t, { claude, codex, aaModels, openRouterRows, independentSnapshots = [], officialSnapshots = [] }) {
  const home = await scratch(t);
  await seedWorld(home, { claude, codex, aaModels, openRouterRows });
  return buildDefaultPreset({ service: serviceFor(home, claude), homeDir: home, now: () => NOW, env: {}, userHome: home, independentSnapshots, officialSnapshots });
}

/** The same real-shape rows, but the two seated-capable models also publish AA's own coding and agentic indices (direct AA evidence, not a relay). */
const withIndices = (aaModels, ids = ['claude-haiku-8-4', 'gpt-fx-b']) => aaModels.map((entry) => (ids.includes(entry.slug) ? { ...entry, codingIndex: 70, agenticIndex: 60 } : entry));

const tbench = (scores) => [{ source: 'tbench-leaderboard', url: 'https://www.tbench.ai/', retrieved: '2026-11-16', benchmark: 'terminal-bench', benchmarkVersion: '4.1', caveat: 'fixture',
  scores: scores.map(([adapterId, modelId]) => ({ adapterId, modelId, value: 60, agent: 'fixture agent', effort: 'max' })) }];
const officialTerminal = (scores) => [{ source: 'openai-official', url: 'https://openai.com/index/fixture/', published: '2026-09-03', benchmark: 'terminal-bench', benchmarkVersion: '4.0', caveat: 'fixture vendor note',
  scores: scores.map(([adapterId, modelId]) => ({ adapterId, modelId, value: 57.9 })) }];

const seatOf = (list, role) => list.find((entry) => entry.role === role);
const BUILDER = { required: ['coding', 'terminalExecution', 'agenticExecution'], optional: ['softwareExecution', 'instructionFollowing'] };

// ---------- the pure classifier, with registry-shaped rows ----------

const row = (source, metric, extra = {}) => ({ metric, value: 50, source, benchmarkVersion: null, modelConfig: null, date: null, verified: false, vendorReported: false, ...extra });
const AA = (metric) => row('artificial-analysis-free', metric, { provenance: 'measured' });
const TBENCH = row('tbench-leaderboard', 'terminal-bench', { benchmarkVersion: '4.1', verified: true, provenance: 'measured' });
const OFFICIAL_TERMINAL = row('openai-official', 'terminal-bench', { benchmarkVersion: '4.0', vendorReported: true, provenance: 'vendor_reported' });
const DESIGN_ARENA = row('openrouter-benchmarks:design-arena', 'designArenaCodeWinRate', { provenance: 'measured' });
const OR_CODING = row('openrouter-benchmarks:artificial-analysis', 'openrouterCodingIndex', { provenance: 'measured' });

test('(b) independent, role-relevant, corroborated evidence is recommended with its confidence and every source preserved', () => {
  const verdict = classifyRoleEvidence({ capabilities: BUILDER, rows: [AA('codingIndex'), AA('agenticIndex'), TBENCH] });
  assert.equal(verdict.tier, 'recommended');
  assert.equal(verdict.confidence, 'low', 'the AA indices are unverified: the seat carries the weakest capability confidence');
  assert.deepEqual(verdict.missing, []);
  const bench = verdict.sources.find((source) => source.source === 'tbench-leaderboard');
  assert.deepEqual({ verified: bench.verified, relevantToRole: bench.relevantToRole, independentGroup: bench.independentGroup }, { verified: true, relevantToRole: true, independentGroup: 'terminal-bench' });
  for (const source of verdict.sources) for (const key of ['source', 'verified', 'relevantToRole', 'independentGroup']) assert.ok(key in source, `${source.source} carries ${key}`);
  assert.equal(verdict.capabilities.terminalExecution.confidence, 'medium', 'a verified independent leaderboard');
  const twoBenchmarks = classifyRoleEvidence({ capabilities: { required: ['coding'], optional: [] }, rows: [AA('codingIndex'), AA('liveCodeBench')] });
  assert.equal(twoBenchmarks.confidence, 'high', 'two distinct benchmarks for one capability');
});

test('(c) an official snapshot (vendor-reported, verified:false) as sole source stays provisional', () => {
  const verdict = classifyRoleEvidence({ capabilities: BUILDER, rows: [AA('codingIndex'), AA('agenticIndex'), OFFICIAL_TERMINAL] });
  assert.equal(verdict.tier, 'provisional');
  assert.deepEqual(verdict.missing, ['terminalExecution']);
  assert.match(verdict.reason, /official snapshot \(vendor-reported, verified:false\) is never sole evidence/);
  const official = verdict.sources.find((source) => source.source === 'openai-official');
  assert.equal(official.verified, false);
  assert.equal(official.relevantToRole, true);
  assert.equal(official.counted, false);
  assert.equal(evidenceOrigin(OFFICIAL_TERMINAL), 'vendor');
});

test('(d) Design Arena as the sole coding evidence stays provisional; next to a real coding benchmark it is only corroboration', () => {
  const sole = classifyRoleEvidence({ capabilities: BUILDER, rows: [DESIGN_ARENA, AA('agenticIndex'), TBENCH] });
  assert.equal(sole.tier, 'provisional');
  assert.deepEqual(sole.missing, ['coding']);
  assert.match(sole.reason, /Design Arena is never sole coding evidence/);
  const backed = classifyRoleEvidence({ capabilities: BUILDER, rows: [DESIGN_ARENA, AA('codingIndex'), AA('agenticIndex'), TBENCH] });
  assert.equal(backed.tier, 'recommended');
  assert.equal(backed.sources.find((source) => source.source === 'openrouter-benchmarks:design-arena').counted, false);
});

test('(e) sources that replicate one benchmark count once: a relayed AA index, and Terminal-Bench from three sources', () => {
  const relayed = classifyRoleEvidence({ capabilities: { required: ['coding'], optional: [] }, rows: [AA('codingIndex'), OR_CODING] });
  assert.equal(relayed.independentGroups, 1, 'AA coding index and its OpenRouter relay are one benchmark');
  assert.equal(relayed.confidence, 'low', 'a replica never lifts the confidence');
  assert.equal(describeEvidenceRow(OR_CODING).group, describeEvidenceRow(AA('codingIndex')).group);
  const terminal = classifyRoleEvidence({ capabilities: { required: ['terminalExecution'], optional: [] }, rows: [TBENCH, OFFICIAL_TERMINAL, AA('terminalBenchV4')] });
  assert.equal(terminal.independentGroups, 1);
  assert.equal(terminal.capabilities.terminalExecution.groups.length, 1);
  assert.equal(terminal.confidence, 'medium', 'one benchmark, verified by the independent leaderboard');
});

const OR_GPQA = row('openrouter-benchmarks:openrouter', 'gpqa_diamond', { provenance: 'measured', scale: 'unit' });
const OR_TAU = row('openrouter-benchmarks:openrouter', 'tau_bench_verified_airline', { provenance: 'measured', scale: 'unit' });
const OR_AGENTIC = row('openrouter-benchmarks:artificial-analysis', 'agenticIndex', { provenance: 'measured' });
const OR_HLE = row('openrouter-benchmarks:openrouter', 'hle', { provenance: 'measured', scale: 'unit' });

test('OpenRouter as the only source: one metric per capability is not enough, even when every capability has one', () => {
  const capabilities = { required: ['reasoning', 'agenticExecution'], optional: [] };
  const verdict = classifyRoleEvidence({ capabilities, rows: [OR_GPQA, OR_TAU] });
  assert.equal(verdict.tier, 'provisional', 'two single-metric capabilities no longer qualify each other');
  assert.deepEqual(verdict.missing, ['reasoning', 'agenticExecution']);
  assert.match(verdict.reason, /OpenRouter as the only source needs two independent measurements per capability/);
  assert.equal(verdict.confidence, null);
});

test('OpenRouter as the only source: two independent measurements per required capability qualify, with declared medium confidence', () => {
  // OR_HLE is a synthetic second OpenRouter-native reasoning benchmark; today OpenRouter-native rows ingest only gpqa_diamond and tau airline.
  const reasoning = classifyRoleEvidence({ capabilities: { required: ['reasoning'], optional: [] }, rows: [OR_GPQA, OR_HLE] });
  assert.equal(reasoning.tier, 'recommended');
  assert.equal(reasoning.confidence, 'medium');
  assert.deepEqual(reasoning.capabilities.reasoning.groups, ['gpqa', 'hle']);
  assert.equal(reasoning.sources.filter((source) => source.counted).length, 2);
});

test('OpenRouter may be corroborated by another independent source: a distinct direct benchmark qualifies the capability', () => {
  const coding = { required: ['coding'], optional: [] };
  assert.equal(classifyRoleEvidence({ capabilities: coding, rows: [OR_CODING] }).tier, 'provisional', 'a relayed AA index alone is one OpenRouter-only measurement');
  const corroborated = classifyRoleEvidence({ capabilities: coding, rows: [OR_CODING, AA('liveCodeBench')] });
  assert.equal(corroborated.tier, 'recommended');
  assert.deepEqual(corroborated.capabilities.coding.groups, ['composite:codingIndex', 'livecodebench']);
  assert.equal(corroborated.confidence, 'high', 'two distinct benchmark groups');
});

test('a metric replicated by two providers counts once, also when OpenRouter is the only source', () => {
  const agentic = { required: ['agenticExecution'], optional: [] };
  const verdict = classifyRoleEvidence({ capabilities: agentic, rows: [OR_AGENTIC, OR_TAU] });
  assert.equal(describeEvidenceRow(OR_AGENTIC).group, describeEvidenceRow(OR_TAU).group, 'AA agentic index relayed and the tau airline benchmark are one tool-use family');
  assert.equal(verdict.tier, 'provisional', 'two OpenRouter rows of one family are one measurement');
  const direct = classifyRoleEvidence({ capabilities: agentic, rows: [AA('agenticIndex'), OR_AGENTIC] });
  assert.equal(direct.independentGroups, 1, 'a direct AA row and its OpenRouter relay are one measurement');
  assert.equal(direct.tier, 'recommended');
  assert.equal(direct.confidence, 'low');
});

const OWN = (accreditation) => row('kairo-telemetry', 'kairo.success', { verified: true, modelConfig: 'run-1', ...(accreditation ? { accreditation } : {}) });
const ACCREDITED = { identityConfirmed: true, traceable: true, reproducible: true, adequateCoverage: true };

test('a kairo source never gets high by name: without confirmed identity, traceability, reproducibility and coverage it counts for nothing', () => {
  const software = { required: ['softwareExecution'], optional: [] };
  const alone = classifyRoleEvidence({ capabilities: software, rows: [OWN()] });
  assert.equal(alone.tier, 'provisional');
  assert.equal(alone.confidence, null);
  assert.match(alone.reason, /own evidence without accredited identity, traceability, reproducibility and coverage is not counted/);
  for (const missing of Object.keys(ACCREDITED)) {
    const partial = classifyRoleEvidence({ capabilities: software, rows: [OWN({ ...ACCREDITED, [missing]: false })] });
    assert.equal(partial.tier, 'provisional', `accreditation without ${missing}`);
  }
  const mixed = classifyRoleEvidence({ capabilities: { required: ['coding'], optional: ['softwareExecution'] }, rows: [AA('codingIndex'), OWN()] });
  assert.equal(mixed.confidence, 'low', 'unaccredited own evidence cannot lift the confidence the other evidence supports');
});

test('accredited own evidence (identity, traceability, reproducibility and coverage all confirmed) qualifies with high confidence', () => {
  const verdict = classifyRoleEvidence({ capabilities: { required: ['softwareExecution'], optional: [] }, rows: [OWN(ACCREDITED)] });
  assert.equal(verdict.tier, 'recommended');
  assert.equal(verdict.confidence, 'high');
});

test('the metric-to-capability mapping is reused from capability-scoring, not copied: composite fallbacks resolve through COMPOSITE_FALLBACKS', () => {
  for (const [capability, metric] of Object.entries(COMPOSITE_FALLBACKS)) {
    assert.equal(describeEvidenceRow(AA(metric)).capability, capability, metric);
  }
  assert.equal(describeEvidenceRow(OR_CODING).group, describeEvidenceRow(AA('codingIndex')).group);
});

test('price-only evidence and an empty evidence set are never recommended', () => {
  for (const rows of [[], [AA('priceInputPerMTok'), AA('priceOutputPerMTok'), AA('outputTokensPerSecond')]]) {
    const verdict = classifyRoleEvidence({ capabilities: BUILDER, rows });
    assert.equal(verdict.tier, 'provisional');
    assert.equal(verdict.confidence, null);
    assert.deepEqual(verdict.missing, BUILDER.required);
  }
});

// ---------- the public path ----------

test('(a) the real-shape AA-only snapshot (no coding, no agentic values) recommends nobody; (f) the standard list is never recommended', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  assert.ok(aaModels.every((entry) => entry.codingIndex === null && entry.agenticIndex === null), 'the fixture has the real shape');
  const result = await preset(t, { claude: ['claude-haiku-8-4', 'claude-haiku-8-5'], codex: ['gpt-fx-b', 'gpt-fx-unmeasured'], aaModels });
  // Official Team Readiness G1 (T9): of the nine official seats only Explorer requires nothing but reasoning, which the AA intelligence
  // index measures; no role that requires coding or agentic execution is recommended on this snapshot, and Explorer only at low confidence.
  const recommendedRoles = result.recommended.map((seat) => seat.role);
  assert.ok(recommendedRoles.every((role) => role === 'Explorer'), JSON.stringify(result.recommended.map((seat) => [seat.role, seat.modelId])));
  for (const seat of result.recommended) {
    assert.deepEqual(seat.evidence.sources.filter((source) => source.counted).map((source) => source.capability), ['reasoning']);
    assert.equal(seat.confidence, 'low');
  }
  for (const entry of result.provisional) assert.equal(entry.routable, false);
  const text = formatDefaultPreset(result);
  assert.match(text, new RegExp(`^recommended .*: ${result.recommended.length}$`, 'm'));
  // The standard list on real model names: provisional only, never recommended.
  const listed = await preset(t, { claude: ['claude-haiku-5-5', 'claude-sonnet-5'], codex: ['gpt-5.6-luna'], aaModels });
  assert.equal(listed.recommended.length, 0);
  assert.ok(listed.provisional.some((entry) => entry.source === 'standard_list'));
});

test('(b) independent corroborated evidence through the public path: recommended seats keep confidence and sources', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  const openRouterRows = await fixture('openrouter-rows.json');
  const independentSnapshots = tbench([['claude', 'claude-haiku-8-4'], ['codex', 'gpt-fx-b']]);
  // Official Team Readiness slice 10 (T8): with claude-haiku-8-5 also entitled, claude-haiku-8-4 is its lineage predecessor with no
  // justified_legacy basis (8-5 is not measured on the predecessor's coding benchmarks: pending), so ordinary selection excludes it and
  // lists it with gate generation failed. The evidence checks below use the same world without the successor.
  const withSuccessor = await preset(t, { claude: ['claude-haiku-8-4', 'claude-haiku-8-5'], codex: ['gpt-fx-b'], aaModels: withIndices(aaModels), openRouterRows, independentSnapshots });
  assert.equal([...withSuccessor.recommended, ...withSuccessor.provisional].some((seat) => seat.modelId === 'claude-haiku-8-4'), false);
  assert.ok(withSuccessor.excluded.some((entry) => entry.modelId === 'claude-haiku-8-4' && entry.gate === 'generation' && entry.passed === false && entry.supersession.successor === 'claude-haiku-8-5'));
  const result = await preset(t, { claude: ['claude-haiku-8-4'], codex: ['gpt-fx-b'], aaModels: withIndices(aaModels), openRouterRows, independentSnapshots });
  const builder = seatOf(result.recommended, 'Builder');
  assert.ok(builder, JSON.stringify({ rec: result.recommended.map((s) => [s.role, s.modelId]), prov: result.provisional.map((s) => [s.role, s.modelId, s.withheldCode]) }));
  assert.equal(builder.modelId, 'claude-haiku-8-4');
  assert.ok(['low', 'medium', 'high'].includes(builder.confidence));
  assert.equal(builder.evidence.tier, 'recommended');
  const bySource = Object.fromEntries(builder.evidence.sources.map((source) => [source.source, source]));
  assert.equal(bySource['tbench-leaderboard'].verified, true);
  assert.equal(bySource['tbench-leaderboard'].relevantToRole, true);
  assert.deepEqual(builder.evidence.sources.filter((source) => source.source === 'openrouter-benchmarks:artificial-analysis').map((source) => source.independentGroup).sort(), ['aa-agentic-index', 'composite:codingIndex']);
  const text = formatDefaultPreset(result);
  assert.match(text, /Builder: claude\/claude-haiku-8-4.*; confidence (low|medium|high)/);
  assert.match(text, /counted .*tbench-leaderboard \[verified; terminalExecution; group terminal-bench\]/);
  assert.match(text, /openrouter-benchmarks:artificial-analysis \[unverified; coding; group composite:codingIndex\]/, 'the relayed copy is listed with its origin group, never hidden');
});

test('OpenRouter as the only supplementary source through the public path: relayed AA coding and agentic indices (one metric each) keep the seats provisional', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  const openRouterRows = await fixture('openrouter-rows.json');
  // Slice 10 (T8): claude-haiku-8-5 is left out so that claude-haiku-8-4 is not its excluded lineage predecessor (see (b)).
  const result = await preset(t, { claude: ['claude-haiku-8-4'], codex: ['gpt-fx-b'], aaModels, openRouterRows,
    independentSnapshots: tbench([['claude', 'claude-haiku-8-4'], ['codex', 'gpt-fx-b']]) });
  const codingSeats = result.seats.filter(row => row.available && ['Builder', 'Test Repro Runner'].includes(row.role) && row.evidence);
  assert.ok(codingSeats.length > 0);
  for (const seat of codingSeats) {
    assert.notEqual(seat.tier, 'recommended');
    assert.equal(seat.evidence.capabilities.coding.state, 'unknown');
    assert.equal(seat.routable, false);
    assert.match(seat.evidence.reason, /OpenRouter as the only source needs two independent measurements per capability/);
    assert.ok(seat.evidence.sources.some(source => source.source === 'openrouter-benchmarks:artificial-analysis' && source.capability === 'coding' && !source.counted));
  }
  assert.equal(result.capabilityEvidence.roles.Builder.meetingThreshold, 0);
});

test('(d) Design Arena as sole coding evidence through the public path: the seat stays provisional with a structured reason', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  const openRouterRows = await fixture('openrouter-rows.json').then((rows) => rows.filter((entry) => !entry.model_permaslug.includes('claude-haiku-8-4') && !entry.model_permaslug.includes('gpt-fx-b')));
  const result = await preset(t, { claude: ['claude-haiku-8-5'], codex: [], aaModels, openRouterRows, independentSnapshots: tbench([['claude', 'claude-haiku-8-5']]) });
  assert.equal(result.recommended.length, 0);
  const held = result.seats.filter(row => row.available && row.modelId === 'claude-haiku-8-5' && row.evidence?.sources.some(source => source.origin === 'design-arena' && source.capability === 'coding'));
  assert.ok(held.length > 0, 'a seated model reports Design Arena coding evidence');
  for (const seat of held) {
    assert.notEqual(seat.tier, 'recommended');
    assert.equal(seat.routable, false);
    assert.match(seat.evidence.reason, /Design Arena is never sole coding evidence/);
    assert.equal(seat.evidence.capabilities.coding.state, 'unknown');
    assert.ok(seat.evidence.sources.some(source => source.origin === 'design-arena' && source.capability === 'coding' && !source.counted));
  }
});

test('(c) an official-snapshot-only terminal benchmark never makes a seat recommended through the public path', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  const openRouterRows = await fixture('openrouter-rows.json');
  const result = await preset(t, { claude: ['claude-haiku-8-4'], codex: ['gpt-fx-b'], aaModels: withIndices(aaModels), openRouterRows, officialSnapshots: officialTerminal([['claude', 'claude-haiku-8-4'], ['codex', 'gpt-fx-b']]) });
  for (const role of ['Builder', 'Test Repro Runner']) assert.equal(seatOf(result.recommended, role), undefined, `${role} needs terminal evidence beyond the vendor table`);
});

test('(g) the counts are distinct numbers: snapshot rows, usable values per capability, registry rows and per-role qualifying candidates', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  const openRouterRows = await fixture('openrouter-rows.json');
  const result = await preset(t, { claude: ['claude-haiku-8-4', 'claude-haiku-8-5'], codex: ['gpt-fx-b', 'gpt-fx-unmeasured'], aaModels: withIndices(aaModels), openRouterRows,
    independentSnapshots: tbench([['claude', 'claude-haiku-8-4'], ['codex', 'gpt-fx-b']]) });
  const evidence = result.capabilityEvidence;
  assert.equal(evidence.snapshotRows, aaModels.length);
  assert.deepEqual(evidence.usableSnapshotRows, { intelligence: 4, coding: 2, agentic: 2 });
  assert.ok(evidence.registry.evidenceRows > evidence.usableSnapshotRows.intelligence, 'the registry holds more than the snapshot values');
  assert.ok(evidence.registry.identities >= 3);
  assert.equal(evidence.openRouter.rows, openRouterRows.length);
  for (const role of ['Builder', 'Test Repro Runner', 'Reviewer']) {
    assert.ok(evidence.roles[role].meetingThreshold <= evidence.roles[role].candidates, role);
    assert.ok(evidence.roles[role].required.length > 0, role);
  }
  assert.equal(evidence.roles.Builder.meetingThreshold, 2, 'claude-haiku-8-4 and gpt-fx-b cover coding, terminal execution and agentic execution');
  const text = formatDefaultPreset(result);
  assert.match(text, new RegExp(`Capability snapshot: ${aaModels.length} rows`));
  assert.match(text, /a row count is not capability evidence/);
  assert.match(text, /Usable snapshot values \(rows with a number\): intelligence 4, coding 2, agentic 2/);
  assert.match(text, /Role threshold Builder: 2\/\d+ candidates have qualifying independent evidence for every required capability/);
  assert.doesNotMatch(text, /Capability evidence: \d+ models/, 'the old line that called a row count capability evidence is gone');
});

test('(h) access and quota print observedAt, TTL, expiresAt and identityChecked; Claude identityChecked false is explicit', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  const result = await preset(t, { claude: ['claude-haiku-8-4'], codex: ['gpt-fx-b'], aaModels });
  const claude = result.access.find((provider) => provider.providerId === 'claude');
  const codex = result.access.find((provider) => provider.providerId === 'codex');
  assert.equal(claude.identityChecked, false);
  assert.equal(codex.identityChecked, false);
  const claudeModel = claude.models[0];
  assert.equal(claudeModel.ttlMs, DEFAULT_ENTITLEMENT_TTL_MS);
  assert.equal(claudeModel.expiresAt, iso(Date.parse(claudeModel.observedAt) + DEFAULT_ENTITLEMENT_TTL_MS));
  assert.equal(codex.models[0].ttlMs, CODEX_TTL_MS);
  assert.equal(codex.models[0].expiresAt, iso(Date.parse(codex.models[0].observedAt) + CODEX_TTL_MS));
  for (const quota of result.quota) {
    assert.equal(quota.ttlMs, QUOTA_CACHE_MAX_AGE_MS, quota.providerId);
    assert.equal(quota.expiresAt, iso(Date.parse(quota.observedAt) + QUOTA_CACHE_MAX_AGE_MS), `${quota.providerId} expires at observedAt + TTL, before its window resets`);
  }
  const text = formatDefaultPreset(result);
  assert.match(text, /claude: operational; source claude entitlement cache; identityChecked false \(identity not verified\)/);
  assert.match(text, /not a confirmed account identity/);
  assert.match(text, /claude-haiku-8-4: allowed; fresh within 7d TTL; observed \S+ \(age \d+s\); TTL 7d, expires \S+Z/);
  assert.match(text, /gpt-fx-b: allowed; fresh within 24h TTL; observed \S+ \(age \d+s\); TTL 24h, expires \S+Z/);
  assert.match(text, /claude: available \(fresh\); source usage samples \(claude\); observed \S+ \(age \d+s\); TTL 30m, expires \S+Z/);
  assert.equal(ttlText(DEFAULT_ENTITLEMENT_TTL_MS), '7d');
  assert.equal(ttlText(CODEX_TTL_MS), '24h');
  assert.equal(ttlText(QUOTA_CACHE_MAX_AGE_MS), '30m');
});

test('(i) recommended never sets or implies launch permission', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  const openRouterRows = await fixture('openrouter-rows.json');
  const result = await preset(t, { claude: ['claude-haiku-8-4', 'claude-haiku-8-5'], codex: ['gpt-fx-b'], aaModels: withIndices(aaModels), openRouterRows, independentSnapshots: tbench([['claude', 'claude-haiku-8-4'], ['codex', 'gpt-fx-b']]) });
  assert.ok(result.recommended.length > 0, 'the control world has recommended seats');
  for (const entry of [...result.recommended, ...result.provisional]) assert.ok(!('launchPermitted' in entry), `${entry.role} carries no launchPermitted`);
  assert.equal(result.authorization.granted, false);
  assert.equal(result.authorization.governedLaunchPermitted, false);
  assert.ok(result.launchability.every((launch) => launch.launchable === false), 'no native agent is registered in this scratch HOME: recommended is not launchable');
  assert.match(formatDefaultPreset(result), /says nothing about launch permission/);
});

// ---------- previous behavior of what this change touches ----------

test('(j) buildDefaultTeamBootstrap without an evidence policy behaves as before: no verdict, no insufficient_evidence seat', async () => {
  const roleCatalog = loadProjectRoleCatalog({ projectRoot: null });
  const built = buildDefaultTeamBootstrap({ models: [], eligibility: {}, roleCatalog, teamProviders: ['claude', 'codex'] });
  assert.deepEqual([built.team, built.withheld, built.excluded], [[], [], []]);
  const capabilities = bootstrapRoleCapabilities(roleCatalog);
  // Official Team Readiness G1 (T9): the bootstrap capabilities cover the nine official seats.
  assert.deepEqual(Object.keys(capabilities).sort(), ['Builder', 'Deliverer', 'Documenter', 'Explorer', 'Quality Lead', 'Reviewer', 'Security Reviewer', 'Technical Lead', 'Test Repro Runner']);
  assert.deepEqual(capabilities.Builder.required, ['coding', 'terminalExecution', 'agenticExecution']);
});

test('(j) team preflight text keeps its previous lines: the added ttlMs and expiresAt are data only', () => {
  const observation = { source: 's', observedAt: iso(NOW), ageSeconds: 0, validity: 'fresh', ttlMs: 1800000, expiresAt: iso(NOW + 1800000) };
  const result = {
    mode: 'local', errors: [], catalog: { claude: { ...observation, snapshot: null, modelCount: 0, access: {} } },
    providers: [{ providerId: 'claude', quota: { available: true, validity: 'fresh', windows: [{ kind: '5h', remainingPercent: 90, resetsAtIso: iso(NOW + HOUR), ...observation }] },
      access: { identityChecked: false, models: [{ modelId: 'claude-sonnet-8-6', status: 'allowed', available: true, ...observation }] } }]
  };
  const text = formatPreflight(result);
  assert.match(text, /^claude: quota available \(fresh\)$/m);
  assert.match(text, /^ {2}5h: 90% remaining; resets \S+; fresh; source s; observed \S+ \(age 0s\)$/m);
  assert.match(text, /^ {2}access \(account identity not rechecked\): 1\/1 available$/m);
  assert.doesNotMatch(text, /TTL|expires/);
});

test('the registry builder is cache-only composition of the existing ingesters and writes nothing', async () => {
  const catalogs = [{ adapterId: 'claude', models: [{ id: 'claude-haiku-8-4' }] }];
  const registry = buildDefaultEvidenceRegistry({ catalogs, aaModels: await fixture('aa-real-shape.json'), aaFetchedAt: iso(NOW),
    openRouter: { rows: await fixture('openrouter-rows.json'), fetchedAt: iso(NOW) }, officialSnapshots: [], independentSnapshots: tbench([['claude', 'claude-haiku-8-4']]) });
  const rows = registry.getEvidence('claude:claude-haiku-8-4');
  const sources = new Set(rows.map((entry) => entry.source));
  for (const expected of ['artificial-analysis-free', 'openrouter-benchmarks:artificial-analysis', 'openrouter-benchmarks:openrouter', 'tbench-leaderboard']) assert.ok(sources.has(expected), expected);
});

// ---------- --json compatibility and effective TTL ----------

// The previous shape, read from the code of base commit 68dfed046 (default-preset.js): capabilityEvidence was
// { source, fetchedAt, models: <snapshot row count> }; every other top-level and per-entry key listed here existed too.
const PREVIOUS = {
  top: ['schema', 'action', 'ok', 'scope', 'presetVersion', 'kairoVersion', 'standardTeamVersion', 'observedAt', 'cwd', 'capabilityEvidence', 'recommended', 'provisional', 'unavailable', 'access', 'quota', 'launchability', 'authorization', 'errors'],
  capabilityEvidence: ['source', 'fetchedAt', 'models'],
  recommended: ['role', 'provider', 'modelId', 'displayName', 'source', 'routable', 'reason'],
  provisional: ['role', 'provider', 'modelId', 'displayName', 'source', 'reason', 'withheldCode', 'routable'],
  accessProvider: ['providerId', 'operational', 'source', 'identityChecked', 'models'],
  accessModel: ['modelId', 'status', 'source', 'observedAt', 'ageSeconds', 'validity', 'available', 'reason'],
  quota: ['providerId', 'source', 'observedAt', 'ageSeconds', 'validity', 'available', 'exhausted', 'windows'],
  launchability: ['role', 'agent', 'launchable', 'reason']
};
const hasKeys = (value, keys, label) => { for (const key of keys) assert.ok(key in value, `${label} keeps ${key}`); };

test('--json keeps every previous field: capabilityEvidence.models is the snapshot row count again, new fields are additive', async (t) => {
  const aaModels = await fixture('aa-real-shape.json');
  const result = await preset(t, { claude: ['claude-haiku-8-4', 'claude-haiku-8-5'], codex: ['gpt-fx-b'], aaModels: withIndices(aaModels), openRouterRows: await fixture('openrouter-rows.json'),
    independentSnapshots: tbench([['claude', 'claude-haiku-8-4'], ['codex', 'gpt-fx-b']]) });
  hasKeys(result, PREVIOUS.top, 'preset');
  hasKeys(result.capabilityEvidence, PREVIOUS.capabilityEvidence, 'capabilityEvidence');
  assert.equal(result.capabilityEvidence.models, aaModels.length, 'models keeps its previous meaning: the number of snapshot rows');
  assert.equal(result.capabilityEvidence.source, 'model-intelligence snapshot (cache only)');
  assert.equal(result.capabilityEvidence.models, result.capabilityEvidence.snapshotRows);
  assert.ok(result.recommended.length > 0 && result.provisional.length >= 0);
  for (const entry of result.recommended) hasKeys(entry, PREVIOUS.recommended, 'recommended seat');
  const heldResult = await preset(t, { claude: ['claude-haiku-8-5'], codex: [], aaModels, independentSnapshots: [] });
  const held = [...heldResult.provisional, ...heldResult.conditional];
  assert.ok(held.length > 0);
  for (const entry of heldResult.provisional) hasKeys(entry, PREVIOUS.provisional, 'provisional seat');
  for (const entry of heldResult.conditional) hasKeys(entry, PREVIOUS.recommended, 'conditional seat');
  for (const provider of result.access) { hasKeys(provider, PREVIOUS.accessProvider, 'access provider'); for (const model of provider.models) hasKeys(model, PREVIOUS.accessModel, 'access model'); }
  for (const quota of result.quota) hasKeys(quota, PREVIOUS.quota, 'quota');
  for (const launch of result.launchability) hasKeys(launch, PREVIOUS.launchability, 'launchability');
  assert.deepEqual(JSON.parse(JSON.stringify(result)).capabilityEvidence.models, aaModels.length, 'survives JSON');
});

test('effective TTL: claudeAccess reports the TTL it is given and expiresAt follows it (default stays the entitlement TTL)', () => {
  const entry = { status: 'allowed', probedAt: iso(NOW - HOUR) };
  const common = { catalogIds: ['claude-sonnet-8-6'], resolved: { 'claude-sonnet-8-6': entry }, evidenceOf: () => 'allowed', source: 's', identityChecked: false, nowMs: NOW };
  const custom = claudeAccess({ ...common, ttlMs: 2 * HOUR }).models[0];
  assert.equal(custom.ttlMs, 2 * HOUR);
  assert.equal(custom.expiresAt, iso(NOW + HOUR));
  const standard = claudeAccess(common).models[0];
  assert.equal(standard.ttlMs, DEFAULT_ENTITLEMENT_TTL_MS);
  assert.equal(standard.expiresAt, iso(NOW - HOUR + DEFAULT_ENTITLEMENT_TTL_MS));
});

async function claudeRows(t, overrides = {}) {
  const aaModels = await fixture('aa-real-shape.json');
  const home = await scratch(t);
  await seedWorld(home, { claude: ['claude-haiku-8-4'], codex: ['gpt-fx-b'], aaModels });
  const service = createConversationService({ homeDir: home, now: () => NOW, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {},
    readClaudeModels: () => ({ status: 'documented', models: [{ id: 'claude-haiku-8-4' }] }), ...overrides });
  const result = await buildDefaultPreset({ service, homeDir: home, now: () => NOW, env: {}, userHome: home, independentSnapshots: [], officialSnapshots: [] });
  return result.access.find((provider) => provider.providerId === 'claude').models[0];
}

test('effective TTL through the service: deps.claudeEntitlementTtlMs is the ttlMs and expiresAt basis of every Claude row; the default is unchanged without it', async (t) => {
  const custom = await claudeRows(t, { claudeEntitlementTtlMs: 2 * HOUR });
  assert.equal(custom.ttlMs, 2 * HOUR);
  assert.equal(custom.expiresAt, iso(Date.parse(custom.observedAt) + 2 * HOUR));
  assert.equal(custom.validity, 'fresh', 'the entitlement was probed one hour ago, inside the two hour TTL');
  const shortLived = await claudeRows(t, { claudeEntitlementTtlMs: HOUR / 2 });
  assert.equal(shortLived.ttlMs, HOUR / 2);
  assert.equal(shortLived.validity, 'expired', 'the same TTL that is reported decides freshness');
  const standard = await claudeRows(t);
  assert.equal(standard.ttlMs, DEFAULT_ENTITLEMENT_TTL_MS);
  assert.equal(standard.expiresAt, iso(Date.parse(standard.observedAt) + DEFAULT_ENTITLEMENT_TTL_MS));
});

// ---------- team route / bootstrap are unchanged without an evidence policy ----------

test('without evidencePolicy the formation is the previous one; with a policy that approves everything the same seats come out (ranking untouched)', () => {
  const roleCatalog = loadProjectRoleCatalog({ projectRoot: null });
  const scored = (adapterId, modelId, score) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: score, codingIndex: score + 30, gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1 });
  const models = [scored('codex', 'alpha-1', 50), scored('codex', 'alpha-2', 50), scored('claude', 'beta-1', 49), scored('claude', 'beta-2', 49)];
  const base = { models, eligibility: { codex: { ok: true }, claude: { ok: true } }, roleCatalog, teamProviders: ['codex', 'claude'],
    providerCapacity: { codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } } };
  const plain = buildDefaultTeamBootstrap(base);
  assert.ok(plain.team.length > 0);
  for (const seat of plain.team) assert.ok(!('evidence' in seat), `${seat.role} carries no verdict without a policy`);
  for (const held of plain.withheld) assert.ok(!('evidence' in held));
  const approving = buildDefaultTeamBootstrap({ ...base, evidencePolicy: () => ({ tier: 'recommended', confidence: 'low', sources: [] }) });
  const key = (seat) => [seat.role, seat.provider, seat.modelId];
  assert.deepEqual(approving.team.map(key), plain.team.map(key));
  const rejecting = buildDefaultTeamBootstrap({ ...base, evidencePolicy: () => ({ tier: 'provisional', confidence: null, sources: [] }) });
  assert.deepEqual(rejecting.withheld.map((held) => [held.role, held.provider, held.modelId]), plain.team.map(key), 'a rejecting policy withholds exactly the seats the selector chose: it never reranks');
});

// ---------- item 5 (superseded: the mapping now lives in native-agent-map.js and is wired into the launch verdict) ----------

test('mapSeatsToNativeAgents (re-exported from default-preset) needs the parsed agent files: a bare name set is not enough to claim a launch path', () => {
  const roleCatalog = loadProjectRoleCatalog({ projectRoot: null });
  const seats = [{ role: 'Builder', provider: 'claude', modelId: 'claude-sonnet-5-5' }, { role: 'Reviewer', provider: 'claude', modelId: 'claude-opus-5-5' }];
  const mapped = mapSeatsToNativeAgents({ seats, userAgents: new Set(['team-builder']), roleCatalog });
  assert.deepEqual(mapped.map((entry) => [entry.role, entry.launchable, entry.reasonCode]), [['Builder', false, 'agent_not_installed'], ['Reviewer', false, 'no_native_agent']]);
  assert.ok(mapped.every((entry) => entry.source === null));
});
