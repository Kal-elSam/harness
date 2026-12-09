// Official Team Readiness T10 (slice 8 minimum) and T11 (slice 11 minimum), plus the scoring carry-over of T7.
//
// T10: every candidate of `kairo team default --json` shows four computed dimensions (published, discovered, entitled, eligible);
// `billing` and `generation` are execution gates of kairo.eligibility/v1; a role whose required capability no signal measures is
// labelled evidence_insufficient.
// T11: signals attach only to the configuration they measured (adapter::model::effort); efforts no signal measured are `unmeasured`,
// never interpolated; the cost signal is an API price, information only; roles without an aptitude probe are `no_owned_aptitude`;
// the context window is a role minimum where the role declares one; the AA free fields are fed as evidence with no weight.
// Carry-over: the scoring match (matchArtificialAnalysisScore) uses the T7 alias resolver, so it never attaches a row the resolver rejects.
// Offline: scratch HOME fixtures only (test/helpers/official-team-world.js); no process, no network, no inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aa, runDefault } from './helpers/official-team-world.js';
import { EXECUTION_GATES, executionEligibility } from '../src/global/intelligence/eligibility-view.js';
import { matchArtificialAnalysisScore, scoreAvailableModels } from '../src/global/intelligence/model-intelligence.js';
import { EXTERNAL_NAME_SOURCES, resolveExternalModelName } from '../src/global/intelligence/aa-identity.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { ingestArtificialAnalysisEvidence } from '../src/global/intelligence/model-capability-registry-sources.js';
import { classifyRoleEvidence } from '../src/global/team/default-evidence.js';
import { buildDefaultTeamBootstrap } from '../src/global/team/default-team-bootstrap.js';
import { currentRegistry } from '../src/global/intelligence/role-registry.js';

const NINE = ['Technical Lead', 'Explorer', 'Builder', 'Documenter', 'Quality Lead', 'Test Repro Runner', 'Reviewer', 'Security Reviewer', 'Deliverer'];
const DIMENSIONS = ['published', 'discovered', 'entitled', 'eligible'];

// Claude Opus 8.2 is on the stored published pages with efforts and a context window; Codex rows carry their declared efforts.
const PUBLISHED = {
  entries: [{ id: 'claude-opus-8-2', displayName: 'Claude Opus 8.2', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', contextWindow: 1000000 }],
  lifecycle: []
};
const WORLD = {
  claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
  codex: [{ id: 'gpt-c1', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', contextWindow: 400000 }, 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: PUBLISHED
};

const candidate = (out, provider, modelId) => out.candidates.find((row) => row.provider === provider && row.modelId === modelId);

// ---------- T10 ----------

test('T10: billing and generation are execution gates of kairo.eligibility/v1 (additive), evaluated like every other gate', () => {
  for (const gate of ['access', 'identity', 'containment', 'providerContract', 'band', 'quota', 'billing', 'generation']) assert.ok(EXECUTION_GATES.includes(gate), gate);
  const all = Object.fromEntries(EXECUTION_GATES.map((name) => [name, { ok: true }]));
  assert.equal(executionEligibility(all).eligible, true);
  const billed = executionEligibility({ ...all, billing: { ok: false, code: 'billing_blocked', detail: 'credit family' } });
  assert.equal(billed.eligible, false);
  assert.deepEqual(billed.reasons, [{ code: 'billing_blocked', detail: 'credit family' }]);
  assert.equal(executionEligibility({ ...all, generation: { ok: false, code: 'generation_superseded' } }).eligible, false);
  const { billing, ...withoutBilling } = all;
  assert.equal(billing.ok, true);
  assert.deepEqual(executionEligibility(withoutBilling).unevaluated, ['billing'], 'an unevaluated billing gate is reported, never passed');
});

test('T10: every candidate and every seat of kairo team default --json shows the four computed dimensions', async (t) => {
  const out = await runDefault(t, WORLD);
  assert.ok(Array.isArray(out.candidates), 'a candidates section lists every discovered model');
  assert.deepEqual(out.candidates.map((row) => `${row.provider}::${row.modelId}`).sort(),
    ['claude::claude-haiku-8-1', 'claude::claude-opus-8-2', 'claude::claude-sonnet-8-3', 'codex::gpt-c1', 'codex::gpt-c2', 'codex::gpt-c3']);
  for (const row of out.candidates) {
    assert.deepEqual(Object.keys(row.dimensions), DIMENSIONS, `${row.modelId}`);
    for (const name of ['published', 'discovered', 'entitled']) assert.ok([true, false, null].includes(row.dimensions[name].state), `${row.modelId} ${name}`);
    assert.equal(row.dimensions.discovered.state, true, `${row.modelId} was discovered`);
    assert.equal(row.dimensions.eligible.schema, 'kairo.eligibility/v1');
    assert.deepEqual(Object.keys(row.dimensions.eligible.gates), [...EXECUTION_GATES]);
  }
  // Published: the stored Anthropic pages list Opus 8.2 and not Haiku 8.1; Codex has no published source in this phase.
  assert.equal(candidate(out, 'claude', 'claude-opus-8-2').dimensions.published.state, true);
  assert.equal(candidate(out, 'claude', 'claude-haiku-8-1').dimensions.published.state, false);
  assert.equal(candidate(out, 'codex', 'gpt-c1').dimensions.published.state, null);
  assert.ok(candidate(out, 'codex', 'gpt-c1').dimensions.published.reason, 'an unknown published state says why');
  // Entitled: fresh allowed access evidence. Eligible: three-valued; containment is never evaluated by a read, so never a pass.
  for (const row of out.candidates) {
    assert.equal(row.dimensions.entitled.state, true, `${row.modelId} is entitled in this world`);
    assert.equal(row.dimensions.eligible.gates.billing.ok, true, `${row.modelId} billing gate evaluated`);
    assert.equal(row.dimensions.eligible.gates.generation.ok, true, `${row.modelId} generation gate evaluated`);
    assert.equal(row.dimensions.eligible.gates.containment.ok, null);
    assert.notEqual(row.dimensions.eligible.eligible, true, 'an unevaluated gate is never a pass');
  }
  for (const seat of out.seats.filter((entry) => entry.available)) {
    assert.deepEqual(Object.keys(seat.dimensions), DIMENSIONS, seat.role);
  }
});

test('T10: a superseded candidate fails the generation gate of its eligible dimension', async (t) => {
  const out = await runDefault(t, {
    claude: ['claude-haiku-8-1', 'claude-opus-8-2'], codex: ['gpt-5.6-luna', 'gpt-6-luna', 'gpt-c1'],
    aaModels: [aa('claude-haiku-8-1', 70), aa('claude-opus-8-2', 69), aa('gpt-5.6-luna', 66), aa('gpt-6-luna', 66), aa('gpt-c1', 60)]
  });
  const old = candidate(out, 'codex', 'gpt-5.6-luna').dimensions.eligible;
  assert.equal(old.gates.generation.ok, false);
  assert.equal(old.gates.generation.code, 'generation_superseded');
  assert.equal(old.eligible, false);
  assert.equal(candidate(out, 'codex', 'gpt-6-luna').dimensions.eligible.gates.generation.ok, true);
});

test('T10: per role, evidence_insufficient names the required capabilities no signal measures', async (t) => {
  const out = await runDefault(t, WORLD);
  const byRole = Object.fromEntries(out.seats.map((seat) => [seat.role, seat.roleEvidence]));
  assert.deepEqual(Object.keys(byRole).sort(), [...NINE].sort());
  // The fixture rows carry no instruction-following and no response-time measurement: Documenter and Deliverer cannot be backed.
  assert.equal(byRole.Documenter.status, 'evidence_insufficient');
  assert.deepEqual(byRole.Documenter.unmeasuredCapabilities, ['instructionFollowing', 'responseTime']);
  assert.equal(byRole.Deliverer.status, 'evidence_insufficient');
  // Terminal-Bench measures terminal execution: the Builder's required capabilities are all measured.
  assert.equal(byRole.Builder.status, 'measured');
  assert.deepEqual(byRole.Builder.unmeasuredCapabilities, []);
  // Without Terminal-Bench nothing measures terminal execution: the Builder is evidence_insufficient, never seated as recommended.
  const bare = await runDefault(t, WORLD, { terminalBench: false });
  const builder = bare.seats.find((seat) => seat.role === 'Builder');
  assert.equal(builder.roleEvidence.status, 'evidence_insufficient');
  assert.deepEqual(builder.roleEvidence.unmeasuredCapabilities, ['terminalExecution']);
  assert.notEqual(builder.tier, 'recommended');
});

// ---------- T11 ----------

test('T11: each candidate lists one configuration per listed effort; a signal attaches only to the configuration it measured', async (t) => {
  const out = await runDefault(t, WORLD);
  const c1 = candidate(out, 'codex', 'gpt-c1');
  assert.deepEqual(c1.configurations.map((row) => row.configurationKey),
    ['codex::gpt-c1', 'codex::gpt-c1::low', 'codex::gpt-c1::medium', 'codex::gpt-c1::high']);
  const byKey = Object.fromEntries(c1.configurations.map((row) => [row.configurationKey, row]));
  // The AA row names no effort: it measured the effort-unspecified configuration only.
  assert.ok(byKey['codex::gpt-c1'].signals.some((signal) => signal.source === 'artificial-analysis-free'));
  assert.equal(byKey['codex::gpt-c1'].label, 'measured');
  // No signal measured low, medium or high: unmeasured, with no signal borrowed from another effort.
  for (const effort of ['low', 'medium', 'high']) {
    assert.equal(byKey[`codex::gpt-c1::${effort}`].label, 'unmeasured', effort);
    assert.deepEqual(byKey[`codex::gpt-c1::${effort}`].signals, [], effort);
  }
  // Terminal-Bench was measured at effort max, which gpt-c1 does not list: kept, named with its effort, never moved to a listed one.
  assert.deepEqual(c1.signalsOutsideListedEfforts.map((signal) => [signal.source, signal.effort, signal.reason]), [['tbench-leaderboard', 'max', 'effort_not_listed']]);
  // Opus 8.2 lists max: its Terminal-Bench row attaches to claude::claude-opus-8-2::max.
  const opus = Object.fromEntries(candidate(out, 'claude', 'claude-opus-8-2').configurations.map((row) => [row.configurationKey, row]));
  assert.equal(opus['claude::claude-opus-8-2::max'].label, 'measured');
  assert.deepEqual(opus['claude::claude-opus-8-2::max'].signals.map((signal) => signal.source), ['tbench-leaderboard']);
  assert.equal(opus['claude::claude-opus-8-2::low'].label, 'unmeasured');
  // A model with no declared efforts has the single effort-unspecified configuration.
  assert.deepEqual(candidate(out, 'codex', 'gpt-c2').configurations.map((row) => row.configurationKey), ['codex::gpt-c2']);
  // Every seat names the configurations whose signals ranked it.
  for (const seat of out.seats.filter((entry) => entry.available)) {
    assert.ok(seat.measuredConfigurations.length > 0, seat.role);
    for (const key of seat.measuredConfigurations) assert.ok(key.startsWith(`${seat.provider}::${seat.modelId}`), `${seat.role}: ${key}`);
  }
});

test('T11: the cost signal is the configuration\'s own API price, information only, never a subscription consumption', async (t) => {
  const out = await runDefault(t, WORLD);
  const row = candidate(out, 'codex', 'gpt-c1').configurations.find((entry) => entry.configurationKey === 'codex::gpt-c1');
  assert.equal(row.costSignal.kind, 'api_price');
  assert.equal(row.costSignal.use, 'information_only');
  assert.deepEqual([row.costSignal.inputPerMTok, row.costSignal.outputPerMTok], [1, 1]);
  const low = candidate(out, 'codex', 'gpt-c1').configurations.find((entry) => entry.configurationKey === 'codex::gpt-c1::low');
  assert.equal(low.costSignal, null, 'no cost is interpolated for an unmeasured effort');
});

test('T11: roles without an aptitude probe are labelled no_owned_aptitude; the context window is shown per candidate', async (t) => {
  const out = await runDefault(t, WORLD);
  const label = Object.fromEntries(out.seats.map((seat) => [seat.role, seat.aptitude.label]));
  for (const role of ['Documenter', 'Security Reviewer', 'Deliverer']) assert.equal(label[role], 'no_owned_aptitude', role);
  for (const role of ['Builder', 'Reviewer', 'Explorer']) assert.equal(label[role], 'aptitude_not_evaluated', role);
  assert.equal(candidate(out, 'codex', 'gpt-c1').contextWindow.value, 400000);
  assert.equal(candidate(out, 'claude', 'claude-opus-8-2').contextWindow.value, 1000000);
  assert.equal(candidate(out, 'codex', 'gpt-c2').contextWindow.value, null);
  assert.equal(candidate(out, 'codex', 'gpt-c2').contextWindow.label, 'unmeasured');
  // No official role declares a context minimum today: the gate says so instead of passing silently.
  for (const seat of out.seats) assert.equal(seat.contextMinimum, null, seat.role);
  // C7: the AA provenance reports per-field coverage (a free-tier field the rows lack is not provided, never imputed); LMArena has no weight.
  assert.equal(out.capabilityEvidence.artificialAnalysis.coverage.codingIndex.status, 'provided');
  assert.ok(out.capabilityEvidence.artificialAnalysis.notProvided.includes('engineering'), 'the fixture rows carry no domain index');
  assert.equal(out.capabilityEvidence.lmarena.weight, null);
});

test('T11: a role that declares a context minimum never seats a model below it or with an unknown window', () => {
  const base = currentRegistry();
  const registry = { ...base, Builder: { ...base.Builder, contextWindowMin: 500000 } };
  const model = (adapterId, modelId, score, contextWindow) => ({ adapterId, modelId, displayName: modelId, slug: modelId, name: modelId, evidenceStatus: 'scored',
    accessMode: 'automatic', entitlement: 'allowed', intelligenceIndex: score, codingIndex: score, agenticIndex: score, priceInputPerMTok: 1, priceOutputPerMTok: 1,
    terminalBenchHard: score / 100, ...(contextWindow ? { contextWindow } : {}) });
  // One provider, one lineage: the large-window model, a 200k model and a model with no declared window.
  const models = [model('claude', 'claude-sonnet-8-5', 95, 1000000), model('claude', 'claude-sonnet-8-3', 60, 200000), model('claude', 'claude-sonnet-8-4', 62, null)];
  const seatOf = (result) => result.team.find((seat) => seat.role === 'Builder') ?? result.withheld.find((seat) => seat.role === 'Builder');
  const unrestricted = buildDefaultTeamBootstrap({ models, eligibility: { claude: { ok: true } }, teamProviders: ['claude'], roleCatalog: { registry: base } });
  assert.notEqual(seatOf(unrestricted)?.modelId, 'claude-sonnet-8-5', 'without a declared minimum another model holds the Builder seat (the fixture discriminates)');
  const built = buildDefaultTeamBootstrap({ models, eligibility: { claude: { ok: true } }, teamProviders: ['claude'], roleCatalog: { registry } });
  assert.ok(seatOf(built), JSON.stringify(built.team));
  assert.equal(seatOf(built).modelId, 'claude-sonnet-8-5', 'only the model meeting the declared minimum may hold the Builder seat');
  // The other roles declare no minimum: the models below the Builder minimum still hold their seats.
  assert.ok(built.team.some((seat) => seat.modelId !== 'claude-sonnet-8-5'), JSON.stringify(built.team));
});

test('T11: the AA free fields are fed as evidence with no weight; a domain index never counts as coding', () => {
  const registry = createCapabilityRegistry();
  const row = { slug: 'gpt-c1', name: 'gpt-c1', intelligenceIndex: 60, codingIndex: null, ttftSeconds: 0.8, timeToFirstAnswerTokenSeconds: 2.5,
    priceCacheHitPerMTok: 0.1, priceCacheWritePerMTok: 1.25, intelligenceIndexVersion: '4', releaseDate: '2026-10-01',
    domainIndices: { engineering: 71, legal: 40, financeAndAccounting: null, strategyAndOps: null, healthcareAndMedical: null, economics: null } };
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: 'codex', models: [{ id: 'gpt-c1' }] }], [row], { fetchedAt: '2026-11-21T00:00:00Z' });
  const rows = registry.getEvidence('codex:gpt-c1');
  const metrics = new Set(rows.map((entry) => entry.metric));
  for (const metric of ['ttftSeconds', 'timeToFirstAnswerTokenSeconds', 'priceCacheHitPerMTok', 'priceCacheWritePerMTok', 'domainIndex:engineering', 'domainIndex:legal']) {
    assert.ok(metrics.has(metric), metric);
  }
  assert.equal(metrics.has('domainIndex:financeAndAccounting'), false, 'a field the row does not carry is never a fabricated zero');
  const verdict = classifyRoleEvidence({ capabilities: { required: ['coding'], optional: [] }, rows });
  assert.equal(verdict.tier, 'provisional', 'the engineering domain index is not a coding measurement');
  assert.deepEqual(verdict.missing, ['coding']);
});

// ---------- carry-over: the scoring match uses the T7 resolver ----------

test('carry-over: the scoring match never attaches an AA row the T7 resolver rejects', () => {
  const catalogs = [{ adapterId: 'codex', models: [{ id: 'gpt-6-luna' }] }, { adapterId: 'claude', models: [{ id: 'claude-haiku-4-5' }, { id: 'claude-haiku-4-5-20251001' }] }];
  const permuted = { slug: 'luna-6-gpt', name: 'Luna 6 GPT', intelligenceIndex: 50 };
  const effortRow = { slug: 'gpt-6-luna-high', name: 'GPT-6 Luna (high)', intelligenceIndex: 61 };
  const haiku = { slug: 'claude-4-5-haiku', name: 'Claude 4.5 Haiku', intelligenceIndex: 40 };
  for (const row of [permuted, effortRow]) {
    const resolved = resolveExternalModelName({ source: EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS, name: row.slug, catalogIds: ['gpt-6-luna'] });
    assert.ok(!resolved.matched || resolved.effort !== null, `${row.slug} is not the effort-unspecified gpt-6-luna for the resolver`);
    assert.equal(matchArtificialAnalysisScore('gpt-6-luna', [row]), null, `${row.slug} never scores the effort-unspecified model`);
  }
  // Permuted and effort rows never score: only the Haiku rows attach. The alias table names the dated Haiku release; the undated
  // S28 automatic candidate keeps the row because it is the same physical model as that snapshot (L8 alias equivalence; these
  // catalogs carry no published map, so the documented list relation is used and marked fallback).
  const scored = scoreAvailableModels(catalogs, [permuted, effortRow, haiku]);
  assert.deepEqual(scored.map((row) => row.modelId).sort(), ['claude-haiku-4-5', 'claude-haiku-4-5-20251001']);
  for (const row of scored) assert.equal(row.slug, 'claude-4-5-haiku');
  assert.deepEqual(scored.find((row) => row.modelId === 'claude-haiku-4-5').aliasEquivalence,
    { alias: 'claude-haiku-4-5', snapshot: 'claude-haiku-4-5-20251001', source: 'documented-claude-models', fallback: true });
  assert.deepEqual(resolveExternalModelName({ source: EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS, name: 'claude-4-5-haiku', catalogIds: ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'] }).modelId,
    'claude-haiku-4-5-20251001', 'the resolver itself is unchanged');
});

test('carry-over: a catalog id ending in an effort word still matches its own AA row (whole name first)', () => {
  const resolved = resolveExternalModelName({ source: EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS, name: 'gpt-5-1-codex-max', catalogIds: ['gpt-5.1-codex-max', 'gpt-5.1-codex'] });
  assert.deepEqual(resolved, { matched: true, source: 'artificial-analysis', name: 'gpt-5-1-codex-max', modelId: 'gpt-5.1-codex-max', effort: null });
  const row = { slug: 'gpt-5-1-codex-max', name: 'GPT-5.1 Codex Max', intelligenceIndex: 66 };
  assert.equal(matchArtificialAnalysisScore('gpt-5.1-codex-max', [row]), row);
  assert.equal(matchArtificialAnalysisScore('gpt-5.1-codex', [row], ['gpt-5.1-codex-max', 'gpt-5.1-codex']), null, 'the Max row is not the effort-unspecified gpt-5.1-codex');
});

// ---------- Reviewer independence is never declared without an independent Reviewer ----------

test('review independence is satisfied only with a Reviewer seated on a provider other than the Builder\'s', async (t) => {
  // L8: with one model per provider the Reviewer is now seated first among the equal-criticality review roles (owner tie-break), so the
  // unseated case needs a world with no independent provider at all.
  const single = await runDefault(t, { claude: ['claude-haiku-8-1'], codex: [], aaModels: [aa('claude-haiku-8-1', 80)] });
  assert.equal(single.reviewIndependence.satisfied, false);
  assert.equal(single.reviewIndependence.reasonCode, 'reviewer_unseated');
  const small = await runDefault(t, { claude: ['claude-haiku-8-1'], codex: ['gpt-c1'], aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 60)] });
  assert.equal(small.reviewIndependence.satisfied, true);
  const full = await runDefault(t, WORLD);
  const builder = full.seats.find((seat) => seat.role === 'Builder');
  const reviewer = full.seats.find((seat) => seat.role === 'Reviewer');
  assert.ok(reviewer.available && builder.available);
  assert.equal(full.reviewIndependence.satisfied, true);
  assert.deepEqual([full.reviewIndependence.builderProvider, full.reviewIndependence.reviewerProvider], [builder.provider, reviewer.provider]);
});
