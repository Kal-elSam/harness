// B3.0: deterministic reproduction of the pilot on the stage 03 sources (base 19c6479f1). Tests only: nothing here changes src/ and
// every assertion pins what the code does today, so B3 can see which pilot defects persist. A test marked KNOWN DEFECT pins behavior
// that contradicts the stated policy; whoever fixes the defect flips that assertion in the same change.
// Offline and synthetic: the world is test/fixtures/b3-pilot-reproduction/world.json, no provider, account, quota or install is used.
// The default-team path is exercised through buildAiTeam, the selector buildDefaultTeamBootstrap wraps, so the file needs no
// dependency outside the selector and the router.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scoreAvailableModels, buildAiTeam } from '../src/global/intelligence/model-intelligence.js';
import { buildCompleteCandidateCatalog, buildScoredCandidatePools, buildGenerationInventory } from '../src/global/intelligence/model-candidate-catalog.js';
import { currentRegistry } from '../src/global/intelligence/role-registry.js';
import { resolveProjectRoute } from '../src/global/team/project-router.js';

const WORLD = JSON.parse(readFileSync(new URL('./fixtures/b3-pilot-reproduction/world.json', import.meta.url), 'utf8'));
const NOW = Date.parse(WORLD.now);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ids = (models) => models.map((model) => model.modelId);
const MODEL_IDS = ids(WORLD.models);
const CURRENT_IDS = ids(WORLD.models.filter((model) => model.lifecycle === 'current'));
const SUPERSEDED_IDS = ids(WORLD.models.filter((model) => model.lifecycle === 'superseded'));

// ---------- selector side: pool, default team ----------

const aaRow = (model) => ({ slug: model.modelId, name: model.modelId, creator: null, intelligenceIndex: model.index, codingIndex: model.index + 30,
  mathIndex: model.index, agenticIndex: model.index, gpqa: model.index / 62.5, hle: model.index / 62.5, priceInputPerMTok: model.price[0], priceOutputPerMTok: model.price[1] });

function poolOf(models) {
  const catalogs = ['claude', 'codex'].map((adapterId) => ({ adapterId, models: models.filter((model) => model.adapterId === adapterId).map((model) => ({ id: model.modelId })) }));
  const rows = models.map(aaRow);
  const modelEntitlement = { claude: Object.fromEntries(catalogs[0].models.map((model) => [model.id, { status: 'allowed', reason: null }])) };
  const complete = buildCompleteCandidateCatalog(catalogs, rows, { modelEntitlement });
  const { recommendationPool } = buildScoredCandidatePools(scoreAvailableModels(catalogs, rows), complete);
  return { pool: recommendationPool, inventory: buildGenerationInventory(recommendationPool, complete) };
}

function selectTeam(models, { roles = WORLD.officialRoles, providers = ['claude', 'codex'], generations = true } = {}) {
  const { pool, inventory } = poolOf(models);
  const registry = currentRegistry();
  const capabilities = Object.fromEntries(roles.map((role) => [role, registry[role].capabilities]));
  const eligibility = Object.fromEntries(providers.map((provider) => [provider, { ok: true }]));
  const team = buildAiTeam(pool, eligibility, null, capabilities, { roleCatalog: { registry }, providerCapacity: null, teamProviders: providers,
    ...(generations ? { generationInventory: inventory } : {}) });
  const seats = Object.fromEntries(team.map((entry) => [entry.role, entry.primary?.available ? entry.primary.modelId : null]));
  const texts = team.flatMap((entry) => [entry.decisionEvidence?.reason, entry.reason, entry.selection?.capReason].filter(Boolean).map(String));
  const perModel = {};
  for (const modelId of Object.values(seats)) if (modelId) perModel[modelId] = (perModel[modelId] ?? 0) + 1;
  return { pool, inventory, team, seats, texts, perModel, excludedIds: (team.generationExclusions ?? []).map((record) => record.modelId).sort() };
}
const entryOf = (built, role) => built.team.find((entry) => entry.role === role);

test('pool: every model of the current world reaches the recommendation pool and the generation inventory', () => {
  const { pool, inventory } = poolOf(WORLD.models);
  assert.deepEqual(ids(pool).sort(), [...MODEL_IDS].sort());
  assert.deepEqual(ids(inventory).sort(), [...MODEL_IDS].sort());
});

test('default team: the generation inventory excludes exactly the superseded models and seats only current ones', () => {
  const built = selectTeam(WORLD.models);
  assert.deepEqual(built.excludedIds, [...SUPERSEDED_IDS].sort());
  for (const modelId of Object.values(built.seats)) if (modelId) assert.ok(CURRENT_IDS.includes(modelId), `${modelId} is a current model`);
  // D1 re-pin (2026-12-07): the Builder quality-first exception is gone; gpt-6.1-terra meets the Builder floor and is the most
  // efficient eligible candidate (half the price of gpt-6.2-sol), so it holds the Builder seat.
  assert.deepEqual(built.seats, { 'Technical Lead': 'gpt-6.2-astra', Explorer: 'gpt-6-luna', Builder: 'gpt-6.1-terra', Documenter: 'claude-haiku-5-5',
    'Quality Lead': 'claude-sonnet-5-5', 'Security Reviewer': 'claude-opus-5-5', 'Test Repro Runner': 'claude-haiku-5-5', Reviewer: 'claude-opus-5-5', Deliverer: 'gpt-6-luna' });
  // Pool membership is not a seat: gpt-6.2-sol is current and in the pool, and holds no role.
  assert.equal(built.perModel['gpt-6.2-sol'], undefined);
  // The Builder is on Codex and the Reviewer on Claude: the review stays on another provider.
  assert.notEqual(entryOf(built, 'Builder').primary.adapterId, entryOf(built, 'Reviewer').primary.adapterId);
  // A seat filled from the standard list is a fallback, never an evidence-backed recommendation.
  assert.equal(entryOf(built, 'Deliverer').decisionEvidence.decisionType, 'fallback');
});

test('default team: without the generation inventory a superseded model is not removed and the Builder falls on the older terra', () => {
  const built = selectTeam(WORLD.models, { generations: false });
  assert.deepEqual(built.excludedIds, []);
  assert.equal(built.seats.Builder, 'gpt-6.1-terra');
  assert.equal(built.seats['Technical Lead'], 'gpt-6.2-astra');
});

// D1 re-pin (2026-12-07): the efficient Builder is gpt-6.1-terra before and after the successors arrive, so only the Technical Lead moves.
test('default team update: adding the successors moves only the Technical Lead to a new seat', () => {
  const predecessors = WORLD.models.filter((model) => WORLD.predecessorModelIds.includes(model.modelId));
  const before = selectTeam(predecessors);
  assert.deepEqual(before.excludedIds, ['gpt-5.6-luna', 'gpt-6-sol']);
  assert.deepEqual(before.seats, { 'Technical Lead': 'claude-sonnet-5-5', Explorer: 'gpt-6-luna', Builder: 'gpt-6.1-terra', Documenter: 'claude-haiku-5-5',
    'Quality Lead': 'claude-sonnet-5-5', 'Security Reviewer': 'claude-opus-5-5', 'Test Repro Runner': 'claude-haiku-5-5', Reviewer: 'claude-opus-5-5', Deliverer: 'gpt-6-luna' });
  const after = selectTeam(WORLD.models);
  const moved = WORLD.officialRoles.filter((role) => before.seats[role] !== after.seats[role]);
  assert.deepEqual(moved, ['Technical Lead']);
});

test('model cap: at most two roles per model, and a third role is left incomplete instead of stretching the cap', () => {
  const small = WORLD.models.filter((model) => ['claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-6.2-sol', 'gpt-6-luna'].includes(model.modelId));
  const built = selectTeam(small);
  for (const [modelId, held] of Object.entries(built.perModel)) assert.ok(held <= 2, `${modelId} holds ${held} roles`);
  assert.deepEqual(built.perModel, { 'gpt-6.2-sol': 2, 'gpt-6-luna': 2, 'claude-haiku-5-5': 2, 'claude-sonnet-5-5': 2 });
  assert.equal(built.seats['Test Repro Runner'], null);
  assert.match(entryOf(built, 'Test Repro Runner').reason, /Strict model cap \(2\): every qualified model for this role already holds 2 roles\. The team is incomplete for this seat/);
});

test('model cap, full pilot pool: no model holds more than two roles', () => {
  const built = selectTeam(WORLD.models);
  for (const [modelId, held] of Object.entries(built.perModel)) assert.ok(held <= 2, `${modelId} holds ${held} roles`);
});

// ---------- reachability of the two selector explanations ----------

test('"Only adequate option" is reachable: a concentration-blocked demanding seat keeps its only real candidate and says so', () => {
  const world = WORLD.onlyAdequateWorld;
  // D1 re-pin (2026-12-07): with its index of 59 claude-m0-5 is both the strongest and the cheapest Technical Lead, so efficiency seats the
  // lead there and the codex concentration this world reproduces never forms. At index 50 it no longer dominates and the state is reached.
  const models = world.models.map((model) => ({ ...model, lifecycle: 'current', ...(model.modelId === 'claude-m0-5' ? { index: 50 } : {}) }));
  const built = selectTeam(models, { roles: world.roles, providers: world.providers });
  const entry = entryOf(built, world.role);
  assert.ok(entry.primary.available);
  assert.match(entry.reason, /Only adequate option — no real alternative avoids concentration without forcing a repeat\./);
});

// A small seeded sweep over invented worlds (providers, indexes, prices and role subsets). Deterministic: the generator is a fixed LCG.
function sweepWorlds({ seed, worlds }) {
  let state = seed;
  const next = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff; };
  const out = [];
  while (out.length < worlds) {
    const claudeCount = Math.floor(next() * 3);
    const codexCount = Math.floor(next() * 4);
    if (claudeCount + codexCount < 1) continue;
    const models = [
      ...Array.from({ length: claudeCount }, (_, k) => ({ adapterId: 'claude', modelId: `claude-m${k}-5` })),
      ...Array.from({ length: codexCount }, (_, k) => ({ adapterId: 'codex', modelId: `gpt-m${k}-5` }))
    ].map((model) => ({ ...model, index: Math.round(20 + next() * 45), price: [+(0.1 + next() * 10).toFixed(2), +(0.5 + next() * 50).toFixed(2)], lifecycle: 'current' }));
    const roles = WORLD.officialRoles.filter(() => next() < 0.6);
    if (!roles.length) continue;
    out.push({ models, roles, providers: [claudeCount ? 'claude' : null, codexCount ? 'codex' : null].filter(Boolean) });
  }
  return out;
}

test('"Model cap overflow" is unreachable: no seeded world produces it and no model ever exceeds two roles', () => {
  const sweep = sweepWorlds(WORLD.capSweep);
  assert.equal(sweep.length, WORLD.capSweep.worlds);
  let seatsChecked = 0;
  for (const world of sweep) {
    const built = selectTeam(world.models, { roles: world.roles, providers: world.providers });
    assert.equal(built.texts.some((text) => /Model cap overflow/.test(text)), false, JSON.stringify(world));
    for (const held of Object.values(built.perModel)) { assert.ok(held <= 2, JSON.stringify(world)); seatsChecked += 1; }
  }
  assert.ok(seatsChecked > 0);
});

// ---------- router side: capacity scenarios ----------

const modelRow = (model) => ({
  candidateKey: `${model.adapterId}::${model.modelId}`, adapterId: model.adapterId, modelId: model.modelId, displayName: model.modelId, accessMode: 'automatic',
  evidenceStatus: 'scored', intelligenceIndex: model.index, codingIndex: model.index + 30, gpqa: 0.8, hle: 0.7, priceInputPerMTok: model.price[0],
  priceOutputPerMTok: model.price[1], costPerTask: model.costPerTask, utility: model.index / 100, lineageKey: model.lineageKey, generation: model.generation,
  lifecycle: model.lifecycle, entitlement: model.adapterId === 'codex' ? 'not_applicable' : 'allowed'
});
const ROWS = WORLD.models.map(modelRow);
const rowOf = (modelId) => ROWS.find((row) => row.modelId === modelId);
const ENTITLEMENT = { claude: Object.fromEntries(WORLD.models.filter((model) => model.adapterId === 'claude').map((model) => [model.modelId, { status: 'allowed' }])) };

const windows = (five, week, weekDays) => [
  { kind: '5h', remainingPercent: five, resetsAt: NOW + HOUR, resetsAtIso: new Date(NOW + HOUR).toISOString() },
  { kind: 'weekly', remainingPercent: week, resetsAt: NOW + weekDays * DAY, resetsAtIso: new Date(NOW + weekDays * DAY).toISOString() }
];
const capacityOf = ({ claude, codex }) => ({
  claude: { quotaRemainingPercent: claude[0], quotaWindows: windows(claude[0], claude[1], WORLD.claudeWeeklyResetDays) },
  codex: { quotaRemainingPercent: codex[0], quotaWindows: windows(codex[0], codex[1], WORLD.codexWeeklyResetDays) }
});
const strategyOf = (seats) => ({ status: 'active', profileFingerprint: 'b3-pilot',
  projectTeam: seats.map(([role, modelId, assignmentSource]) => ({ role, model: rowOf(modelId), assignmentSource, fallback: null })) });

function route(role, { team, capacity, entitlement = ENTITLEMENT, ...over }) {
  const providerCapacity = capacityOf(capacity);
  return resolveProjectRoute({ role, strategy: strategyOf(team), teamProviders: ['claude', 'codex'], eligibility: { claude: { ok: true }, codex: { ok: true } },
    modelEntitlement: entitlement, providerCapacity, models: ROWS, priceCatalog: ROWS, pool: ROWS, ledger: [],
    samples: ['claude', 'codex'].map((provider) => ({ provider, window: '5h', timestamp: NOW - 1000, remainingPercent: providerCapacity[provider].quotaRemainingPercent, resetsAt: NOW + HOUR })),
    now: NOW, ...over });
}
const brief = (result) => ({ decision: result.decision, model: result.model?.modelId ?? null, blocked: result.blockedReason ?? null,
  waitUntil: result.admission?.waitUntil ? new Date(result.admission.waitUntil).toISOString() : null });
const iso = (days) => new Date(NOW + days * DAY).toISOString();
const ROUTED = (model) => ({ decision: 'ROUTED', model, blocked: null, waitUntil: null });

// Expected per scenario: [Builder, Reviewer] for the Claude-Builder team, then for the Codex-Builder team.
const EXPECTED = {
  claudeSufficientCodexRestricted: { claudeBuilder: [ROUTED('claude-sonnet-5-5'), ROUTED('gpt-6.2-sol')], codexBuilder: [ROUTED('gpt-6.2-sol'), ROUTED('claude-sonnet-5-5')] },
  codexSufficientClaudeRestrictedButAbleToReview: { claudeBuilder: [ROUTED('claude-sonnet-5-5'), ROUTED('gpt-6.2-sol')], codexBuilder: [ROUTED('gpt-6.2-sol'), ROUTED('claude-sonnet-5-5')] },
  bothSufficient: { claudeBuilder: [ROUTED('claude-sonnet-5-5'), ROUTED('gpt-6.2-sol')], codexBuilder: [ROUTED('gpt-6.2-sol'), ROUTED('claude-sonnet-5-5')] },
  claudeExhausted: {
    claudeBuilder: [{ decision: 'WAIT_FOR_PROJECT_TEAM', model: null, blocked: null, waitUntil: iso(4) }, ROUTED('gpt-6.2-sol')],
    codexBuilder: [ROUTED('gpt-6.2-sol'), { decision: 'WAIT_FOR_PROJECT_TEAM', model: null, blocked: 'independent_reviewer_unavailable_now', waitUntil: iso(4) }]
  },
  codexExhausted: {
    claudeBuilder: [ROUTED('claude-sonnet-5-5'), { decision: 'WAIT_FOR_PROJECT_TEAM', model: null, blocked: 'independent_reviewer_unavailable_now', waitUntil: iso(7) }],
    codexBuilder: [{ decision: 'WAIT_FOR_PROJECT_TEAM', model: null, blocked: null, waitUntil: iso(7) }, ROUTED('claude-sonnet-5-5')]
  }
};

for (const [scenario, capacity] of Object.entries(WORLD.capacityScenarios)) {
  for (const teamName of Object.keys(WORLD.teams)) {
    test(`capacity ${scenario}, team ${teamName}: Builder and Reviewer follow provider capacity`, () => {
      const options = { team: WORLD.teams[teamName], capacity };
      const builder = route('Builder', options);
      const reviewer = route('Reviewer', options);
      assert.deepEqual([brief(builder), brief(reviewer)], EXPECTED[scenario][teamName]);
      // A routed Reviewer never sits on the Builder's provider, and no composition is forced when the other provider has no capacity.
      if (builder.decision === 'ROUTED' && reviewer.decision === 'ROUTED') assert.notEqual(builder.provider, reviewer.provider);
      if (reviewer.decision !== 'ROUTED') assert.equal(reviewer.model ?? null, null);
    });
  }
}

test('capacity: a restricted provider that still has quota keeps both of its roles routable (restricted is not exhausted)', () => {
  const options = { team: WORLD.teams.codexBuilder, capacity: WORLD.capacityScenarios.codexSufficientClaudeRestrictedButAbleToReview };
  assert.equal(route('Reviewer', options).decision, 'ROUTED');
  assert.equal(route('Reviewer', options).model.modelId, 'claude-sonnet-5-5');
});

// ---------- router side: authorship ----------

test('KNOWN DEFECT: the Reviewer route labels independence "independent" while the authorship is unknown or incomplete', () => {
  const options = { team: WORLD.teams.claudeBuilder, capacity: WORLD.capacityScenarios.bothSufficient };
  const variants = {
    'no authorship input': {},
    'one unidentified writer': { unknownAuthorWriters: 1 },
    'recorded author claude plus an unidentified writer': { excludedProviders: ['claude'], unknownAuthorWriters: 1 },
    'effective authors incomplete and empty': { effectiveAuthors: { authors: [], complete: false, gaps: ['writer_unidentified'] } },
    'effective authors with claude, incomplete': { effectiveAuthors: { authors: [{ adapterId: 'claude', modelId: 'claude-sonnet-5-5' }], complete: false, gaps: ['writer_unidentified'] } }
  };
  for (const [name, over] of Object.entries(variants)) {
    const result = route('Reviewer', { ...options, ...over });
    assert.equal(result.decision, 'ROUTED', name);
    assert.equal(result.model.modelId, 'gpt-6.2-sol', name);
    // Observed: the label is still 'independent' and the level 'preferred'. Only the supplied effective authorship carries the honest flag.
    assert.equal(result.independence, 'independent', name);
    assert.equal(result.reviewIndependence.level, 'preferred', name);
  }
  const incomplete = route('Reviewer', { ...options, effectiveAuthors: variants['effective authors incomplete and empty'].effectiveAuthors });
  assert.equal(incomplete.authorship.complete, false);
  assert.deepEqual(incomplete.authorship.gaps, ['writer_unidentified']);
  assert.equal(route('Reviewer', options).authorship, undefined, 'without an authorship input the route carries no authorship record at all');
});

test('authorship known: when the recorded author is Codex the Reviewer waits instead of reusing Codex', () => {
  const result = route('Reviewer', { team: WORLD.teams.claudeBuilder, capacity: WORLD.capacityScenarios.bothSufficient, excludedProviders: ['codex'] });
  assert.equal(result.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(result.blockedReason, 'no_independent_reviewer');
  assert.equal(result.model ?? null, null);
});

// ---------- router side: reapprovalRequired against its own explanation ----------

test('KNOWN DEFECT: an unverified entitlement sets reapprovalRequired while the explanation says reapproval is not needed yet', () => {
  const stale = { claude: { ...ENTITLEMENT.claude, 'claude-opus-5-5': { status: 'unverified', reason: 'stale' } } };
  const team = [['Technical Lead', 'claude-opus-5-5', 'recommended'], ...WORLD.teams.claudeBuilder];
  const result = route('Technical Lead', { team, capacity: WORLD.capacityScenarios.bothSufficient, entitlement: stale });
  assert.equal(result.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(result.blockedReason, 'entitlement_unverified');
  assert.equal(result.reapprovalRequired, true);
  assert.equal(result.decisionClass, 'structural_change_requires_reapproval');
  assert.match(result.why, /nothing was substituted and reapproval is not needed yet/);
});
