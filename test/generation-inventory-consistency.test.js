// B3.1a: the generation inventory and its exclusions apply the same way in qualification, team formation, seat selection and
// proposals, and a missing or partial inventory never lets a replaced model be seated silently.
//   Owner decision, 2026-12-03: "La ausencia de inventario no debe provocar la selección silenciosa de modelos reemplazados.
//   Reutiliza los mecanismos existentes de construcción y validación del inventario."
// Offline and synthetic: the world is test/fixtures/b3-pilot-reproduction/world.json (B3.0), no provider, account, quota or install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scoreAvailableModels, roleGenerationExclusions, buildAiTeam } from '../src/global/intelligence/model-intelligence.js';
import { buildCompleteCandidateCatalog, buildGenerationInventory, buildTeamSelectionPool } from '../src/global/intelligence/model-candidate-catalog.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { currentRegistry } from '../src/global/intelligence/role-registry.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { generationExclusions } from '../src/global/intelligence/generation-competitiveness.js';
import { buildDefaultTeamBootstrap } from '../src/global/team/default-team-bootstrap.js';
import { buildProjectStrategy,qualifiedRolePool, completeGenerationInventory } from '../src/global/team/project-strategy.js';

const WORLD = JSON.parse(readFileSync(new URL('./fixtures/b3-pilot-reproduction/world.json', import.meta.url), 'utf8'));
const NOW = Date.parse(WORLD.now);
const SUPERSEDED = new Set(WORLD.models.filter((model) => model.lifecycle === 'superseded').map((model) => model.modelId));
const CURRENT = new Set(WORLD.models.filter((model) => model.lifecycle === 'current').map((model) => model.modelId));
const SUCCESSORS = new Set(['gpt-6.2-sol', 'gpt-6.2-astra']);

const fullRow = (model) => ({ slug: model.modelId, name: model.modelId, creator: null, intelligenceIndex: model.index, codingIndex: model.index + 30,
  mathIndex: model.index, agenticIndex: model.index, gpqa: model.index / 62.5, hle: model.index / 62.5, priceInputPerMTok: model.price[0], priceOutputPerMTok: model.price[1] });
// A successor with no capability evidence of its own: only the headline index, no coding, agentic or benchmark rows.
const thinRow = (model) => ({ slug: model.modelId, name: model.modelId, creator: null, intelligenceIndex: model.index,
  priceInputPerMTok: model.price[0], priceOutputPerMTok: model.price[1] });

function worldOf({ successorEvidence, providers }) {
  const models = WORLD.models.filter((model) => providers.includes(model.adapterId));
  const catalogs = providers.map((adapterId) => ({ adapterId, models: models.filter((model) => model.adapterId === adapterId).map((model) => ({ id: model.modelId })) }));
  const rows = models.map((model) => (!successorEvidence && SUCCESSORS.has(model.modelId) ? thinRow(model) : fullRow(model)));
  const modelEntitlement = providers.includes('claude')
    ? { claude: Object.fromEntries(catalogs.find((catalog) => catalog.adapterId === 'claude').models.map((model) => [model.id, { status: 'allowed', reason: null }])) } : {};
  const complete = buildCompleteCandidateCatalog(catalogs, rows, { modelEntitlement });
  const raw = scoreAvailableModels(catalogs, rows);
  return { raw, complete, inventory: buildGenerationInventory(raw, complete), pool: buildTeamSelectionPool(raw, complete) };
}

const analyst = { model: { adapterId: 'codex', modelId: 'gpt-6-astra' }, choice: 'recommended' };

function strategyOf({ successorEvidence = true, providers = ['claude', 'codex'], inventory = 'present' } = {}) {
  const world = worldOf({ successorEvidence, providers });
  const registry = currentRegistry();
  const roleRequirements = WORLD.officialRoles.map((role) => ({ role, capabilities: [...(registry[role].capabilities.required ?? [])], reason: '' }));
  const generationInventory = { present: world.inventory, absent: undefined,
    // Incomplete: the superseded rows are missing, so the inventory alone cannot say they were replaced.
    incomplete: world.inventory.filter((row) => !SUPERSEDED.has(row.modelId)) }[inventory];
  const strategy = buildProjectStrategy({ fingerprint: 'fp', roleRequirements }, {
    scoredAll: world.pool, teamSelectionPool: world.pool, teamProviders: providers,
    eligibility: Object.fromEntries(providers.map((provider) => [provider, { ok: true }])), registry: createCapabilityRegistry(), providerCapacity: null,
    roleCatalog: loadProjectRoleCatalog({ projectRoot: process.cwd() }), now: NOW, teamShape: true,
    ...(generationInventory ? { generationInventory } : {}) }, analyst);
  const seats = Object.fromEntries(strategy.projectTeam.map((entry) => [entry.role, entry.model?.modelId ?? null]));
  return { strategy, seats, world };
}
const seatedSuperseded = (seats) => Object.entries(seats).filter(([, modelId]) => SUPERSEDED.has(modelId));

for (const [label, options] of [['both providers, successors measured', {}], ['Codex only, successors without evidence of their own', { providers: ['codex'], successorEvidence: false }]]) {
  test(`inventory present (${label}): no replaced model holds a seat`, () => {
    const { seats } = strategyOf({ ...options, inventory: 'present' });
    assert.deepEqual(seatedSuperseded(seats), []);
  });

  test(`inventory absent (${label}): no replaced model holds a seat, and the seats equal the ones with the inventory`, () => {
    const withInventory = strategyOf({ ...options, inventory: 'present' }).seats;
    const { seats } = strategyOf({ ...options, inventory: 'absent' });
    assert.deepEqual(seatedSuperseded(seats), [], 'a missing inventory must not seat a replaced model');
    assert.deepEqual(seats, withInventory);
  });

  test(`inventory incomplete (${label}): no replaced model holds a seat, and the seats equal the ones with the inventory`, () => {
    const withInventory = strategyOf({ ...options, inventory: 'present' }).seats;
    const { seats } = strategyOf({ ...options, inventory: 'incomplete' });
    assert.deepEqual(seatedSuperseded(seats), [], 'a partial inventory must not seat a replaced model');
    assert.deepEqual(seats, withInventory);
  });
}

test('successors without evidence of their own: the replaced predecessor does not come back, and the successor is not seated on copied scores', () => {
  const { seats } = strategyOf({ providers: ['codex'], successorEvidence: false, inventory: 'present' });
  assert.deepEqual(seatedSuperseded(seats), []);
  for (const modelId of Object.values(seats)) if (modelId) assert.ok(CURRENT.has(modelId), `${modelId} is a current model`);
  assert.equal(Object.values(seats).filter((modelId) => SUCCESSORS.has(modelId)).length, 0, 'an unmeasured successor holds no seat before B3.1b');
});

test('consistency: every seat is in the role qualified pool or a marked fallback, and never a replaced model', () => {
  for (const inventory of ['present', 'absent', 'incomplete']) {
    const { strategy } = strategyOf({ providers: ['codex'], successorEvidence: false, inventory });
    for (const entry of strategy.projectTeam) {
      if (!entry.model) continue;
      const inPool = (entry.pool ?? []).some((model) => model.modelId === entry.model.modelId);
      const fallback = entry.decisionEvidence?.decisionType === 'fallback' || Boolean(entry.standard);
      assert.ok(inPool || fallback, `${inventory}: ${entry.role} seat ${entry.model.modelId} is neither qualified nor a marked fallback`);
      assert.ok(!SUPERSEDED.has(entry.model.modelId), `${inventory}: ${entry.role} holds replaced ${entry.model.modelId}`);
    }
  }
});

test('current families without a successor keep their seats whether the inventory is present or absent', () => {
  for (const inventory of ['present', 'absent']) {
    const { seats } = strategyOf({ inventory });
    assert.equal(seats.Explorer, 'gpt-6-luna', `${inventory}: the luna family has no newer generation`);
    assert.equal(seats.Documenter, 'claude-haiku-5-5', `${inventory}: the haiku family has no newer generation`);
  }
});

test('completing the inventory: a row the pool holds wins over the same row of the supplied inventory, and supplied-only rows survive', () => {
  const stale = { adapterId: 'codex', modelId: 'gpt-6.1-nova', accessMode: 'automatic', entitlement: 'not_applicable', lifecycle: 'current', note: 'supplied-only field' };
  const current = { adapterId: 'codex', modelId: 'gpt-6.1-nova', accessMode: 'manual', entitlement: 'not_applicable', lifecycle: 'current' };
  const unscored = { adapterId: 'codex', modelId: 'gpt-6.2-nova', accessMode: 'automatic', entitlement: 'not_applicable', evidenceStatus: 'unscored' };
  const merged = completeGenerationInventory([stale, unscored], [current]);
  assert.deepEqual(merged.map((row) => row.modelId).sort(), ['gpt-6.1-nova', 'gpt-6.2-nova']);
  const row = merged.find((entry) => entry.modelId === 'gpt-6.1-nova');
  assert.equal(row.accessMode, 'manual', 'the pool carries the current availability');
  assert.equal(row.note, 'supplied-only field', 'a field only the supplied row carries is kept');
});

test('a stale supplied successor row cannot retire a predecessor the current pool says has no automatic successor', () => {
  const models = [
    { adapterId: 'codex', modelId: 'gpt-6-nova', index: 60, price: [2, 10] },
    { adapterId: 'codex', modelId: 'gpt-6.1-nova', index: 80, price: [2, 10] }];
  const catalogs = [{ adapterId: 'codex', models: models.map((model) => ({ id: model.modelId })) }];
  const rows = models.map(fullRow);
  const complete = buildCompleteCandidateCatalog(catalogs, rows, {});
  const raw = scoreAvailableModels(catalogs, rows);
  const pool = buildTeamSelectionPool(raw, complete).map((row) => (row.modelId === 'gpt-6.1-nova' ? { ...row, accessMode: 'manual' } : row));
  const staleInventory = buildGenerationInventory(raw, complete); // every row still says automatic
  const registry = createCapabilityRegistry();
  const roleCapabilities = { Builder: currentRegistry().Builder.capabilities };
  const successorAccessible = (row) => (row.accessMode ?? 'automatic') === 'automatic';
  // Both decision paths: qualification (roleGenerationExclusions) and seat selection (buildAiTeam, which reads only the inventory it is given).
  const qualificationExcludes = (inventory) => roleGenerationExclusions({ role: 'Builder', models: pool, inventory, registry, roleCapabilities,
    eligibility: { codex: { ok: true } }, successorAccessible }).excluded.has('codex::gpt-6-nova');
  const seatSelectionExcludes = (inventory) => (buildAiTeam(pool, { codex: { ok: true } }, registry, roleCapabilities, { roleCatalog: { registry: currentRegistry() },
    providerCapacity: null, teamProviders: ['codex'], generationInventory: inventory, successorAccessible }).generationExclusions ?? []).some((record) => record.modelId === 'gpt-6-nova');
  const completed = completeGenerationInventory(staleInventory, pool);
  assert.equal(qualificationExcludes(pool), false, 'the pool alone: the successor is manual, so nothing retires the predecessor');
  assert.equal(seatSelectionExcludes(pool), false);
  assert.equal(qualificationExcludes(completed), seatSelectionExcludes(completed), 'qualification and seat selection agree on the completed inventory');
  assert.equal(seatSelectionExcludes(completed), false, 'a stale supplied row does not retire the predecessor');
});

test('qualification and seat selection decide supersession by the same rule', () => {
  const { pool } = worldOf({ successorEvidence: true, providers: ['codex'] });
  const registry = createCapabilityRegistry();
  const roleCapabilities = { Builder: currentRegistry().Builder.capabilities };
  const qualified = qualifiedRolePool({ role: 'Builder', models: pool, eligibility: { codex: { ok: true } }, registry, roleCapabilities });
  assert.deepEqual(qualified.pool.filter((model) => SUPERSEDED.has(model.modelId)), []);
});

// B3.1a: justified_legacy is a CLASSIFICATION that recommends a historical exception, on a technical, an economic or a mixed basis; it is never an
// authorization to use a replaced generation. Ordinary selection excludes every superseded row and reports the classification on its record.
// A seat the Owner chooses explicitly (override, locked seat, manual pick) is a separate input of the router, outside the strategy.
function legacyWorld(successorPrice, successorIndex = 80) {
  const models = [
    { adapterId: 'codex', modelId: 'gpt-6-nova', index: 60, price: [2, 10] },
    { adapterId: 'codex', modelId: 'gpt-6.1-nova', index: successorIndex, price: successorPrice }];
  const catalogs = [{ adapterId: 'codex', models: models.map((model) => ({ id: model.modelId })) }];
  const rows = models.map(fullRow);
  const complete = buildCompleteCandidateCatalog(catalogs, rows, {});
  return { pool: buildTeamSelectionPool(scoreAvailableModels(catalogs, rows), complete), registry: createCapabilityRegistry(), roleCapabilities: { Builder: currentRegistry().Builder.capabilities } };
}
test('historical candidate: a cost advantage classifies justified_legacy but never keeps the replaced model in automatic selection', () => {
  const exceptionPool = (successorPrice, successorIndex = 80) => {
    const models = [
      { adapterId: 'codex', modelId: 'gpt-6-nova', index: 60, price: [2, 10] },
      { adapterId: 'codex', modelId: 'gpt-6.1-nova', index: successorIndex, price: successorPrice }];
    const catalogs = [{ adapterId: 'codex', models: models.map((model) => ({ id: model.modelId })) }];
    const rows = models.map(fullRow);
    const complete = buildCompleteCandidateCatalog(catalogs, rows, {});
    const pool = buildTeamSelectionPool(scoreAvailableModels(catalogs, rows), complete);
    const registry = createCapabilityRegistry();
    const roleCapabilities = { Builder: currentRegistry().Builder.capabilities };
    const exclusions = roleGenerationExclusions({ role: 'Builder', models: pool, registry, roleCapabilities, eligibility: { codex: { ok: true } },
      successorAccessible: (row) => (row.accessMode ?? 'automatic') === 'automatic' });
    return { ...qualifiedRolePool({ role: 'Builder', models: pool, eligibility: { codex: { ok: true } }, registry, roleCapabilities }), records: [...exclusions.records.values()] };
  };
  const retired = exceptionPool([2, 10]);
  assert.ok(!retired.pool.some((model) => model.modelId === 'gpt-6-nova'), 'a better successor at the same price retires its predecessor');
  assert.ok(retired.generationExcluded?.some((record) => record.modelId === 'gpt-6-nova' && record.reason === 'generation_superseded'), 'the exclusion is reported with its reason');
  assert.deepEqual(retired.records.find((entry) => entry.modelId === 'gpt-6-nova')?.justifiedFor, [], 'a plain successor leaves nothing to recommend');
  const economic = exceptionPool([8, 40]);
  assert.ok(!economic.pool.some((model) => model.modelId === 'gpt-6-nova'), 'the replaced model stays out of automatic selection although it is cheaper');
  assert.ok(economic.generationExcluded?.some((entry) => entry.modelId === 'gpt-6-nova' && entry.reason === 'generation_superseded'), 'the exclusion is reported, never silent');
  const record = economic.records.find((entry) => entry.modelId === 'gpt-6-nova');
  assert.deepEqual(record?.statuses, { Builder: 'justified_legacy' }, 'the classification is still reported as justified_legacy');
  assert.deepEqual(record?.justifiedFor, ['Builder'], 'the exception is recommended for the role, never granted');
  assert.deepEqual(record?.classified?.Builder, { status: 'justified_legacy', basis: 'efficiency', successor: 'gpt-6.1-nova' });
  assert.deepEqual(record?.roles, ['Builder'], 'the row is excluded from the role it is recommended for');
  assert.match(record?.detail ?? '', /needs an explicit Owner authorization/);
});

test('historical candidate: a technical, an economic, a mixed and an empty justification all stay excluded (pure policy)', () => {
  const key = (modelId) => `codex::${modelId}`;
  const supersession = { basis: 'lineage', source: 'catalog lineage', lineageKey: 'x', generation: 1, successor: 'next' };
  const ids = ['tech', 'econ', 'mixed', 'empty', 'unknown', 'pending', 'unclassified'];
  const superseded = new Map(ids.map((id) => [key(id), { row: { adapterId: 'codex', modelId: id, lifecycle: 'superseded' }, supersession }]));
  const result = (bases) => ({ status: 'justified_legacy', ...(bases.length ? { basis: bases[0].basis } : {}), bases, successor: { modelId: 'next' }, successorResults: [{ outcome: 'justified', bases }] });
  const classification = { byRole: new Map([['Builder', new Map([
    [key('tech'), result([{ basis: 'task_signal' }])],
    [key('econ'), result([{ basis: 'efficiency' }])],
    [key('mixed'), result([{ basis: 'efficiency' }, { basis: 'owned_aptitude' }])],
    [key('empty'), result([])],
    [key('unknown'), { status: 'justified_legacy' }],
    [key('pending'), { status: 'upgrade_pending_qualification', successor: { modelId: 'next' } }]])]]) };
  const out = generationExclusions({ superseded, classification, roles: ['Builder'] });
  assert.deepEqual([...out.byRole.get('Builder')].sort(), ids.map(key).sort(), 'every superseded row is excluded, whatever its classification or basis');
  assert.equal('kept' in out, false, 'no row is kept by classification');
  const byId = new Map(out.records.map((entry) => [entry.modelId, entry]));
  assert.deepEqual(ids.map((id) => [id, byId.get(id).justifiedFor.length]), [['tech', 1], ['econ', 1], ['mixed', 1], ['empty', 1], ['unknown', 1], ['pending', 0], ['unclassified', 0]],
    'the classification is reported; an absent or incomplete one recommends nothing');
  assert.deepEqual(byId.get('unclassified').statuses, { Builder: 'no_successor' });
  assert.deepEqual(byId.get('unknown').classified.Builder, { status: 'justified_legacy', basis: null, successor: null }, 'a missing basis is reported as null, never invented');
});

test('parity: strategy, bootstrap and the shared policy all exclude a justified_legacy row and none of them keeps it (the router: stage03a-generations-m1-m2)', () => {
  const { pool, registry, roleCapabilities } = legacyWorld([8, 40]);
  const eligibility = { codex: { ok: true } };
  const strategyPool = qualifiedRolePool({ role: 'Builder', models: pool, eligibility, registry, roleCapabilities });
  assert.ok(!strategyPool.pool.some((model) => model.modelId === 'gpt-6-nova'), 'strategy');
  const built = buildDefaultTeamBootstrap({ models: pool, eligibility, registry, teamProviders: ['codex'], generationInventory: pool });
  assert.ok(built.excluded.some((entry) => entry.gate === 'generation' && entry.modelId === 'gpt-6-nova' && entry.justifiedFor.includes('Builder')), 'bootstrap reports it excluded and recommended');
  assert.equal(built.team.some((seat) => seat.model?.modelId === 'gpt-6-nova'), false, 'bootstrap seats nothing on it');
  const shared = roleGenerationExclusions({ role: 'Builder', models: pool, registry, roleCapabilities, eligibility, successorAccessible: (row) => (row.accessMode ?? 'automatic') === 'automatic' });
  assert.ok(shared.excluded.has('codex::gpt-6-nova'), 'the one policy both read');
  assert.equal('kept' in shared, false);
});
