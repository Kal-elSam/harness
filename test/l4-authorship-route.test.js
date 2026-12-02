// 03A launch 4, unit 1 (S29, S31, S33): the effective authorship of a change (provider, requested, reported and served model, effort,
// execution and provenance) reaches the project router through its public path (resolveProjectRoute and readTeamRoute), instead of only the
// provider. Fixture tests in isolated homes with injected readers: they do not prove the operational guarantees of MA59 and MA60 (the fail-open
// of authorization checks on timeout and the surviving processes after bounded()), and no guarantee here that depends on the branches those
// findings affect (the hook paths of integrations/claude-code/kairo-router/hooks/register.ts) is declared accredited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { readEffectiveTaskAuthors } from '../src/global/team/default-team-bootstrap.js';
import { mk, sonnet, codexS, base, cacheWorld, linkedAuthorship, activeGate } from './l4-world.test.js';

const author = (extra = {}) => ({ provider: 'codex', requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, executionId: 'exec-1',
  provenance: { source: ['ledger'], servedIdentity: 'unconfirmed' }, ...extra });

test('the effective authorship of the change rides on the route record with provider, model, effort, execution and provenance', () => {
  const effectiveAuthors = { authors: [author()], complete: true, gaps: [] };
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', reviewRisks: ['security'], effectiveAuthors });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-sonnet-5-5');
  assert.deepEqual(route.authorship, { complete: true, gaps: [], authors: [author()] });
});

test('a reviewer that is the model the effective authorship says ran is refused as a self review, with no provider exclusion at all', () => {
  const effectiveAuthors = { authors: [author({ provider: 'claude', requestedModelId: 'claude-opus-5-5', reportedModelId: 'claude-sonnet-5-5' })], complete: true, gaps: [] };
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', effectiveAuthors });
  assert.notEqual(route.model?.modelId, 'claude-sonnet-5-5', 'the approved reviewer seat is the model that ran the work');
  const refused = route.rejections.find(entry => entry.model === 'claude-sonnet-5-5');
  assert.equal(refused.reasonCode, 'self_review');
  assert.match(refused.detail, /a model never reviews its own work/);
});

test('the requested model alone never counts as the served one: the author keeps the identities apart and invents no served model', async () => {
  const authorship = { taskIdStatus: 'linked', coverage: 'window', unknownProviderWriters: 0, relatedAnomalies: [], excludedProviders: ['codex'],
    writers: [{ provider: 'codex', executionId: 'exec-1', source: ['trace'], requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, servedIdentity: 'unconfirmed' }] };
  const read = await readEffectiveTaskAuthors({ homeDir: '/nonexistent', projectRoot: '/nonexistent', taskId: 'task-1', role: 'Reviewer' }, { readTaskAuthorship: async () => authorship });
  assert.equal(read.complete, true);
  assert.deepEqual(read.authors, [{ provider: 'codex', requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, executionId: 'exec-1',
    provenance: { source: ['trace'], servedIdentity: 'unconfirmed' } }]);
});

test('previous behavior: with no effective authorship the review route is the one it was (presumed Builder author, preferred level, no authorship record)', () => {
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', reviewRisks: ['security'] });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-sonnet-5-5');
  assert.deepEqual(route.reviewIndependence, { level: 'preferred', authors: [{ provider: 'codex', modelId: 'codex-s' }], risks: ['security'] });
  assert.equal(route.authorship, undefined);
});

// ---- the public path: kairo team route (readTeamRoute) reads the authorship of the linked task and hands it to the router -----------------------

test('team route reads the effective authorship of the linked task and the route carries it (ledger provider, requested model, effort, execution, provenance)', async t => {
  const route = await cacheWorld(t);
  const authorship = linkedAuthorship();
  const answer = await route({ role: 'Reviewer', taskId: 'task-1', admissionContract: 1, reviewRisks: ['security'] }, { evaluateReviewAdmission: activeGate(authorship), readTaskAuthorship: async () => authorship });
  assert.equal(answer.decision, 'ROUTED', answer.why);
  assert.equal(answer.model.modelId, 'claude-sonnet-5-5');
  assert.deepEqual(answer.authorship, { complete: true, gaps: [], authors: [{ provider: 'codex', requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null,
    executionId: 'exec-1', provenance: { source: ['ledger'], servedIdentity: 'unconfirmed' } }] });
});

test('previous behavior: a team route with no task keeps its answer and reads no authorship', async t => {
  const route = await cacheWorld(t);
  let reads = 0;
  const answer = await route({ role: 'Reviewer' }, { readTaskAuthorship: async () => { reads++; return linkedAuthorship(); } });
  assert.equal(answer.decision, 'ROUTED', answer.why);
  assert.equal(answer.authorship, undefined);
  assert.equal(reads, 0);
});
