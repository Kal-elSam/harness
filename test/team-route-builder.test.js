import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, withClaudeAccess } from './team-route-fixture.test.js';
import { createConversationService } from '../src/global/team/service.js';
import { readTeamRoute, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { modelRoleCompatibility } from '../src/global/intelligence/role-registry.js';
import { paceQuotaWindows, providersWithUnusedQuota } from '../src/global/intelligence/quota-pacing.js';

const HOUR = 3600000;
// Codex 5h window, 2h before reset (60% elapsed): 30% left burns out early, 90% left sits unused.
const PACING = { tight: 30, unused: 90 };

async function route(t, { path, role, pacing, frontierOnly = false, provider, manualPick }) {
  const f = await fixture(t);
  const now = Date.now();
  const model = (adapterId, modelId, codingIndex, cost, utility, intelligenceIndex = Math.min(codingIndex, 50)) => ({
    adapterId, modelId, accessMode: 'automatic', intelligenceIndex,
    codingIndex, priceInputPerMTok: cost, priceOutputPerMTok: cost, utility
  });
  const assigned = model('claude', 'claude-haiku-5-5', 100, .1, 4);
  // Pin the authority-only fixture to the provider's highest known list-price level.
  const astra = model('codex', 'gpt-6-astra', 95, 30, 3, 60);
  const terra = model('codex', 'gpt-5.6-terra', 90, 1, 2);
  // Codex needs a real standard band (Sol) now that a missing standard band steps down to light, not up to Astra (S6).
  const sol = model('codex', 'gpt-6.1-sol', 92, 3, 2.5);
  const luna = model('codex', 'gpt-6-luna', 10, .05, .1);
  if (frontierOnly) {
    terra.modelId = 'gpt-6.1-terra';
    terra.codingIndex = 56;
    sol.codingIndex = 57;
  }
  const models = [assigned, astra, terra, sol, ...(frontierOnly ? [luna] : [])];
  assert.deepEqual(modelRoleCompatibility(astra, 'Builder', models), { compatible: false, reason: 'frontier_labor' });
  assert.equal(modelRoleCompatibility(sol, role, models).compatible, true);
  const strategy = { ...f.strategy, roleCapabilities: { [role]: { required: ['coding'], optional: [] } },
    projectTeam: [{ role, model: assigned, assignmentSource: 'recommended' }] };
  await writeProjectStrategy(f.home, f.cwd, strategy);
  const codexWindows = pacing === 'unknown' ? [] : paceQuotaWindows({ windows: [{ name: '5h',
    remainingPercent: PACING[pacing], resetsAt: (now + 2 * HOUR) / 1000 }] }, now);
  const providerCapacity = { claude: { quotaRemainingPercent: 0, quotaWindows: [] },
    codex: { quotaRemainingPercent: PACING[pacing] ?? 80, quotaWindows: codexWindows } };
  const eligibility = { claude: { ok: false, reason: 'quota blocked' }, codex: { ok: true } };
  if (path === 'service') {
    const service = createConversationService({ homeDir: f.home, resolveRoot: async () => f.cwd,
      readProjectStrategy: async () => strategy, listRunRecords: async () => [],
      readUsageSamples: async () => [], now: () => now });
    service.snapshot = async () => ({ modelIntelligence: { scoredAll: models, eligibility, providerCapacity, modelEntitlement: withClaudeAccess({ models }).modelEntitlement } });
    return service.routeProjectExecution(role, f.cwd);
  }
  await f.cache({ roles: { [role]: { pool: frontierOnly ? [astra] : models } }, models, eligibility, providerCapacity, generatedAt: now });
  return readTeamRoute({ homeDir: f.home, cwd: f.cwd, role, provider }, { readUsageSamples: async () => [], now: () => now,
    readManualPicks: async () => manualPick ? { codex: { [role]: manualPick } } : {} });
}

for (const path of ['service', 'cache']) {
  for (const role of ['Builder', 'Frontend Builder']) {
    for (const pacing of ['tight', 'unknown']) {
      test(`${path} ${role} takes the cheapest qualified model when quota is ${pacing}`, async t => {
        const r = await route(t, { path, role, pacing });
        assert.equal(r.decision, 'ROUTED', JSON.stringify(r));
        assert.equal(r.provider, 'codex');
        assert.equal(r.model.modelId, 'gpt-5.6-terra');
      });
    }
    test(`${path} ${role} keeps the tier-band model when quota would sit unused`, async t => {
      const r = await route(t, { path, role, pacing: 'unused' });
      assert.equal(r.decision, 'ROUTED', JSON.stringify(r));
      assert.equal(r.model.modelId, 'gpt-6.1-sol', 'the standard band member, never Astra');
    });
  }
  for (const pacing of ['tight', 'unused', 'unknown']) {
    test(`${path} Explorer stays inside its provider's light price band when quota is ${pacing}`, async t => {
      const r = await route(t, { path, role: 'Explorer', pacing });
      assert.equal(r.decision, 'ROUTED', JSON.stringify(r));
      assert.equal(r.provider, 'codex');
      assert.equal(r.model.modelId, 'gpt-5.6-terra', 'a light role stays inside its provider light price band at distribution (evidence-standard-team S19)');
    });
  }
}

// Claude capacity windows carry /usage labels; recorded samples are always '5h' or 'weekly'.
async function claudeRoute(t, path) {
  const f = await fixture(t);
  const now = Date.now();
  const model = (modelId, cost, intelligenceIndex) => ({ adapterId: 'claude', modelId, accessMode: 'automatic', intelligenceIndex,
    codingIndex: 95, priceInputPerMTok: cost, priceOutputPerMTok: cost, utility: 1 });
  const top = model('claude-opus-1-4', 10, 60), cheap = model('claude-sonnet-1-3', 1, 50);
  const assigned = { adapterId: 'codex', modelId: 'gpt-x', accessMode: 'automatic', intelligenceIndex: 50, codingIndex: 95, priceInputPerMTok: 1, priceOutputPerMTok: 1, utility: 0 };
  const models = [assigned, top, cheap];
  const strategy = { ...f.strategy, roleCapabilities: { Builder: { required: ['coding'], optional: [] } },
    projectTeam: [{ role: 'Builder', model: assigned, assignmentSource: 'recommended' }] };
  await writeProjectStrategy(f.home, f.cwd, strategy);
  // 60% left, 2h before reset: the window average alone projects unused quota.
  const quotaWindows = paceQuotaWindows({ windows: [{ name: 'Current session', remainingPercent: 60, resetsAt: (now + 2 * HOUR) / 1000 },
    { name: 'Current week (all models)', remainingPercent: 90, resetsAt: (now + 72 * HOUR) / 1000 }] }, now);
  const reset = Date.parse(quotaWindows[0].resetsAtIso);
  // Recent burn: 100% to 60% within the last hour makes the blended projection tight.
  const rows = [100, 60].map((remainingPercent, i) => ({ provider: 'claude', window: '5h', remainingPercent, resetsAt: reset, timestamp: now - (1 - i) * HOUR }));
  const readUsageSamples = async (_home, provider) => provider === 'claude' ? rows : [];
  const providerCapacity = { claude: { quotaRemainingPercent: 60, quotaWindows }, codex: { quotaRemainingPercent: 0, quotaWindows: [] } };
  const eligibility = { claude: { ok: true }, codex: { ok: false, reason: 'quota blocked' } };
  if (path === 'service') {
    const service = createConversationService({ homeDir: f.home, resolveRoot: async () => f.cwd,
      readProjectStrategy: async () => strategy, listRunRecords: async () => [], readUsageSamples, now: () => now });
    service.snapshot = async () => ({ modelIntelligence: { scoredAll: models, eligibility, providerCapacity, modelEntitlement: withClaudeAccess({ models }).modelEntitlement } });
    return service.routeProjectExecution('Builder', f.cwd);
  }
  await f.cache({ roles: { Builder: { pool: models } }, models, eligibility, providerCapacity, generatedAt: now });
  return readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder' }, { readUsageSamples, now: () => now });
}
for (const path of ['service', 'cache']) {
  test(`${path} Claude-labelled windows count recorded recent burn for Builder`, async t => {
    const r = await claudeRoute(t, path);
    assert.equal(r.decision, 'ROUTED', JSON.stringify(r));
    assert.equal(r.model.modelId, 'claude-sonnet-1-3');
  });
  // S21: the migrated Architect leads the design cell, so it keeps its strongest non-frontier band model, never Astra.
  test(`${path} Architect keeps its non-frontier band model, which is not the cheapest`, async t => {
    const r = await route(t, { path, role: 'Architect', pacing: 'tight' });
    assert.equal(r.decision, 'ROUTED', JSON.stringify(r));
    assert.equal(r.model.modelId, 'gpt-6.1-sol');
  });
}

test('an exhausted-marked provider with healthy windows is not counted as unused', () => {
  const now = Date.now();
  const quotaWindows = paceQuotaWindows({ windows: [{ name: '5h', remainingPercent: 90, resetsAt: (now + 2 * HOUR) / 1000 }] }, now);
  const unused = providersWithUnusedQuota({ a: { quotaWindows }, b: { quotaWindows, exhaustion: { reason: 'limit' } } }, [], now);
  assert.deepEqual([...unused], ['a']);
});

test('a routing cache from the previous schema reads as stale', async t => {
  const f = await fixture(t);
  assert.equal(ROUTING_INPUT_CACHE_SCHEMA, 'kairo.routing-input-cache/v2');
  await f.cache({ schema: 'kairo.routing-input-cache/v1' });
  const r = await readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder' });
  assert.equal(r.decision, 'STALE');
});

for (const path of ['service', 'cache']) {
  test(`${path} Backend Builder uses Sol or Terra with Claude reserve and a frontier-only cached pool`, async t => {
    const r = await route(t, { path, role: 'Backend Builder', pacing: 'tight', frontierOnly: true });
    assert.equal(r.decision, 'ROUTED', JSON.stringify(r));
    assert.equal(r.provider, 'codex');
    assert.ok(['gpt-6.1-sol', 'gpt-6.1-terra'].includes(r.model.modelId), JSON.stringify(r));
    assert.match(r.why, /cheapest qualified|re-routed/);
    assert.doesNotMatch(r.why, /demanding price band/);
  });
}

// B1: forcing a provider narrows selection, not the catalog used for pricing.
test('B1 provider-forced Backend Builder preserves a manual Sol pick above Terra', async t => {
  const r = await route(t, { path: 'cache', role: 'Backend Builder', pacing: 'unused', frontierOnly: true,
    provider: 'codex', manualPick: { adapterId: 'codex', model: 'gpt-6.1-sol' } });
  assert.equal(r.decision, 'ROUTED', JSON.stringify(r));
  assert.equal(r.model.modelId, 'gpt-6.1-sol');
  assert.equal(r.assignmentSource, 'manual');
});
