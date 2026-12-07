// Official Team Readiness, Unit A (S15, T17): the evaluation universe of the shared selector, metric comparability and the diagnostics of
// an unseated role. Owner, verbatim: "Corregir la contaminación del universo de evaluación por modelos excluidos generacionalmente."
// "Corregir la supresión global del fallback de razonamiento causada por los dos modelos reemplazados con GPQA." "Preservar la
// comparabilidad entre métricas. No tratar GPQA e Intelligence Index como equivalentes." "Evitar que generaciones excluidas alteren
// indebidamente los cálculos de cobertura, escasez de evidencia y bandas competitivas." "Corregir los diagnósticos que confunden falta
// de evidencia con indisponibilidad o falta de independencia."
// The fixtures mirror the cached data of 2026-11-26: the superseded rows carry GPQA (and the other component signals current rows
// lack), while the current rows carry only the Artificial Analysis Intelligence Index and Terminal-Bench. Offline: no network, no
// inference, scratch HOME only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAiTeam, buildEfficientTeam, explainUnseatedRoles } from '../src/global/intelligence/model-intelligence.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { computeRoleEvaluations } from '../src/global/intelligence/capability-scoring.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { resolveLineage } from '../src/global/intelligence/model-candidate-catalog.js';
import { OFFICIAL_SEAT_ROLES } from '../src/global/team/native-agent-map.js';
import { aa, runDefault } from './helpers/official-team-world.js';

// ---------- selector level (buildAiTeam, buildEfficientTeam) ----------

const ELIGIBLE = { claude: { ok: true }, codex: { ok: true } };
const PROVIDERS = ['claude', 'codex'];
const NINE = Object.fromEntries(OFFICIAL_SEAT_ROLES.map((role) => [role, ROLE_REGISTRY[role].capabilities]));

/** A pool row carrying only the fields given: no composite or component index is invented. `price` is [input, output] per MTok. */
const row = (adapterId, modelId, price, fields = {}) => {
  const lineage = resolveLineage(modelId);
  return { adapterId, modelId, displayName: modelId, priceInputPerMTok: price[0], priceOutputPerMTok: price[1], accessMode: 'automatic', entitlement: 'allowed',
    lineageKey: lineage?.lineageKey ?? null, generation: lineage?.generation ?? null, ...fields };
};
const deprecated = { publishedLifecycle: { state: 'deprecated', source: 'fixture published pages', replacement: null } };

// Current rows: AA Intelligence Index, Terminal-Bench and end-to-end time only (no GPQA, no coding, agentic or instruction index).
const CURRENT = [
  row('claude', 'claude-opus-9-5', [4, 20], { intelligenceIndex: 59.1, terminalBenchV4: 0.658, endToEndSeconds: 734 }),
  row('claude', 'claude-sonnet-9-5', [2, 10], { intelligenceIndex: 54.7, terminalBenchV4: 0.639, endToEndSeconds: 432 }),
  row('claude', 'claude-haiku-9-5', [0.1, 0.5], { intelligenceIndex: 36.5, terminalBenchV4: 0.4, endToEndSeconds: 323 }),
  row('codex', 'gpt-9.2-astra', [8, 40], { intelligenceIndex: 62.2, endToEndSeconds: 346 }),
  row('codex', 'gpt-9.2-sol', [2, 10], { intelligenceIndex: 57.3, endToEndSeconds: 292 }),
  row('codex', 'gpt-9.1-terra', [1, 5], { intelligenceIndex: 51.4, terminalBenchV4: 0.533, endToEndSeconds: 430 }),
  row('codex', 'gpt-9-luna', [0.1, 0.5], { intelligenceIndex: 27.9, terminalBenchV4: 0.152, endToEndSeconds: 83 })
];
// Superseded rows (published deprecated): GPQA on two of them, which formed the only reasoning component cohort; one also carries an
// agentic and a coding component, which no current row has. Their prices stay inside the current price range (price bands are not in
// this unit's scope).
const SUPERSEDED = [
  row('codex', 'gpt-9-astra', [8, 40], { intelligenceIndex: 56.9, gpqa: 0.96, terminalBenchV4: 0.603, agenticIndex: 70, liveCodeBench: 0.8, ...deprecated }),
  row('codex', 'gpt-8.6-sol', [2, 10], { gpqa: 0.946, terminalBenchV4: 0.373, ...deprecated }),
  row('claude', 'claude-opus-9', [4, 20], { intelligenceIndex: 44.2, terminalBenchV4: 0.523, ifBench: 0.7, ...deprecated })
];

const BUILDERS = {
  quality: (models, options = {}) => buildAiTeam(models, ELIGIBLE, null, NINE, { teamProviders: PROVIDERS, generationInventory: models, ...options }),
  efficient: (models, options = {}) => buildEfficientTeam(models, ELIGIBLE, null, { roleCapabilities: NINE, teamProviders: PROVIDERS, generationInventory: models, ...options })
};

/** What a current model sees of a team: seats, failure codes, reasons and every evaluated row's scores (generation fields aside). */
const projection = (team) => team.map((entry) => ({
  role: entry.role, model: entry.primary?.modelId ?? null, available: entry.primary?.available ?? null, failureCode: entry.failureCode ?? null,
  reason: entry.reason ?? null, decisionType: entry.decisionEvidence?.decisionType ?? null, weights: entry.decisionEvidence?.weights ?? null,
  evaluated: (entry.selection?.evaluated ?? []).map(({ modelId, value, gapValue, inBand, blockedBy }) => ({ modelId, value, gapValue, inBand, blockedBy }))
}));

for (const [mode, build] of Object.entries(BUILDERS)) {
  test(`${mode}: superseded rows never change the scores, coverage, fallbacks or bands of current models`, () => {
    const current = projection(build(CURRENT));
    const withSuperseded = build([...CURRENT, ...SUPERSEDED]);
    assert.deepEqual(projection(withSuperseded), current);
    // The superseded rows stay listed as excluded, gate `generation` failed.
    const excluded = (withSuperseded.generationExclusions ?? []).map((record) => record.modelId).sort();
    assert.deepEqual(excluded, ['claude-opus-9', 'gpt-8.6-sol', 'gpt-9-astra']);
  });

  test(`${mode}: the reasoning fallback is decided over the eligible universe: current models rank on the Intelligence Index`, () => {
    const team = build([...CURRENT, ...SUPERSEDED]);
    const explorer = team.find((entry) => entry.role === 'Explorer');
    assert.ok(explorer, 'Explorer has an entry: reasoning is measured for current models');
    assert.equal(explorer.primary?.available, true);
    assert.ok(explorer.selection.evaluated.length >= 5, JSON.stringify(explorer.selection.evaluated));
    // The seat records which metric its reasoning signal came from.
    assert.deepEqual(explorer.decisionEvidence.signalSources, { reasoning: { basis: 'composite', metrics: ['intelligenceIndex'] } });
  });
}

test('selector: a review role with no measured evidence is reported as missing evidence, never as reviewer independence', () => {
  // Terminal-Bench only: the Builder is measured; nothing measures reasoning or coding for the review roles.
  const models = [row('claude', 'claude-opus-9-5', [4, 20], { terminalBenchV4: 0.658 }), row('codex', 'gpt-9.1-terra', [1, 5], { terminalBenchV4: 0.533 })];
  const team = buildAiTeam(models, ELIGIBLE, null, { Builder: NINE.Builder, Reviewer: NINE.Reviewer }, { teamProviders: PROVIDERS });
  const reviewer = team.find((entry) => entry.role === 'Reviewer');
  assert.equal(reviewer.primary, null);
  assert.equal(reviewer.failureCode, 'unmeasured');
  assert.match(reviewer.reason, /no candidate has usable evidence for Reviewer/i);
  assert.match(reviewer.reason, /reasoning, coding/);
  assert.equal(team.unseatedCauses.Reviewer.code, 'unmeasured');
  assert.deepEqual(team.unseatedCauses.Reviewer.unmeasuredCapabilities, ['reasoning', 'coding']);
});

test('selector: without a generation inventory nothing is excluded and the superseded rows keep suppressing the fallback as before', () => {
  // Previous behavior pinned: the universe is the whole scored list when no generation policy exists.
  const team = buildAiTeam([...CURRENT, ...SUPERSEDED], ELIGIBLE, null, NINE, { teamProviders: PROVIDERS });
  const explorer = team.find((entry) => entry.role === 'Explorer');
  assert.deepEqual(explorer.selection.evaluated.map((row) => row.modelId).sort(), ['gpt-8.6-sol', 'gpt-9-astra']);
  assert.equal(team.generationExclusions, undefined);
});

test('selector: evidence_insufficient when some candidate measures a capability but none forms a comparable evaluation', () => {
  // One of two available candidates has the Intelligence Index: no cohort of two, so no evaluation; coding is measured by nobody.
  const models = [row('claude', 'claude-opus-9-5', [4, 20], { terminalBenchV4: 0.658 }), row('codex', 'gpt-9.1-terra', [1, 5], { intelligenceIndex: 51.4, terminalBenchV4: 0.533 })];
  const team = buildAiTeam(models, ELIGIBLE, null, { Builder: NINE.Builder, Reviewer: NINE.Reviewer }, { teamProviders: PROVIDERS });
  const reviewer = team.find((entry) => entry.role === 'Reviewer');
  assert.equal(reviewer.primary, null);
  assert.equal(reviewer.failureCode, 'evidence_insufficient');
  assert.deepEqual(team.unseatedCauses.Reviewer.unmeasuredCapabilities, ['coding']);
  assert.match(reviewer.reason, /no available candidate forms a comparable evaluation of reasoning, coding; unmeasured: coding/);
});

test('selector: no_candidate_available names the gates that left no candidate, and explainUnseatedRoles returns the same causes', () => {
  const unreachable = { claude: { ok: false, reason: 'quota exhausted' }, codex: { ok: true } };
  const models = [row('claude', 'claude-opus-9-5', [4, 20], { intelligenceIndex: 59, terminalBenchV4: 0.658 }), row('codex', 'gpt-9-astra', [8, 40], { intelligenceIndex: 56.9, ...deprecated })];
  const options = { teamProviders: PROVIDERS, generationInventory: models };
  const team = buildAiTeam(models, unreachable, null, { Reviewer: NINE.Reviewer }, options);
  const cause = team.unseatedCauses.Reviewer;
  assert.equal(cause.code, 'no_candidate_available');
  assert.deepEqual(cause.gates.access, ['claude::claude-opus-9-5']);
  assert.deepEqual(cause.gates.generation, ['codex::gpt-9-astra']);
  assert.match(cause.reason, /access: claude::claude-opus-9-5; generation: codex::gpt-9-astra/);
  assert.deepEqual(explainUnseatedRoles(models, unreachable, null, { Reviewer: NINE.Reviewer }, options), team.unseatedCauses);
});

test('selector: a review role whose only qualifying candidates are on the Builder provider keeps reviewer_independence', () => {
  const models = [row('claude', 'claude-opus-9-5', [4, 20], { intelligenceIndex: 80, codingIndex: 80, terminalBenchV4: 0.8, agenticIndex: 80 }),
    row('codex', 'gpt-9-luna', [0.1, 0.5], { intelligenceIndex: 20, codingIndex: 20 })];
  const team = buildAiTeam(models, ELIGIBLE, null, { Builder: NINE.Builder, Reviewer: NINE.Reviewer }, { teamProviders: PROVIDERS });
  const reviewer = team.find((entry) => entry.role === 'Reviewer');
  assert.equal(team.find((entry) => entry.role === 'Builder').primary.adapterId, 'claude');
  assert.equal(reviewer.failureCode, 'reviewer_independence');
  assert.equal(team.unseatedCauses.Reviewer.code, 'reviewer_independence');
  assert.deepEqual(team.unseatedCauses.Reviewer.builderProviders, ['claude']);
});

// ---------- scoring API (capability-scoring.js) ----------

function evidence(registry, model, metric, value) {
  const id = registry.registerIdentity(model.adapterId, model.modelId, null);
  registry.addEvidence(id, { metric, value, source: 'test-source', benchmarkVersion: null, date: '2026-01-01', verified: false });
}

test('scoring: a reasoning signal records its metric, and GPQA and the Intelligence Index are never compared on one scale', () => {
  const [a, b, c] = [{ adapterId: 'claude', modelId: 'a' }, { adapterId: 'codex', modelId: 'b' }, { adapterId: 'codex', modelId: 'c' }];
  // Universe with composites only: every model ranks on the Intelligence Index, and says so.
  const composite = createCapabilityRegistry();
  for (const [model, value] of [[a, 60], [b, 50]]) { evidence(composite, model, 'intelligenceIndex', value); evidence(composite, model, 'terminalBenchV4', value); }
  const byComposite = computeRoleEvaluations(composite, [a, b], 'Explorer', ['reasoning', 'terminalExecution']);
  assert.deepEqual(byComposite.get('claude::a').signalSources.reasoning, { basis: 'composite', metrics: ['intelligenceIndex'] });
  assert.equal(byComposite.get('claude::a').metricNotComparable, undefined);
  // Universe with a GPQA cohort: a model holding only the Intelligence Index is not placed on the GPQA scale; it is reported not comparable.
  const mixed = createCapabilityRegistry();
  evidence(mixed, a, 'gpqa', 0.9); evidence(mixed, b, 'gpqa', 0.7); evidence(mixed, c, 'intelligenceIndex', 99);
  for (const model of [a, b, c]) evidence(mixed, model, 'terminalBenchV4', 50);
  const evaluations = computeRoleEvaluations(mixed, [a, b, c], 'Explorer', ['reasoning', 'terminalExecution']);
  assert.deepEqual(evaluations.get('claude::a').signalSources.reasoning, { basis: 'components', metrics: ['gpqa'] });
  assert.equal(evaluations.get('codex::c').capabilities.reasoning, undefined, 'the composite is never ranked against GPQA');
  assert.deepEqual(evaluations.get('codex::c').metricNotComparable, [{ capability: 'reasoning', reason: 'metric_not_comparable', metric: 'intelligenceIndex', comparedOn: ['gpqa'] }]);
});

// ---------- public CLI (kairo team default --json) ----------

// Today's cached shape: current models carry the AA Intelligence Index (and Terminal-Bench, added by runDefault); the superseded ones carry
// GPQA. No coding, agentic, instruction or math index anywhere, as on the free tier.
const indexOnly = (slug, score, extra = {}) => aa(slug, score, { codingIndex: null, mathIndex: null, agenticIndex: null, gpqa: null, hle: null, ...extra });
const CURRENT_WORLD = {
  claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  codex: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna'],
  aaModels: [indexOnly('claude-opus-5-5', 59.1, { price: [4, 20] }), indexOnly('claude-sonnet-5-5', 54.7, { price: [2, 10] }), indexOnly('claude-haiku-5-5', 36.5, { price: [0.1, 0.5] }),
    indexOnly('gpt-6.2-sol', 57.3, { price: [2, 10] }), indexOnly('gpt-6.2-astra', 62.2, { price: [8, 40] }), indexOnly('gpt-6.1-terra', 51.4, { price: [1, 5] }),
    indexOnly('gpt-6-luna', 27.9, { price: [0.1, 0.5] })]
};
const SUPERSEDED_WORLD = {
  claude: CURRENT_WORLD.claude,
  codex: [...CURRENT_WORLD.codex, 'gpt-6-astra', { id: 'gpt-5.6-sol', upgrade: 'gpt-6.2-sol' }],
  aaModels: [...CURRENT_WORLD.aaModels, indexOnly('gpt-6-astra', 56.9, { gpqa: 0.96, price: [8, 40] }), indexOnly('gpt-5.6-sol', 44, { gpqa: 0.946, price: [2, 10] })]
};
const seatView = (out) => out.seats.map((seat) => ({ role: seat.role, available: seat.available, configurationKey: seat.configurationKey ?? null, tier: seat.tier,
  reasonCode: seat.reasonCode ?? null, provisional: seat.provisionalReason?.code ?? null, reason: seat.reason ?? null }));
const masterView = (out) => out.suggestedMasterOrchestrator.byHost.map((entry) => ({ host: entry.host, key: entry.recommendation?.configurationKey ?? null, reasonCode: entry.reasonCode }));

test('team default: superseded models with GPQA leave the nine seats and the Master of current models unchanged', async (t) => {
  const current = await runDefault(t, CURRENT_WORLD);
  const withSuperseded = await runDefault(t, SUPERSEDED_WORLD);
  assert.deepEqual(seatView(withSuperseded), seatView(current));
  assert.deepEqual(masterView(withSuperseded), masterView(current));
  for (const modelId of ['gpt-6-astra', 'gpt-5.6-sol']) {
    const entry = withSuperseded.excluded.find((row) => row.modelId === modelId && row.gate === 'generation');
    assert.ok(entry, `${modelId} stays listed as excluded`);
    assert.equal(entry.reason, 'generation_superseded');
  }
  // The Explorer is seated on reasoning evidence (the Intelligence Index of current models), not from the standard list.
  const explorer = withSuperseded.seats.find((seat) => seat.role === 'Explorer');
  assert.equal(explorer.available, true);
  assert.notEqual(explorer.provisionalReason?.code, 'standard_list_without_aptitude');
});

const unavailable = (out, role) => out.seats.find((seat) => seat.role === role && !seat.available);

test('team default: an unseated role names missing evidence (unmeasured), not no_candidate', async (t) => {
  // Accessible current models with prices only: nothing measures any required capability.
  const priceOnly = (slug) => aa(slug, null, { intelligenceIndex: null, codingIndex: null, mathIndex: null, agenticIndex: null, gpqa: null, hle: null });
  const out = await runDefault(t, { claude: ['claude-opus-8-2'], codex: ['gpt-c1'], aaModels: [priceOnly('claude-opus-8-2'), priceOnly('gpt-c1')] }, { terminalBench: false });
  for (const role of OFFICIAL_SEAT_ROLES) {
    const seat = unavailable(out, role);
    assert.ok(seat, `${role} is unavailable`);
    assert.equal(seat.reasonCode, 'unmeasured', `${role}: ${seat.reason}`);
    assert.match(seat.reason, /^unmeasured: no available candidate measures /, role);
    const row = out.unavailable.find((entry) => entry.role === role);
    assert.equal(row.reason, 'unmeasured');
    assert.ok(row.unmeasuredCapabilities.length > 0, role);
  }
});

test('team default: a role whose candidates are all excluded by generation says generation_superseded', async (t) => {
  const out = await runDefault(t, {
    claude: ['claude-sonnet-8-3'], codex: [],
    aaModels: [aa('claude-sonnet-8-3', 90)],
    published: { entries: [{ id: 'claude-sonnet-8-3', displayName: 'Claude Sonnet 8.3', lifecycleState: 'deprecated', replacement: 'claude-sonnet-9-0' }],
      lifecycle: [{ id: 'claude-sonnet-8-3', lifecycleState: 'deprecated', retirementDate: '2027-03-01', replacement: 'claude-sonnet-9-0' }] }
  });
  for (const role of OFFICIAL_SEAT_ROLES) {
    const seat = unavailable(out, role);
    assert.ok(seat, `${role} is unavailable`);
    assert.equal(seat.reasonCode, 'generation_superseded', `${role}: ${seat.reason}`);
    assert.ok(out.unavailable.find((entry) => entry.role === role).causes.some((cause) => cause.code === 'generation_superseded' && cause.modelId === 'claude-sonnet-8-3'), role);
  }
});

test('team default: a role whose only candidates are billing blocked says billing_blocked', async (t) => {
  const out = await runDefault(t, { claude: ['claude-fable-5-1'], codex: [], aaModels: [aa('claude-fable-5-1', 90)] });
  for (const role of OFFICIAL_SEAT_ROLES) {
    const seat = unavailable(out, role);
    assert.ok(seat, `${role} is unavailable`);
    assert.equal(seat.reasonCode, 'billing_blocked', `${role}: ${seat.reason}`);
    assert.ok(out.unavailable.find((entry) => entry.role === role).causes.some((cause) => cause.code === 'billing_blocked' && cause.modelId === 'claude-fable-5-1'), role);
  }
});

// Updated 2026-12-07 (owner decision, independence ladder): with a single qualifying model of the Builder's provider and no other provider that
// qualifies, no different model exists, so the seat stays empty with reviewer_independence and the mandatory review stays pending.
test('team default: a review seat no provider other than the Builder\'s can fill, and no different model of the Builder\'s provider can, says reviewer_independence', async (t) => {
  const out = await runDefault(t, { claude: ['claude-opus-8-2'], codex: ['gpt-c1'],
    aaModels: [aa('claude-opus-8-2', 80, { price: [5, 25] }), aa('gpt-c1', 10)] });
  const builder = out.seats.find((seat) => seat.role === 'Builder');
  assert.equal(builder.provider, 'claude');
  for (const role of ['Reviewer', 'Security Reviewer', 'Quality Lead']) {
    const seat = unavailable(out, role);
    assert.ok(seat, `${role} is unavailable: ${JSON.stringify(out.seats.find((entry) => entry.role === role))}`);
    assert.equal(seat.reasonCode, 'reviewer_independence', `${role}: ${seat.reason}`);
    assert.match(seat.reason, /no provider other than the Builder's \(claude\) has a qualifying candidate/, role);
    assert.match(seat.reason, /acceptance of the mandatory review stays pending/, role);
  }
});

// The same world with a second qualifying model of the Builder's provider: that model reviews (alternative independence) and the model cap, not
// independence, explains the seats it cannot also hold.
test('team default: another model of the Builder\'s provider reviews when the other provider does not qualify; the cap explains what it cannot hold', async (t) => {
  const out = await runDefault(t, { claude: ['claude-opus-8-2', 'claude-haiku-8-1'], codex: ['gpt-c1'],
    aaModels: [aa('claude-opus-8-2', 80, { price: [5, 25] }), aa('claude-haiku-8-1', 70, { price: [1, 5] }), aa('gpt-c1', 10)] });
  const builder = out.seats.find((seat) => seat.role === 'Builder');
  const reviewer = out.seats.find((seat) => seat.role === 'Reviewer');
  assert.equal(builder.provider, 'claude');
  assert.equal(reviewer.available, true);
  assert.equal(reviewer.provider, 'claude');
  assert.notEqual(reviewer.modelId, builder.modelId, 'never the Builder\'s own model');
  assert.equal(reviewer.independence.level, 'alternative');
  for (const role of ['Security Reviewer', 'Quality Lead']) {
    const seat = out.seats.find((entry) => entry.role === role);
    if (!seat.available) assert.equal(seat.reasonCode, 'model_cap', `${role}: the only different model already holds two roles`);
  }
});
