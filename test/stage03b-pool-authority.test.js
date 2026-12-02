// Stage 03B unit B1 (odd/tasks/runtime-stage-03.md 03B-L1, 03B-L2): a role pool is computed only over candidates of the authorized providers
// (teamProviders), before qualification and before the price band, the way buildProjectStrategy filters. Synthetic, deterministic: no
// provider process, no network, no probe, no home. The catalog holds claude, codex and two synthetic external providers whose rows are the
// cheapest of every role.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { routingCacheInputs, authorizedRolePool } from '../src/global/team/service.js';
import { buildProjectStrategy } from '../src/global/team/project-strategy.js';
import { PROVIDER_AUTHORIZATION_GATE, PROVIDER_NOT_IN_TEAM, providerAuthority } from '../src/global/team/approval-authority.js';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const row = (adapterId, modelId, price, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8, priceInputPerMTok: price, priceOutputPerMTok: price, utility: 1, ...extra });
const CATALOG = [row('ext-one', 'ext-one-cheap', .01), row('ext-two', 'ext-two-cheap', .02),
  row('claude', 'claude-a', 10), row('claude', 'claude-b', 10), row('codex', 'codex-a', 10), row('codex', 'codex-b', 10)];
const EXTERNAL = ['ext-one', 'ext-two'];
const AUTHORIZED = ['claude', 'codex'];
const eligibility = { claude: { ok: true }, codex: { ok: true }, 'ext-one': { ok: true }, 'ext-two': { ok: true } };
const ROLES = ['Builder', 'Reviewer'];
const roleCapabilities = Object.fromEntries(ROLES.map(role => [role, { required: ['reasoning'] }]));
const strategyOf = extra => ({ approvedAt: null, projectTeam: ROLES.map(role => ({ role, model: CATALOG.find(model => model.adapterId === 'claude') })), roleCapabilities, ...extra });
const inputs = (teamProviders, extra = {}) => routingCacheInputs({ strategy: strategyOf(), teamSelectionPool: CATALOG, eligibility, registry: null, scoredAll: CATALOG,
  ...(teamProviders ? { teamProviders } : {}), ...extra });
const providersOf = pool => [...new Set(pool.map(entry => entry.adapterId))].sort();

test('P1: routingCacheInputs computes every role pool over the authorized providers only', () => {
  const cache = inputs(AUTHORIZED);
  for (const role of ROLES) {
    const pool = cache.roles[role].pool;
    assert.ok(pool.length > 0, `${role}: the pool is not empty`);
    assert.deepEqual(providersOf(pool), AUTHORIZED, `${role}: only claude and codex`);
  }
  // The default policy is the existing one (TEAM_PROVIDERS: claude and codex): the same answer with no argument.
  for (const role of ROLES) assert.deepEqual(providersOf(inputs().roles[role].pool), AUTHORIZED);
});

test('P2: an authorized external provider enters the pools (pin)', () => {
  const cache = inputs([...AUTHORIZED, 'ext-one']);
  for (const role of ROLES) {
    const pool = cache.roles[role].pool;
    assert.deepEqual(providersOf(pool), ['claude', 'codex', 'ext-one']);
    assert.equal(pool.some(entry => entry.adapterId === 'ext-two'), false, 'the other external provider stays out');
  }
});

test('P3: the excluded rows name the authorization gate and reason for each removed provider', () => {
  const cache = inputs(AUTHORIZED);
  for (const role of ROLES) {
    const excluded = cache.roles[role].excluded;
    assert.deepEqual(excluded.map(entry => entry.adapterId).sort(), EXTERNAL, `${role}: one row per removed candidate`);
    for (const entry of excluded) {
      assert.equal(entry.gate, PROVIDER_AUTHORIZATION_GATE);
      assert.equal(entry.passed, false);
      assert.equal(entry.reason, PROVIDER_NOT_IN_TEAM);
      assert.equal(entry.reason, 'provider_not_in_team', 'the existing reason code of the generation diagnostics, not a new one');
      assert.match(entry.detail, /not an authorized team provider/);
      assert.equal(entry.candidateKey, `${entry.adapterId}::${entry.modelId}`);
    }
  }
  // Nothing is reported when nothing is removed; the helper both pool sites share says the same.
  assert.equal(inputs([...AUTHORIZED, ...EXTERNAL]).roles.Builder.excluded, undefined);
  const direct = authorizedRolePool({ role: 'Builder', models: CATALOG, eligibility, registry: null, roleCapabilities }, AUTHORIZED);
  assert.deepEqual(providersOf(direct.pool), AUTHORIZED);
  assert.deepEqual(direct.excluded.map(entry => entry.adapterId).sort(), EXTERNAL);
});

const claudeA = CATALOG.find(model => model.modelId === 'claude-a');
const routeArgs = (over = {}) => ({ role: 'Builder', models: CATALOG, pool: CATALOG, ledger: [], now: NOW, eligibility, providerCapacity: {}, teamProviders: AUTHORIZED,
  strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: claudeA, assignmentSource: 'recommended' }] }, ...over });

test('P4: a strategy without structure.teamProviders is limited by the teamProviders argument, never unlimited', () => {
  // The seat's provider is down and the pool holds the unauthorized providers: nothing may fall back to them.
  const down = routeArgs({ eligibility: { ...eligibility, claude: { ok: false, reason: 'down' }, codex: { ok: false, reason: 'down' } } });
  const fallback = resolveProjectRoute(down);
  assert.equal(EXTERNAL.includes(fallback.provider), false, fallback.why);
  assert.equal(fallback.decision === 'ROUTED' && EXTERNAL.includes(fallback.model?.adapterId), false);
  // The approved seat is itself on an unauthorized provider: it is not routed.
  const seat = CATALOG.find(model => model.adapterId === 'ext-one');
  const unauthorizedSeat = resolveProjectRoute(routeArgs({ strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }] } }));
  assert.equal(EXTERNAL.includes(unauthorizedSeat.provider), false, unauthorizedSeat.why);
  assert.equal(EXTERNAL.includes(unauthorizedSeat.model?.adapterId), false);
  // The same seat routes when its provider is authorized (pin).
  const authorized = resolveProjectRoute(routeArgs({ teamProviders: [...AUTHORIZED, 'ext-one'], strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }] } }));
  assert.equal(authorized.provider, 'ext-one', authorized.why);
});

test('P5: no candidate outside teamProviders in the pool builder, buildProjectStrategy or the router', () => {
  const unauthorized = id => EXTERNAL.includes(id);
  // 1. the pool builder
  const cache = inputs(AUTHORIZED);
  for (const role of ROLES) assert.equal(cache.roles[role].pool.some(entry => unauthorized(entry.adapterId)), false);
  // 2. buildProjectStrategy
  const profile = { fingerprint: 'p5', roleRequirements: ROLES.map(role => ({ role, capabilities: ['reasoning'] })) };
  const built = buildProjectStrategy(profile, { scoredAll: CATALOG, eligibility, teamProviders: AUTHORIZED, registry: null }, { model: claudeA, choice: 'quality' });
  const adapters = [];
  const scan = node => { if (!node || typeof node !== 'object') return; if (typeof node.adapterId === 'string') adapters.push(node.adapterId); Object.values(node).forEach(scan); };
  scan(built.projectTeam);
  assert.ok(adapters.length > 0);
  assert.equal(adapters.some(unauthorized), false);
  // 3. the router, over the cache's own pool and the full catalog, with the seat down and every authorized provider degraded in turn
  for (const down of [['claude'], ['codex'], ['claude', 'codex']]) {
    const route = resolveProjectRoute(routeArgs({ pool: CATALOG, eligibility: { ...eligibility, ...Object.fromEntries(down.map(id => [id, { ok: false, reason: 'down' }])) } }));
    assert.equal(unauthorized(route.provider) || unauthorized(route.model?.adapterId), false, `${down}: ${route.why}`);
    for (const alternative of [route.recommendation?.model, route.suggestedAlternative]) assert.equal(unauthorized(alternative?.adapterId), false);
  }
});

test('the provider question has one answer: authorized (teamProviders) and approved (the approval record) are separate', () => {
  assert.deepEqual(providerAuthority({ provider: 'claude', teamProviders: AUTHORIZED, approvedProviders: ['claude'] }),
    { provider: 'claude', authorized: true, approved: true, approvalRecorded: true, inside: true });
  assert.deepEqual(providerAuthority({ provider: 'ext-one', teamProviders: AUTHORIZED, approvedProviders: ['ext-one'] }),
    { provider: 'ext-one', authorized: false, approved: true, approvalRecorded: true, inside: false });
  assert.deepEqual(providerAuthority({ provider: 'codex', teamProviders: AUTHORIZED, approvedProviders: ['claude'] }),
    { provider: 'codex', authorized: true, approved: false, approvalRecorded: true, inside: false });
  // No approval record: the approval dimension does not limit; the authorization still does. No teamProviders argument: the existing policy.
  assert.deepEqual(providerAuthority({ provider: 'ext-one', approvedProviders: null }),
    { provider: 'ext-one', authorized: false, approved: true, approvalRecorded: false, inside: false });
  assert.equal(providerAuthority({ provider: 'codex' }).authorized, true);
  assert.equal(providerAuthority({ provider: null, teamProviders: AUTHORIZED }).authorized, false);
});
