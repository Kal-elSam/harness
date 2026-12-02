// Stage 03B unit B1 (odd/tasks/runtime-stage-03.md 03B-L1, 03B-L2): a role pool is computed only over candidates of the authorized providers
// (teamProviders), before qualification and before the price band, the way buildProjectStrategy filters. Synthetic, deterministic: no
// provider process, no network, no probe, no home. The catalog holds claude, codex and two synthetic external providers whose rows are the
// cheapest of every role.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { routingCacheInputs, authorizedRolePool } from '../src/global/team/service.js';
import { buildProjectStrategy } from '../src/global/team/project-strategy.js';
import { PROVIDER_AUTHORIZATION_GATE, PROVIDER_NOT_IN_TEAM, providerAuthority, authorizedProviderSet } from '../src/global/team/approval-authority.js';
import { TEAM_PROVIDERS } from '../src/global/intelligence/role-demand.js';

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

// ---- C1 (03B-L4, rule 3 strict): the provider policy has one default; a cache never brings an unauthorized provider back ----
import { fixture } from './team-route-fixture.test.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { createConversationService } from '../src/global/team/service.js';

const cacheRow = (adapterId, modelId, price, extra = {}) => ({ ...row(adapterId, modelId, price), ...extra });
const withoutWhy = route => JSON.stringify({ ...route, why: undefined });

test('P6: a cache written with an external provider and read with teamProviders claude and codex yields no external candidate, on the pool path and on the requalify path', async t => {
  const f = await fixture(t);
  const seat = cacheRow('codex', 'gpt-a', 10, { utility: 2 });
  const claudeRow = cacheRow('claude', 'claude-haiku-1-1', 10, { utility: 1 });
  // The external rows are the cheapest and best-ranked of the cache: every pool, the price catalog and the requalification would prefer them.
  const externals = [cacheRow('ext-one', 'ext-one-cheap', .01, { utility: 9 }), cacheRow('ext-two', 'ext-two-cheap', .02, { utility: 9 })];
  await f.cache({ models: [seat, claudeRow, ...externals], roles: { Builder: { pool: [seat, ...externals] } },
    eligibility: { codex: { ok: true }, claude: { ok: true }, 'ext-one': { ok: true }, 'ext-two': { ok: true } },
    providerCapacity: { codex: { quotaRemainingPercent: 50 }, claude: { quotaRemainingPercent: 50 }, 'ext-one': { quotaRemainingPercent: 90 }, 'ext-two': { quotaRemainingPercent: 90 } } });
  const deps = { teamProviders: AUTHORIZED };
  // Pool path: the cached pool holds the external rows; the route never names one.
  const pooled = await readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder' }, deps);
  assert.equal(pooled.decision, 'ROUTED');
  assert.equal(EXTERNAL.includes(pooled.provider), false, pooled.why);
  assert.equal(EXTERNAL.some(id => withoutWhy(pooled).includes(id)), false, 'no external provider in the route record, the distribution or the alternatives');
  // Requalify path: a constraint on a provider the cached pool lacks requalifies from the cached models; the external rows do not come back.
  const requalified = await readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder', provider: 'claude' }, deps);
  assert.equal(requalified.provider, 'claude', requalified.why);
  assert.equal(EXTERNAL.some(id => withoutWhy(requalified).includes(id)), false, 'the requalified pool holds no external row');
  // A constraint on the external provider itself finds no admitted model.
  for (const provider of EXTERNAL) {
    await assert.rejects(readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder', provider }, deps), error => error.code === 'unqualified_provider');
  }
  // Pin: the same cache read with the external provider authorized does consider it (the filter is the authorization, not a blanket removal).
  const open = await readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder', provider: 'ext-one' }, { teamProviders: [...AUTHORIZED, 'ext-one'] });
  assert.equal(open.provider, 'ext-one', open.why);
});

test('P7: the per-task distribution in the service never selects, ranks or names a provider outside teamProviders', async t => {
  // Limit (03B-L4): this pins the end-to-end behavior. It does not by itself prove that the distribution-site filter (authorizedRolePool in the service) is
  // applied: the router's own authorization check also rejects an external provider, so the route stays clean even without the filter.
  const f = await fixture(t);
  const seat = CATALOG.find(model => model.modelId === 'claude-a');
  const strategy = { ...f.strategy, projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }], roleCapabilities };
  const service = (teamProviders) => {
    const svc = createConversationService({ homeDir: f.home, resolveRoot: async () => f.cwd, readProjectStrategy: async () => strategy, listRunRecords: async () => [],
      readUsageSamples: async () => [], now: () => NOW, teamProviders });
    svc.snapshot = async () => ({ modelIntelligence: { scoredAll: CATALOG, eligibility, providerCapacity: { claude: { quotaRemainingPercent: 50 }, codex: { quotaRemainingPercent: 50 },
      'ext-one': { quotaRemainingPercent: 100 }, 'ext-two': { quotaRemainingPercent: 100 } } } });
    return svc;
  };
  const route = await service(AUTHORIZED).routeProjectExecution('Builder', f.cwd);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(EXTERNAL.includes(route.provider), false, route.why);
  assert.equal(route.distribution?.applied, true, 'the distribution ran over the authorized pool');
  // An external candidate may appear only as a rejection that says why; never in the distribution (targets, candidates, deficits) or as the route.
  assert.equal(EXTERNAL.some(id => JSON.stringify(route.distribution).includes(id)), false, 'no external provider in the distribution');
  assert.equal(EXTERNAL.some(id => JSON.stringify({ ...route, why: undefined, rejections: undefined, distribution: undefined }).includes(id)), false, 'no external provider anywhere else in the route');
  const rejected = (route.rejections ?? []).filter(entry => EXTERNAL.includes(entry.provider));
  assert.ok(rejected.every(entry => entry.reasonCode === PROVIDER_NOT_IN_TEAM), 'every external candidate the router saw is rejected as provider_not_in_team');
  // Pin: with the external providers authorized the distribution does take them into account.
  const open = await service([...AUTHORIZED, ...EXTERNAL]).routeProjectExecution('Builder', f.cwd);
  assert.equal(EXTERNAL.some(id => JSON.stringify(open.distribution).includes(id)), true);
});

test('P8: a router call without teamProviders gets the central default of the provider policy, never an unlimited pool', () => {
  assert.deepEqual([...authorizedProviderSet()].sort(), [...TEAM_PROVIDERS].sort(), 'the one default is the existing policy');
  const { teamProviders: _omitted, ...bare } = routeArgs();
  assert.equal('teamProviders' in bare, false);
  const seat = CATALOG.find(model => model.adapterId === 'ext-one');
  // The pool holds only external and authorized candidates; the seat is authorized: an external candidate is never taken.
  const authorizedSeat = resolveProjectRoute({ ...bare, pool: CATALOG });
  assert.equal(authorizedSeat.decision, 'ROUTED', authorizedSeat.why);
  assert.equal(EXTERNAL.includes(authorizedSeat.provider), false, authorizedSeat.why);
  assert.equal(EXTERNAL.some(id => JSON.stringify(authorizedSeat.distribution ?? null).includes(id)), false);
  // The seat is on an external provider and the caller states no teamProviders: the central default still refuses it.
  const externalSeat = resolveProjectRoute({ ...bare, strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }] } });
  assert.equal(EXTERNAL.includes(externalSeat.provider), false, externalSeat.why);
  assert.equal(EXTERNAL.includes(externalSeat.model?.adapterId), false);
  assert.ok((externalSeat.rejections ?? []).some(entry => entry.provider === 'ext-one' && entry.reasonCode === PROVIDER_NOT_IN_TEAM), 'the refusal names provider_not_in_team');
  // The stated policy wins over the default (pin): the same seat routes when its provider is declared.
  const declared = resolveProjectRoute({ ...bare, teamProviders: [...AUTHORIZED, 'ext-one'], strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }] } });
  assert.equal(declared.provider, 'ext-one', declared.why);
});

import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';

test('P9: a STALE route may keep the historical identity of a seat but never authorizes a provider outside teamProviders', async t => {
  const f = await fixture(t);
  const external = { adapterId: 'ext-one', modelId: 'ext-one-cheap', accessMode: 'automatic', utility: 1 };
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Builder', model: external, assignmentSource: 'recommended' }] });
  // No routing-input cache was written: the inputs are missing, so the route is STALE.
  const excluded = await readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder' }, { teamProviders: AUTHORIZED });
  assert.equal(excluded.decision, 'STALE', excluded.why);
  assert.notEqual(excluded.decision, 'ROUTED');
  assert.equal(excluded.provider, null, 'a STALE route names no provider to launch when the seat provider is outside teamProviders');
  assert.equal(excluded.model, null, 'and no model');
  assert.equal(excluded.blockedAssignment?.provider, 'ext-one', 'the historical identity of the seat is kept as the blocked assignment');
  assert.equal(excluded.blockedAssignment?.reasonCode, PROVIDER_NOT_IN_TEAM);
  // Pin: the same STALE route with the provider authorized keeps naming the seat (the existing STALE answer).
  const open = await readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder' }, { teamProviders: [...AUTHORIZED, 'ext-one'] });
  assert.equal(open.decision, 'STALE', open.why);
  assert.equal(open.provider, 'ext-one');
  assert.equal(open.model?.modelId, 'ext-one-cheap');
  assert.equal(open.blockedAssignment, null);
});
