// The service route (routeProjectExecution) under a negotiated kairo.launch-directive/v1. The directive comes from the real
// core decision over real scratch state; the service candidate is used only when it equals what the directive allows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, V1, ACTIVE, SOL, SONNET, HAIKU, LUNA } from './helpers.js';

const { createConversationService } = await import(new URL('../../src/global/team/service.js', import.meta.url).href);

function serviceFor(w) {
  const service = createConversationService({ homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, listRunRecords: async () => [], readUsageSamples: async () => [],
    now: () => Date.now(), teamProviders: ['codex', 'claude'] });
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: [SOL, LUNA, HAIKU, SONNET], eligibility: { codex: { ok: true }, claude: { ok: true } }, providerCapacity: {},
    modelEntitlement: {}, models: [SOL, LUNA, HAIKU, SONNET] } });
  return service;
}
const key = r => ({ decision: r.decision, provider: r.provider, model: r.model?.modelId ?? null });

test('service V1: a denial returns a wait with the directive attached and no provider', async () => {
  const w = await matrixWorld('svc-deny', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol'); await w.exhaust('claude', 'sonnet');
  const route = await serviceFor(w).routeProjectExecution('Builder', w.dirs.project, { launchProtocol: V1, originalProvider: 'codex' });
  assert.equal(route.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.equal(route.provider, null);
  assert.equal(route.launchDirective.row, 'P16');
});

test('service V1: a linked Reviewer that cannot be admitted waits for independent review', async () => {
  const w = await matrixWorld('svc-review');
  await w.writer('codex', 'sol'); await w.writer('claude', 'sonnet');
  const route = await serviceFor(w).routeProjectExecution('Reviewer', w.dirs.project, { launchProtocol: V1, originalProvider: 'claude', taskId: 'task-1' });
  assert.equal(route.decision, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal(route.launchDirective.row, 'P10');
});

test('service V1: a candidate on the right provider but another model than the directive target waits', async () => {
  const w = await matrixWorld('svc-match', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const v1 = await serviceFor(w).routeProjectExecution('Builder', w.dirs.project, { launchProtocol: V1, originalProvider: 'codex' });
  assert.equal(v1.launchDirective.action, 'redirect');
  assert.equal(v1.launchDirective.target.provider, 'claude');
  // The service picked claude/haiku, the core scorer claude/sonnet: the pair must match exactly, so the service waits.
  assert.equal(v1.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.match(v1.why, /differs from the directive/);
});

test('service V1: a candidate that differs from the directive target waits instead of launching', async () => {
  const w = await matrixWorld('svc-mismatch', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const service = serviceFor(w);
  // The service's own live snapshot says claude is unavailable, while the core cache still qualifies it: the two disagree.
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: [SOL, LUNA, HAIKU, SONNET], eligibility: { codex: { ok: true }, claude: { ok: false } }, providerCapacity: {},
    modelEntitlement: {}, models: [SOL, LUNA, HAIKU, SONNET] } });
  const v1 = await service.routeProjectExecution('Builder', w.dirs.project, { launchProtocol: V1, originalProvider: 'codex' });
  assert.equal(v1.launchDirective.target.provider, 'claude');
  assert.equal(v1.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.equal(v1.provider, null);
  assert.match(v1.why, /differs from the directive/);
});

test('service V1: an explicit contract_inactive envelope returns the legacy route unchanged', async () => {
  const w = await matrixWorld('svc-inactive', { team: BUILDER_TEAM });
  await w.setContract({ ...ACTIVE, enabled: false });
  const service = serviceFor(w);
  const legacy = await service.routeProjectExecution('Builder', w.dirs.project);
  const v1 = await service.routeProjectExecution('Builder', w.dirs.project, { launchProtocol: V1, originalProvider: 'codex' });
  assert.deepEqual(key(v1), key(legacy));
  assert.equal(v1.launchDirective, undefined);
});

test('service without negotiation never reaches the directive path while the contract has no activation record (S121)', async () => {
  const w = await matrixWorld('svc-legacy', { team: BUILDER_TEAM });
  await w.setContract({ ...ACTIVE, activation: undefined });
  const service = createConversationService({ homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, listRunRecords: async () => [], readUsageSamples: async () => [],
    now: () => Date.now(), teamProviders: ['codex', 'claude'], readTeamRoute: async () => { throw new Error('must not be called'); } });
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: [SOL], eligibility: { codex: { ok: true } }, providerCapacity: {}, modelEntitlement: {}, models: [SOL] } });
  const route = await service.routeProjectExecution('Builder', w.dirs.project, { taskId: 'task-1' });
  assert.ok(route.decision);
});

test('service V1: a candidate equal to the directive target (provider and model) is returned with the directive attached', async () => {
  const w = await matrixWorld('svc-exact', { team: BUILDER_TEAM });
  const service = serviceFor(w);
  // The service's live catalog agrees with the core scorer on the pair: only sol on codex is available to it.
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: [SOL], eligibility: { codex: { ok: true } }, providerCapacity: {}, modelEntitlement: {}, models: [SOL] } });
  const v1 = await service.routeProjectExecution('Builder', w.dirs.project, { launchProtocol: V1, originalProvider: 'codex' });
  assert.equal(v1.launchDirective.target.model, v1.model?.modelId, JSON.stringify([v1.decision, v1.why]));
  assert.equal(v1.decision, 'ROUTED');
  assert.equal(v1.provider, v1.launchDirective.target.provider);
});
