import test from 'node:test';
import assert from 'node:assert/strict';
import { proposalWorld } from './helpers/team-proposal-world.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { buildProjectStrategy } from '../src/global/team/project-strategy.js';
import { buildAiTeam } from '../src/global/intelligence/model-intelligence.js';

const roles = ['Explorer', 'Technical Lead', 'Builder', 'Test Author', 'Docs Writer', 'Refactorer', 'Reviewer', 'Security Reviewer'];
const models = ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'claude-sonnet-5-5'].map((modelId, index) => ({
  adapterId: index === 3 ? 'claude' : 'codex', modelId, displayName: modelId,
  intelligenceIndex: 90 - index * 6, codingIndex: 90 - index * 6,
  priceInputPerMTok: [10, 2, 1, .5][index], priceOutputPerMTok: [10, 2, 1, .5][index], accessMode: 'automatic'
}));
const analyst = { model: models[3], selectionSource: 'manual' };
// S21 keeps frontier models off cell leads (team-formation-tiers.test.js); these fixtures pin cap and demand-floor
// mechanics for the demanding analysis seat, so the Technical Lead is registered without the lead restriction.
function pinnedCatalog(floor) {
  const catalog = loadProjectRoleCatalog({ projectRoot: '/nonexistent-cap-fixture' });
  catalog.registry['Technical Lead'] = { ...catalog.registry['Technical Lead'], cellLead: false, ...(floor ? { floor } : {}) };
  return catalog;
}

async function analyze({ demandAssessment, catalog, modelRows = models } = {}) {
  const world = proposalWorld({ strategy: null });
  const profile = {
    projectName: 'cap-fixture', fingerprint: 'cap-fixture', stack: ['Node.js'],
    architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [],
    roleRequirements: roles.map(role => ({ role, capabilities: ['reasoning', 'coding'], reason: 'fixture' }))
  };
  let calls = 0;
  const service = world.createService({
    now: () => Date.parse('2026-10-23T12:00:00Z'),
    computeProjectProfile: async () => profile,
    probeGentle: async () => ({ state: 'available' }),
    ...(catalog ? { loadProjectRoleCatalog: () => catalog } : {}),
    buildSanitizedSnapshot: async () => ({
      snapshotRoot: '/tmp/offline-cap-snapshot', filesCopied: 1, secretsRedacted: 0,
      copiedFiles: ['src/index.js'], excludedPrivatePaths: [], cleanup: async () => {}
    }),
    createBootstrapAnalyzerAdapter: () => ({
      checkEligibility: async () => ({ eligible: true, isolation: 'verified' }),
      analyze: async () => {
        calls++;
        return { status: 'answered', answer: JSON.stringify({
          architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [],
          workflowNeeds: [], uncertainties: [], evidenceReferences: ['src/index.js'],
          recommendedRoleNeeds: roles.map(role => ({ role, capabilities: ['reasoning', 'coding'],
            reason: 'Required for implementation', evidence: ['src/index.js'] })),
          ...(demandAssessment ? { demandAssessment } : {})
        }) };
      }
    })
  });
  service.snapshot = async () => ({ modelIntelligence: {
    scoredAll: modelRows, eligibility: { codex: { ok: true }, claude: { ok: true } }, registry: null
  } });
  const preflight = await service.preflightProject({ cwd: '/repo' });
  await service.runBootstrapAnalysis({ cwd: '/repo', ...preflight, analyst });
  return { service, store: world.store, calls: () => calls };
}

function assertCap(strategy) {
  const cap = Math.ceil(strategy.projectTeam.length / models.length);
  const loads = new Map();
  for (const entry of strategy.projectTeam) {
    assert.ok(entry.model, `${entry.role} must be assigned`);
    const key = entry.model.modelId;
    const assigned = loads.get(key) ?? [];
    assigned.push(entry);
    loads.set(key, assigned);
  }
  for (const [model, entries] of loads) {
    // Hard cap (owner decision of 2026-11-17): there is no explained exception; an unfillable seat is reported incomplete instead.
    assert.ok(entries.length <= cap, `${model} has ${entries.length} roles, cap ${cap}`);
    assert.ok(entries.every(entry => !/Strict model cap \(\d+\) exceeded|cap \(\d+\) exception|every qualified model is full/i.test(entry.reason ?? '')), `${model} carries an overflow exception sentence`);
  }
}

test('S15/T21: offline analyze persists a capped draft and rebuild preserves assignments', async () => {
  const { service, store, calls } = await analyze({ catalog: pinnedCatalog() });
  const draft = structuredClone(store.strategy);
  assertCap(draft);
  const rebuilt = await service.rebuildProjectTeam({ cwd: '/repo', yes: true });
  assert.equal(rebuilt.changed, false, JSON.stringify(rebuilt.roles));
  assert.deepEqual(rebuilt.phasePlan.idealTeam, draft.projectTeam);
  assert.deepEqual(store.strategy.projectTeam, draft.projectTeam);
  assert.equal(calls(), 1, 'rebuild must not call the analyst');
});

test('S15: rebuild preserves the analyzed Astra assignments instead of silently lowering verified demand', async () => {
  const catalog = pinnedCatalog(.88);
  const demandAssessment = {
    productPurpose: 'Review an autonomous execution engine.',
    riskCategories: Object.fromEntries(['actionsAndSecurity', 'money', 'personalData', 'realtimeConcurrency', 'aiIntegration', 'domainComplexity']
      .map(name => [name, { level: 5, evidence: ['src/index.js'] }]))
  };
  // S3: only Astra stays frontier (II 90, analysis seats); the others sit under the 54.5 cutoff so labor roles keep eligible models.
  // Hard model cap: three seats clear the .88 demand floor, so two frontier models are needed to hold them within the cap of 2.
  const modelRows = [...models.map((model, index) => ({ ...model,
    intelligenceIndex: [90, 50, 50, 50][index], codingIndex: [90, 64, 62, 61][index],
    gpqa: [90, 64, 62, 61][index] / 100, hle: [90, 64, 62, 61][index] / 100
  })), { ...models[3], modelId: 'claude-frontier-b', displayName: 'claude-frontier-b', intelligenceIndex: 90, codingIndex: 90, gpqa: .9, hle: .9 }];
  const { service, store, calls } = await analyze({ demandAssessment, catalog, modelRows });
  const draft = structuredClone(store.strategy);
  const frontierHeld = draft.projectTeam.filter(entry => ['gpt-6-astra', 'claude-frontier-b'].includes(entry.model?.modelId)).map(entry => entry.role);
  for (const role of ['Technical Lead', 'Reviewer', 'Security Reviewer']) assert.ok(frontierHeld.includes(role), `${role} stays on a frontier model`);
  assert.ok(draft.projectTeam.filter(entry => entry.model?.modelId === 'gpt-6-astra').length <= 2, 'Astra holds at most 2 roles');
  // S3/S4a: Builder is bounded labor, so the frontier Astra is barred from it even under verified demand.
  assert.notEqual(draft.projectTeam.find(entry => entry.role === 'Builder').model?.modelId, 'gpt-6-astra');
  assertCap(draft);
  const rebuilt = await service.rebuildProjectTeam({ cwd: '/repo', yes: true });
  assert.equal(rebuilt.changed, false, JSON.stringify(rebuilt.roles));
  assert.deepEqual(rebuilt.phasePlan.idealTeam, draft.projectTeam);
  assert.deepEqual(store.strategy.projectTeam, draft.projectTeam);
  // A pre-T28 stored analysis has only the summary. Its verified levels
  // still carry the same demand; rebuilding must not reset them to .60.
  delete store.strategy.analysisInputs;
  const legacy = await service.rebuildProjectTeam({ cwd: '/repo', yes: true });
  assert.equal(legacy.changed, false, JSON.stringify(legacy.roles));
  assert.deepEqual(legacy.phasePlan.idealTeam, draft.projectTeam);
  assert.equal(calls(), 1);
});

test('S15: rebuild uses project role metadata even without a demand assessment', async () => {
  const catalog = pinnedCatalog(.88);
  const { service, store } = await analyze({ catalog });
  const draft = structuredClone(store.strategy);
  assert.equal(draft.projectTeam.find(entry => entry.role === 'Technical Lead').decisionEvidence.requiredFloor, .88);
  const rebuilt = await service.rebuildProjectTeam({ cwd: '/repo', yes: true });
  assert.deepEqual(rebuilt.phasePlan.idealTeam, draft.projectTeam);
});

// Hard model cap (owner decision of 2026-11-17): the cap is never exceeded by an explained exception. A valid composition is
// searched first (qualified alternatives, then moving an earlier seat); without one the seat is reported incomplete.
const capEligibility = { codex: { ok: true }, claude: { ok: true } };
const capRoleIds = ['Explorer', 'Architect', 'Verifier', 'Debugger (fix)', 'Test Runner', 'Debugger (diagnosis)', 'Test Designer', 'Frontend Builder', 'Backend Builder', 'Planner', 'DevOps', 'Refactorer', 'Documenter'];
const capProfile = { fingerprint: 'synthetic', roleRequirements: capRoleIds.map(role => ({ role, capabilities: ['reasoning'] })) };
const capAnalyst = { model: { adapterId: 'codex', modelId: 'm1' }, selectionSource: 'manual' };
const capFleet = quality => quality.map((score, i) => ({
  adapterId: i % 2 ? 'claude' : 'codex', modelId: `m${i + 1}`, displayName: `m${i + 1}`,
  intelligenceIndex: Math.min(score, 50), codingIndex: score, gpqa: score / 100, hle: score / 100
}));
const loadsOf = team => team.reduce((counts, entry) => entry.model ? { ...counts, [entry.model.modelId]: (counts[entry.model.modelId] ?? 0) + 1 } : counts, {});

test('hard cap (a): one qualified model for many roles never exceeds the cap; the other seats are incomplete with restriction and candidates', () => {
  const scored = capFleet([100, 40, 40, 40, 40, 40, 40, 40]);
  const strategy = buildProjectStrategy(capProfile, { scoredAll: scored, eligibility: capEligibility }, capAnalyst);
  assert.equal(Math.max(...Object.values(loadsOf(strategy.projectTeam))), 2, JSON.stringify(loadsOf(strategy.projectTeam)));
  for (const team of [strategy.qualityTeam, strategy.efficientTeam, strategy.projectTeam]) {
    assert.ok(Math.max(...Object.values(loadsOf(team))) <= 2);
    assert.ok(team.every(entry => !/Strict model cap \(\d+\) exceeded|cap \(\d+\) exception|every qualified model is full/i.test(entry.reason ?? '')));
  }
  const incomplete = strategy.projectTeam.filter(entry => !entry.model);
  assert.ok(incomplete.length > 0, 'seats nobody qualified for within the cap stay incomplete');
  for (const entry of strategy.qualityTeam.filter(peer => !peer.model)) {
    assert.match(entry.reason, /Strict model cap \(2\)/);
    const discarded = entry.selection.evaluated.find(row => row.modelId === 'm1');
    assert.equal(discarded.blockedBy, 'model_cap', 'the only qualified model is listed with the cap as its discard reason');
  }
  // The team result itself carries the violated restriction and each discarded candidate with its reason.
  const team = buildAiTeam(scored, capEligibility, null, undefined, { strictModelCap: true });
  const blocked = team.filter(entry => entry.failureCode === 'model_cap');
  assert.ok(blocked.length > 0);
  for (const entry of blocked) {
    assert.equal(entry.primary, null);
    assert.equal(entry.assignmentState, 'blocked');
    assert.match(entry.restriction, /Strict model cap \(\d+\)/);
    assert.ok(entry.discardedCandidates.length >= 1 && entry.discardedCandidates.every(row => row.candidateKey && row.reason));
    assert.ok(entry.discardedCandidates.some(row => /model cap/.test(row.reason)), 'the full qualified model is discarded for the cap');
  }
});

// D1 (2026-12-07): the efficient Builder takes the cheap Claude model, so the reviews need the only Codex model. gpt-6-astra is the one
// independent model; the greedy order also gives it the Technical Lead, three roles, and the repair moves that earlier seat.
const repairRows = [['codex', 'gpt-6-astra', 90, 10], ['claude', 'claude-sonnet-5-5', 75, .5], ['claude', 'claude-opus-5-5', 85, 5]]
  .map(([adapterId, modelId, score, price]) => ({ adapterId, modelId, displayName: modelId, intelligenceIndex: score, codingIndex: score,
    priceInputPerMTok: price, priceOutputPerMTok: price, accessMode: 'automatic' }));

test('hard cap (b): a valid alternative composition keeps the cap and the team complete', async () => {
  for (const modelRows of [models, repairRows]) {
    const { store } = await analyze({ catalog: pinnedCatalog(), modelRows });
    const team = structuredClone(store.strategy).projectTeam;
    assert.ok(team.every(entry => entry.model), 'no incomplete seat when a valid composition exists');
    assert.ok(Math.max(...Object.values(loadsOf(team))) <= 2, JSON.stringify(loadsOf(team)));
  }
  // The greedy order left the only independent model with three roles; an earlier seat moved to a qualified model.
  const { store } = await analyze({ catalog: pinnedCatalog(), modelRows: repairRows });
  const team = structuredClone(store.strategy).projectTeam;
  const moved = team.find(entry => /Strict model cap repair: moved from gpt-6-astra/.test(entry.reason ?? ''));
  assert.ok(moved, 'the moved seat explains the reassignment');
  assert.notEqual(moved.model.modelId, 'gpt-6-astra');
  assert.equal(loadsOf(team)['gpt-6-astra'], 2);
});

test('hard cap (c): provider independence still holds in the repaired composition', async () => {
  const { store } = await analyze({ catalog: pinnedCatalog(), modelRows: repairRows });
  const team = structuredClone(store.strategy).projectTeam;
  const builderProvider = team.find(entry => entry.role === 'Builder').model.adapterId;
  for (const role of ['Reviewer', 'Security Reviewer']) {
    assert.notEqual(team.find(entry => entry.role === role).model.adapterId, builderProvider, `${role} keeps a different provider than the Builder`);
  }
});

test('hard cap: an incomplete independent-review seat throws with the restriction and the discarded candidates, keeping the generic prefix', async () => {
  // Only Astra clears the raised floors and the Reviewer must be independent of the Claude Builder: Astra would need 3 roles, cap 2.
  const demandAssessment = {
    productPurpose: 'Review an autonomous execution engine.',
    riskCategories: Object.fromEntries(['actionsAndSecurity', 'money', 'personalData', 'realtimeConcurrency', 'aiIntegration', 'domainComplexity']
      .map(name => [name, { level: 5, evidence: ['src/index.js'] }]))
  };
  const modelRows = models.map((model, index) => ({ ...model,
    intelligenceIndex: [90, 50, 50, 50][index], codingIndex: [90, 64, 62, 61][index],
    gpqa: [90, 64, 62, 61][index] / 100, hle: [90, 64, 62, 61][index] / 100
  }));
  await assert.rejects(analyze({ demandAssessment, catalog: pinnedCatalog(.88), modelRows }), error => {
    assert.equal(error.code, 'reviewer_independence');
    // L8 (owner decision): among review roles of equal criticality the Reviewer is seated first, so the review role the cap leaves
    // incomplete is the Security Reviewer; the analysis still fails loudly (a required security review is never dropped silently).
    assert.match(error.message, /^Security Reviewer needs a different provider than every Builder/, 'the existing prefix is kept for the incomplete review role');
    assert.match(error.message, /Strict model cap \(2\)/);
    assert.match(error.message, /Discarded candidates: .*codex::gpt-6-astra \(model cap \(2 of 2 roles used\)\)/);
    assert.match(error.restriction, /Strict model cap \(2\)/);
    assert.ok(error.discardedCandidates.every(candidate => candidate.candidateKey && candidate.reason));
    return true;
  });
});
