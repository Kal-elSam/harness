import test from 'node:test';
import assert from 'node:assert/strict';
import { frontierEvidence } from '../src/global/intelligence/frontier-reference.js';
import { modelRoleCompatibility, tierReapprovalDocument } from '../src/global/intelligence/role-registry.js';
import { assertCompatibleProjectTeam } from '../src/global/team/project-strategy.js';

const resource = (modelId, price, intelligenceIndex = 60, adapterId = 'synthetic-price') => ({
  adapterId, modelId, intelligenceIndex, codingIndex: 90, gpqa: .9,
  priceInputPerMTok: price, priceOutputPerMTok: price
});
const catalog = [resource('cheap', 1), resource('middle', 4), resource('top', 10, 49.2)];
const compatible = (model, role, rows = catalog) => modelRoleCompatibility(model, role, rows);

test('T9 colliding normalized ids retain every price level and exact resource prices', () => {
  const rows = [resource('m.1', 5), resource('m-1', 10)];
  for (const ordered of [rows, [...rows].reverse()]) {
    for (const [modelId, price, status] of [['m.1', 10, 'non_frontier'], ['m-1', 20, 'frontier']]) {
      const evidence = frontierEvidence({ adapterId: 'synthetic-price', modelId }, ordered);
      assert.equal(evidence.cutoff, 20);
      assert.equal(evidence.price, price);
      assert.equal(evidence.status, status);
    }
  }
});

test('T9 equivalent spellings and dated ids retain undated price resolution', () => {
  const rows = [resource('gpt-6.1-sol', 7, 60, 'codex')];
  for (const modelId of ['gpt-6.1-sol', 'gpt-6-1-sol', 'gpt-6.1-sol-20261114', 'gpt-6-1-sol-20261114']) {
    const evidence = frontierEvidence({ adapterId: 'codex', modelId }, rows);
    assert.equal(evidence.price, 14);
    assert.equal(evidence.status, 'non_frontier');
  }
});

// Revised 2026-12-07 (owner decision, test/frontier-labor-policy.test.js): price no longer defines frontier for the routine roles. A middle
// price alone still keeps a model compatible with Builder, but a middle-price model the capability cohort classes as frontier (here the
// shipped gpt-6.1-sol row, index at the cutoff) is excluded: frontier_labor reads the cohort as well as the price level.
test('T9 a: high-index middle price remains compatible with Builder unless the capability cohort classes it as frontier', () => {
  assert.deepEqual(compatible(catalog[1], 'Builder'), { compatible: true, reason: null });
  const sol = { adapterId: 'codex', modelId: 'gpt-6.1-sol', intelligenceIndex: 55, priceInputPerMTok: 2, priceOutputPerMTok: 10 };
  assert.equal(frontierEvidence(sol, [sol]).status, 'non_frontier');
  assert.deepEqual(compatible(sol, 'Builder', [sol]), { compatible: false, reason: 'frontier_labor' });
});
test('T9 b: low-index top price is frontier for labor, cell lead and authority', () => {
  assert.deepEqual(compatible(catalog[2], 'Builder'), { compatible: false, reason: 'frontier_labor' });
  assert.deepEqual(compatible(catalog[2], 'Technical Lead'), { compatible: false, reason: 'frontier_non_authority' });
  assert.deepEqual(compatible(catalog[2], 'Frontier Authority'), { compatible: true, reason: null });
  const tied = resource('top-tie', 10, 20);
  assert.equal(frontierEvidence(tied, [...catalog, tied]).status, 'frontier');
});
test('T9 c: a single provider price level has no frontier resources', () => {
  const rows = [resource('one', 2), resource('two', 2)];
  for (const row of rows) assert.equal(frontierEvidence(row, rows).status, 'non_frontier');
});
test('T9 d: enabled subsets do not replace the full provider catalog', () => {
  for (const enabled of [[catalog[1]], [catalog[0], catalog[1]], [catalog[2]]]) {
    for (const row of enabled) assert.equal(frontierEvidence(row, catalog).status, row.modelId === 'top' ? 'frontier' : 'non_frontier');
  }
  // Shipped price rows also preserve catalog context when enabled rows lack prices.
  const middle = { adapterId: 'codex', modelId: 'gpt-6.1-sol', intelligenceIndex: 60 };
  assert.equal(frontierEvidence(middle, [middle]).status, 'non_frontier');
});
test('T9 e: absent catalog and reference prices preserve the index fallback', () => {
  for (const [index, evidenceStatus, expected] of [[60, undefined, 'frontier'], [40, undefined, 'non_frontier'], [null, undefined, 'capability_unverified'], [60, 'unscored', 'capability_unverified']]) {
    assert.equal(frontierEvidence({ adapterId: 'unpriced', modelId: 'unknown', intelligenceIndex: index, evidenceStatus }).status, expected);
  }
});
test('T9 f: approval accepts middle-price Builder and rejects top-price Builder', () => {
  const strategy = model => ({ projectTeam: [{ role: 'Builder', model }] });
  assert.doesNotThrow(() => assertCompatibleProjectTeam(strategy(catalog[1]), catalog));
  assert.throws(() => assertCompatibleProjectTeam(strategy(catalog[2]), catalog), { code: 'role_incompatible', role: 'Builder' });
});
test('T9 migration: changed classes request reapproval without rewriting stored assignments', () => {
  for (const [role, model] of [['Builder', catalog[2]], ['Technical Lead', catalog[2]], ['Frontier Authority', catalog[1]]]) {
    const original = { status: 'active', projectTeam: [{ role, model }] };
    const before = JSON.stringify(original);
    const migrated = tierReapprovalDocument(original, catalog);
    assert.equal(migrated.reapprovalRequired, true);
    assert.match(migrated.projectTeam[0].migration.reason, /catalog_price_position/);
    assert.deepEqual(migrated.projectTeam[0].model, model);
    assert.equal(JSON.stringify(original), before);
  }
});

test('T9 migration: structural reform cannot silently replace a newly incompatible approved seat', async () => {
  const { runStructuralReform, structuralSnapshot } = await import('../src/global/team/team-recovery.js');
  const structure = structuralSnapshot({ roles: ['Builder'], teamProviders: ['synthetic-price'] });
  const original = { status: 'active', approvedAt: '2026-11-13', structure,
    projectTeam: [{ role: 'Builder', model: catalog[2] }] };
  let writes = 0, formations = 0;
  const result = await runStructuralReform({
    readStrategy: async () => original, migrationModels: catalog,
    currentStructure: async () => structuralSnapshot({ roles: ['Builder', 'Explorer'], teamProviders: ['synthetic-price'] }),
    form: async () => { formations++; return { projectTeam: [{ role: 'Builder', model: catalog[0], pool: [catalog[0]] }] }; },
    readLog: async () => ({}), writeLog: async () => { writes++; }, writeStrategy: async () => { writes++; },
    acquireLock: async () => ({ acquired: true })
  });
  assert.equal(result.outcome, 'kept-previous');
  assert.equal(result.reason, 'catalog_price_position_reapproval_required');
  assert.equal(formations, 0);
  assert.equal(writes, 0);
});

test('T9 lists: frontier entries follow every non-frontier entry, across evidence tiers', async () => {
  const { orderRole } = await import('../scripts/build-standard-team.mjs');
  const entries = [
    { model: { modelId: 'frontier' }, frontier: true, tier: 'A', cost: 1, position: 0 },
    { model: { modelId: 'ordinary' }, frontier: false, tier: 'C', cost: 2, position: 1 }
  ];
  assert.deepEqual(orderRole(entries).map(row => row.model.modelId), ['ordinary', 'frontier']);
});

test('T9 catalog hydration preserves a resource price when its index row has no price', () => {
  const top = resource('hydrated-top', 10, 49.2);
  const rows = [resource('cheap', 1), { ...top, priceInputPerMTok: null, priceOutputPerMTok: null }];
  assert.deepEqual(compatible(top, 'Builder', rows), { compatible: false, reason: 'frontier_labor' });
});
test('T9 superseded dated generations retain their own catalog price level', () => {
  const rows = [resource('generation-20260101', 10, 20), resource('generation', 4, 60)];
  assert.equal(frontierEvidence(rows[0], rows).status, 'frontier');
  assert.equal(frontierEvidence(rows[1], rows).status, 'non_frontier');
});
