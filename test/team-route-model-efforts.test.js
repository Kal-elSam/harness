// Official Team Readiness T7 carry-over (C3 on the route path): the effort a routed role carries comes from the routed model's
// own effort list when a source declares one, never from a level the model does not list; a model with no declared list keeps
// the static provider fallback. Offline: scratch HOME, a stored Codex model/list fixture, the real `kairo team route` process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fixture, tree } from './team-route-fixture.test.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { scoredModels } from './helpers/synthetic-evidence.js';

// The cached models and role pools carry benchmark evidence the scorer qualifies (03B: an approved seat is not a qualified model).
const cacheScored = f => f.cache({ models: scoredModels(f.inputs.models), roles: { Builder: { pool: scoredModels(f.inputs.roles.Builder.pool) } } });

async function storeCodexList(home, rows) {
  await writeFile(harnessHomePaths(home).codexModelsLastGoodPath, JSON.stringify({ savedAt: Date.now(), models: rows }));
}

test('a routed model that lists its efforts gets an effort from its own list, never an unlisted level', async (t) => {
  const f = await fixture(t);
  // The Builder is a standard role (base medium); this model does not list medium, so the nearest listed level at or above is high.
  await storeCodexList(f.home, [{ id: 'gpt-a', displayName: 'gpt-a', supportedReasoningEfforts: ['high', 'xhigh'] }]);
  await cacheScored(f);
  const before = await tree(f.home);
  const result = f.cli('--role', 'Builder');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'codex');
  assert.equal(route.model.modelId, 'gpt-a');
  assert.equal(route.effort, 'high', 'the route never names medium, which gpt-a does not list');
  assert.match(route.effortReason, /Builder effort high/);
  assert.deepEqual(await tree(f.home), before, 'the route writes nothing');
});

test('tight quota lowers the effort only within the model list', async (t) => {
  const f = await fixture(t);
  f.inputs.providerCapacity = { codex: { quotaRemainingPercent: 20 }, claude: { quotaRemainingPercent: 20 } };
  await storeCodexList(f.home, [{ id: 'gpt-a', displayName: 'gpt-a', supportedReasoningEfforts: ['high', 'xhigh'] }]);
  await cacheScored(f);
  const route = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'gpt-a');
  assert.equal(route.effort, 'high', 'low is not listed: the cheapest listed level is the floor');
});

test('a routed model with no declared list keeps the static provider fallback', async (t) => {
  const f = await fixture(t);
  // The stored list names the model without efforts: no list is declared, so the static levels apply exactly as before.
  await storeCodexList(f.home, [{ id: 'gpt-a', displayName: 'gpt-a' }]);
  await cacheScored(f);
  const route = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'gpt-a');
  assert.equal(route.effort, 'medium');
});
