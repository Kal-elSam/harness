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

// ---------------------------------------------------------------------------------------------------------------------------------------------
// 03B C3a (03B-L6): where qualifying evidence comes from. The team route (routing-input-cache) and the service route (routeProjectExecution) read the owned
// evidence from the same persistent evidence file, for the same account key; the copy an approval stored on the seat qualifies nothing.
import { createPersistentRoleAptitudeEvidenceStore, createRoleAptitudeEvidenceStore } from '../src/global/intelligence/role-aptitude-evidence.js';
import { currentProbeForRole, isSeatCapabilityVerified } from '../src/global/intelligence/role-aptitude-selection.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { confirmedIdentity } from './helpers/confirmed-identity.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';
import { writeFile, mkdir } from 'node:fs/promises';

const E_PROBE = currentProbeForRole('Builder');
const E_SEAT = { adapterId: 'codex', modelId: 'local-seat', displayName: 'local-seat', accessMode: 'automatic', utility: 1 };
const attemptOf = (over = {}) => ({ adapterId: 'codex', modelId: E_SEAT.modelId, accountKey: 'default', role: E_PROBE.role, probeId: E_PROBE.probeId, probeVersion: E_PROBE.probeVersion,
  validatorId: E_PROBE.validatorId, validatorVersion: E_PROBE.validatorVersion, verdict: 'pass', origin: 'operational', executionKind: 'real-bridge',
  identity: confirmedIdentity({ adapterId: 'codex', modelId: E_SEAT.modelId, probe: E_PROBE }), ...over });
async function seedFile(home, ...rows) {
  const store = await createPersistentRoleAptitudeEvidenceStore({ homeDir: home });
  for (const attempt of rows) store.recordAttempt(attempt);
  await store.flush();
}
const summary = route => ({ decision: route.decision, provider: route.provider ?? null, model: route.model?.modelId ?? null, blockedReason: route.blockedReason ?? null, seatQualification: route.seatQualification ?? null });
/** One home, one strategy, one cache: the team route and the service route read exactly the same inputs. */
async function evidenceWorld(t, { row = E_SEAT, seat = {}, deps = {} } = {}) {
  const f = await fixture(t);
  const strategy = { ...f.strategy, projectTeam: [{ role: 'Builder', model: row, assignmentSource: 'recommended', ...seat }], roleCapabilities };
  await writeProjectStrategy(f.home, f.cwd, strategy);
  const providerCapacity = { codex: { quotaRemainingPercent: 50 } };
  await f.cache({ roles: { Builder: { pool: [row] } }, models: [row], eligibility: { codex: { ok: true } }, providerCapacity, modelEntitlement: {} });
  const team = (extra = {}) => readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder' }, { teamProviders: ['codex'], readUsageSamples: async () => [], readManualPicks: async () => ({}), ...deps, ...extra });
  const svc = createConversationService({ homeDir: f.home, resolveRoot: async () => f.cwd, readProjectStrategy: async () => strategy, listRunRecords: async () => [],
    readUsageSamples: async () => [], readManualPicks: async () => ({}), now: () => Date.now(), teamProviders: ['codex'], ...deps });
  svc.snapshot = async () => ({ modelIntelligence: { scoredAll: [row], eligibility: { codex: { ok: true } }, providerCapacity } });
  const service = () => svc.routeProjectExecution('Builder', f.cwd);
  const both = async () => ({ team: await team(), service: await service() });
  return { f, strategy, team, service, both, svc, file: harnessHomePaths(f.home).roleAptitudeEvidencePath };
}
const QUALIFIED_BY_PROOF = { state: 'qualified', code: 'owned_evidence_pass', source: 'owned_evidence' };

test('E1: parity: a pass with confirmed identity qualifies the seat on both routes, with the same state and code', async t => {
  const w = await evidenceWorld(t);
  await seedFile(w.f.home, attemptOf());
  const { team, service } = await w.both();
  assert.equal(team.decision, 'ROUTED', team.why);
  assert.equal(service.decision, 'ROUTED', service.why);
  for (const route of [team, service]) assert.deepEqual({ state: route.seatQualification.state, code: route.seatQualification.code, source: route.seatQualification.source }, QUALIFIED_BY_PROOF);
  assert.deepEqual(summary(team), summary(service));
});

test('E2: absence: no evidence file leaves the seat unknown on both routes; the copy on the seat qualifies nothing and still clears the acknowledgement flag', async t => {
  const copy = attemptOf();
  const seat = { assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Builder', adapterId: 'codex', modelId: E_SEAT.modelId } }, decisionEvidence: { ownedEvidence: copy } };
  const w = await evidenceWorld(t, { seat });
  assert.equal(isSeatCapabilityVerified(w.strategy.projectTeam[0], { ...E_SEAT, evidenceStatus: 'unscored' }, 'Builder', { store: createRoleAptitudeEvidenceStore(), evidence: copy }), true, 'the copy clears the acknowledgement flag');
  const { team, service } = await w.both();
  for (const route of [team, service]) {
    assert.notEqual(route.decision, 'ROUTED', route.why);
    assert.equal(route.blockedReason, 'qualification_unknown');
    assert.equal(route.seatQualification.state, 'qualification_unknown');
    assert.notEqual(route.seatQualification.source, 'owned_evidence');
  }
  assert.deepEqual(summary(team), summary(service));
});

test('E3: negative: a validated fail in the file with a copy that says pass is never qualified; negative scorer evidence with a store pass stays not_qualified', async t => {
  const seat = { decisionEvidence: { ownedEvidence: attemptOf() } };
  const w = await evidenceWorld(t, { seat });
  await seedFile(w.f.home, attemptOf({ verdict: 'fail' }));
  const failed = await w.both();
  for (const route of [failed.team, failed.service]) { assert.notEqual(route.decision, 'ROUTED', route.why); assert.notEqual(route.seatQualification?.state, 'qualified'); }
  assert.deepEqual(summary(failed.team), summary(failed.service));
  const negative = { ...E_SEAT, ...EVIDENCE.negative };
  const n = await evidenceWorld(t, { row: negative });
  await seedFile(n.f.home, attemptOf());
  const both = await n.both();
  for (const route of [both.team, both.service]) { assert.equal(route.blockedReason, 'qualification_lost', route.why); assert.equal(route.seatQualification.state, 'qualification_lost'); }
  assert.deepEqual(summary(both.team), summary(both.service));
});

test('E4: account: a row under another account key qualifies nothing under default; an injected account key reads only its own rows', async t => {
  const w = await evidenceWorld(t);
  await seedFile(w.f.home, attemptOf({ accountKey: 'other-account' }));
  const underDefault = await w.both();
  for (const route of [underDefault.team, underDefault.service]) assert.equal(route.blockedReason, 'qualification_unknown', route.why);
  const keyed = await evidenceWorld(t, { deps: { ownedEvidenceAccountKey: 'other-account' } });
  await seedFile(keyed.f.home, attemptOf({ accountKey: 'other-account' }));
  const own = await keyed.both();
  for (const route of [own.team, own.service]) assert.equal(route.decision, 'ROUTED', route.why);
  const wrong = await evidenceWorld(t, { deps: { ownedEvidenceAccountKey: 'other-account' } });
  await seedFile(wrong.f.home, attemptOf());
  const foreign = await wrong.both();
  for (const route of [foreign.team, foreign.service]) assert.equal(route.blockedReason, 'qualification_unknown', route.why);
});

test('E5: injection: an injected store is used as it is and the file is not consulted', async t => {
  const passing = createRoleAptitudeEvidenceStore(); passing.recordAttempt(attemptOf());
  const w = await evidenceWorld(t, { deps: { ownedEvidenceStore: passing } });
  const injected = await w.both();
  for (const route of [injected.team, injected.service]) assert.equal(route.decision, 'ROUTED', route.why);
  const empty = await evidenceWorld(t, { deps: { ownedEvidenceStore: createRoleAptitudeEvidenceStore() } });
  await seedFile(empty.f.home, attemptOf());
  const ignored = await empty.both();
  for (const route of [ignored.team, ignored.service]) assert.equal(route.blockedReason, 'qualification_unknown', 'the file holds a pass the injected store does not');
});

test('E6: freshness: one service instance routes, a fail is recorded and flushed by another store instance, and the next route of the same service sees it', async t => {
  const w = await evidenceWorld(t);
  await seedFile(w.f.home, attemptOf());
  assert.equal((await w.service()).decision, 'ROUTED');
  await seedFile(w.f.home, attemptOf({ verdict: 'fail' }));
  const after = await w.service();
  assert.notEqual(after.decision, 'ROUTED', after.why);
  assert.equal(after.blockedReason, 'qualification_unknown');
});

test('E7: unreadable file: corrupt content leaves the seat unknown on both routes, no throw', async t => {
  const w = await evidenceWorld(t);
  await writeFile(w.file, '{not json');
  const { team, service } = await w.both();
  for (const route of [team, service]) assert.equal(route.blockedReason, 'qualification_unknown', route.why);
  assert.deepEqual(summary(team), summary(service));
});

test('E9: store load failure: a read failure is told apart from absence on the service route, grants nothing, keeps the scorer verdicts and never throws', async t => {
  const status = route => route.ownedEvidenceRead ?? null;
  // Absence is the ordinary case: nothing is added to the answer.
  const absent = await (await evidenceWorld(t)).service();
  assert.equal(absent.blockedReason, 'qualification_unknown');
  assert.equal(status(absent), null, 'an absent file adds no read-failure record');
  // A failed read adds one, with the store's own code, and the seat stays unknown.
  const corrupt = await evidenceWorld(t);
  await writeFile(corrupt.file, '{not json');
  const corruptRoute = await corrupt.service();
  assert.deepEqual(status(corruptRoute), { ok: false, code: 'corrupt', detail: 'evidence file is not valid JSON', qualificationGranted: false });
  assert.equal(corruptRoute.blockedReason, 'qualification_unknown');
  assert.notEqual(corruptRoute.decision, 'ROUTED');
  const schema = await evidenceWorld(t);
  await writeFile(schema.file, JSON.stringify({ schemaVersion: 2, attempts: [] }));
  assert.equal(status(await schema.service())?.code, 'schema_mismatch');
  const unreadable = await evidenceWorld(t);
  await mkdir(unreadable.file, { recursive: true });
  const unreadableRoute = await unreadable.service();
  assert.equal(status(unreadableRoute)?.code, 'unreadable');
  assert.equal(status(unreadableRoute)?.qualificationGranted, false);
  assert.equal(unreadableRoute.blockedReason, 'qualification_unknown');
  // The distinction is observable: absent, corrupt and unreadable are three different answers.
  assert.equal(new Set([status(absent)?.code ?? 'absent', status(corruptRoute).code, status(unreadableRoute).code]).size, 3);
  // A store that cannot report its status (or reports a failure) is read as a failure; it still grants nothing and never throws.
  const reports = await evidenceWorld(t, { deps: { ownedEvidenceStore: Object.assign(createRoleAptitudeEvidenceStore(), { readStatus: () => ({ ok: false, code: 'unreadable', detail: 'EACCES' }) }) } });
  assert.deepEqual(status(await reports.service()), { ok: false, code: 'unreadable', detail: 'EACCES', qualificationGranted: false });
  const throws = await evidenceWorld(t, { deps: { ownedEvidenceStore: Object.assign(createRoleAptitudeEvidenceStore(), { readStatus: () => { throw new Error('boom'); } }) } });
  assert.equal(status(await throws.service())?.code, 'status_failed');
  // Other valid verdicts survive a failed read: a seat the scorer qualifies still routes, says so, and carries the failure record next to it.
  const scored = { ...E_SEAT, ...EVIDENCE.measured };
  const kept = await evidenceWorld(t, { row: scored });
  await writeFile(kept.file, '{not json');
  const keptRoute = await kept.service();
  assert.equal(keptRoute.decision, 'ROUTED', keptRoute.why);
  assert.equal(status(keptRoute)?.code, 'corrupt');
  // A store pass is never credited while the file cannot be read: the seat qualified only by the pass of an earlier, readable file loses it.
  const lost = await evidenceWorld(t);
  await seedFile(lost.f.home, attemptOf());
  assert.equal((await lost.service()).decision, 'ROUTED');
  await writeFile(lost.file, '{not json');
  const lostRoute = await lost.service();
  assert.notEqual(lostRoute.decision, 'ROUTED');
  assert.equal(status(lostRoute)?.code, 'corrupt');
  // A qualified seat of a readable file carries no record.
  const fine = await evidenceWorld(t);
  await seedFile(fine.f.home, attemptOf());
  assert.equal(status(await fine.service()), null);
});

test('E8: never qualified: an acknowledgement alone, a synthetic origin, another role probe, another probe version', async t => {
  const other = currentProbeForRole('Reviewer');
  const cases = [
    ['an acknowledgement alone', { seat: { assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Builder', adapterId: 'codex', modelId: E_SEAT.modelId } } } }, null],
    ['a synthetic origin', {}, attemptOf({ origin: 'synthetic', executionKind: 'synthetic' })],
    ['another role probe', {}, attemptOf({ role: other.role, probeId: other.probeId, probeVersion: other.probeVersion, validatorId: other.validatorId, validatorVersion: other.validatorVersion })],
    ['another probe version', {}, attemptOf({ probeVersion: `${E_PROBE.probeVersion}-other` })]
  ];
  for (const [label, options, row] of cases) {
    const w = await evidenceWorld(t, options);
    if (row) await seedFile(w.f.home, row);
    const { team, service } = await w.both();
    for (const route of [team, service]) assert.notEqual(route.seatQualification?.state, 'qualified', label);
    for (const route of [team, service]) assert.notEqual(route.decision, 'ROUTED', `${label}: ${route.why}`);
    assert.deepEqual(summary(team), summary(service), label);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// 03B C3a: seatStanding, the continuity policies, the four rules for an unqualified seat, overrides and manual picks, and the cap of two persistent seats per
// physical model. Through the router's public API and the shared authority; fixtures go through the real scorer (EVIDENCE rows).
import { seatStanding, seatNeedsSubstitution, capStanding, CONTINUITY_POLICY, MODEL_CAP_REASON, SUBSTITUTION_RULE } from '../src/global/team/approval-authority.js';
import { scorerVerdict } from './helpers/synthetic-evidence.js';

// The evidence kind of a row replaces the benchmark values (an absent value is how a row says the scorer does not cover it).
const qModel = (adapterId, modelId, utility = 1, kind = 'measured', extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic', utility,
  priceInputPerMTok: 1, priceOutputPerMTok: 1, ...EVIDENCE[kind], ...extra });
const qSeat = (role, model, extra = {}) => ({ role, model, assignmentSource: 'recommended', ...extra });
const qStrategy = (seats, extra = {}) => ({ status: 'active', profileFingerprint: 'fp', projectTeam: seats, ...extra });
const qOpen = { claude: { ok: true }, codex: { ok: true } };
const qRoute = (strategy, rows, over = {}) => resolveProjectRoute({ role: 'Builder', strategy, models: rows, pool: rows, ledger: [], now: NOW, eligibility: qOpen, providerCapacity: {},
  teamProviders: AUTHORIZED, ...over });
const SEAT = qModel('claude', 'claude-sonnet-1-4', 1);          // the approved Builder seat
const ALT = qModel('claude', 'claude-opus-1-6', 3);             // a qualified alternative of the same provider
const SEAT_NEG = qModel('claude', 'claude-sonnet-1-4', 1, 'negative');   // the scorer covers the seat and does not qualify it
const SEAT_UNK = qModel('claude', 'claude-sonnet-1-4', 1, 'unknown');    // the scorer does not cover the seat
const PEER_UNK = qModel('claude', 'claude-haiku-1-4', 2, 'unknown');     // an alternative with no evidence of its own
const rejected = (route, modelId) => route.rejections?.find(entry => entry.model === modelId);
const NOGRANT = { launch: false, write: false, delivery: false };

test('Q1: seatStanding states each value of each state independently; nothing qualifies without the scorer or the store, and no field grants a launch, a write or a delivery', () => {
  const verdicts = { qualified: scorerVerdict([SEAT], SEAT, 'Builder'), not_qualified: scorerVerdict([SEAT_NEG], SEAT_NEG, 'Builder'), unknown: scorerVerdict([SEAT_UNK], SEAT_UNK, 'Builder') };
  assert.equal(verdicts.qualified.qualified, true);
  assert.equal(verdicts.not_qualified.qualified, false);
  const accesses = { available: {}, unavailable: { accessReason: 'quota_exhausted', accessDetail: 'x' }, unknown: { accessUnknown: true, accessReason: 'access_unknown' } };
  for (const [qualification, verdict] of Object.entries(verdicts)) {
    for (const [availability, access] of Object.entries(accesses)) {
      for (const approvedSeat of [true, false]) {
        const standing = seatStanding({ role: 'Builder', candidate: SEAT, teamProviders: AUTHORIZED, approvedProviders: ['claude'], approvedSeat, verdict, ...access });
        const label = `${qualification}/${availability}/${approvedSeat ? 'approved' : 'candidate'}`;
        assert.equal(standing.qualification.state, qualification, label);                 // not changed by the access or the approval
        assert.equal(standing.availability.state, availability, label);                   // not changed by the qualification or the approval
        assert.equal(standing.approval.approvedSeat, approvedSeat, label);                // not changed by the qualification or the access
        assert.deepEqual(standing.grants, NOGRANT, label);
        assert.equal(standing.eligibility.viaContinuity, null, `${label}: no policy, no continuity`);
        const expectedReason = qualification === 'unknown' ? 'qualification_unknown' : qualification === 'not_qualified' ? 'qualification_lost'
          : availability === 'available' ? null : standing.availability.code;
        assert.equal(standing.eligibility.reason, expectedReason, label);
        assert.equal(standing.eligibility.eligible, expectedReason === null, label);
      }
    }
  }
  // The provider facts are their own state too: an unauthorized provider is refused whatever the qualification says.
  const outside = seatStanding({ role: 'Builder', candidate: qModel('ext-one', 'x'), teamProviders: AUTHORIZED, approvedProviders: ['claude'], approvedSeat: true, verdict: verdicts.qualified });
  assert.equal(outside.qualification.state, 'qualified');
  assert.equal(outside.approval.provider.authorized, false);
  assert.equal(outside.eligibility.reason, PROVIDER_NOT_IN_TEAM);
  // Never qualified without the scorer or a store pass: no verdict, a verdict without a boolean, an approved seat, a continuity policy and a recorded proof copy.
  for (const verdict of [null, undefined, {}, { code: 'owned_evidence_pass' }, { qualified: 'yes' }]) {
    for (const continuity of [null, ...Object.values(CONTINUITY_POLICY)]) {
      const standing = seatStanding({ role: 'Builder', candidate: SEAT, teamProviders: AUTHORIZED, approvedSeat: true, verdict, continuity });
      assert.equal(standing.qualification.state, 'unknown', `${JSON.stringify(verdict)}/${continuity}`);
      assert.notEqual(standing.qualification.source, 'scorer');
      assert.deepEqual(standing.grants, NOGRANT);
    }
  }
  // A store pass is named as such; the scorer's pass is named as the scorer's.
  assert.equal(seatStanding({ role: 'Builder', candidate: SEAT, teamProviders: AUTHORIZED, verdict: { qualified: true, code: 'owned_evidence_pass', source: 'owned_evidence' } }).qualification.source, 'owned_evidence');
  assert.equal(seatStanding({ role: 'Builder', candidate: SEAT, teamProviders: AUTHORIZED, verdict: verdicts.qualified }).qualification.source, 'scorer');
  assert.deepEqual(seatNeedsSubstitution(seatStanding({ role: 'Builder', candidate: SEAT, teamProviders: AUTHORIZED, approvedSeat: true, verdict: verdicts.unknown })), { required: true, code: 'qualification_unknown' });
  assert.deepEqual(seatNeedsSubstitution(seatStanding({ role: 'Builder', candidate: SEAT, teamProviders: AUTHORIZED, approvedSeat: true, verdict: verdicts.qualified })), { required: false, code: null });
});

// A justified substitution carries the rule that allowed it, its cause, the seat it leaves and the model it takes (Q7). A routed answer states them on the
// record (`substitution`); a blocked answer states them on the answer itself (rule, cause, blockedAssignment and the recommendation, when there is one).
import { sanitizeRouteSubstitution } from '../src/global/team/route-substitution.js';
function assertJustified(route, { rule, cause, from, to = null, reasonCode = cause }, label) {
  if (route.decision === 'ROUTED') {
    assert.equal(route.substitution?.rule, rule, `${label}: rule id`);
    assert.equal(route.substitution?.reasonCode, reasonCode, `${label}: cause`);
    assert.equal(route.substitution?.approvedModel?.modelId, from, `${label}: from`);
    assert.equal(route.substitution?.selectedModel?.modelId, to, `${label}: to`);
    assert.equal(route.model?.modelId, to, `${label}: the route takes it`);
    assert.equal(sanitizeRouteSubstitution(route.substitution)?.rule, rule, `${label}: the sanitized record keeps the rule id`);
  } else {
    assert.equal(route.substitutionRule, rule, `${label}: rule id`);
    assert.equal(route.blockedReason, cause, `${label}: cause`);
    assert.equal(route.blockedAssignment?.model?.modelId, from, `${label}: from`);
    assert.equal(route.recommendation?.model?.modelId ?? null, to, `${label}: to`);
    assert.equal(route.model, null, `${label}: nothing is routed`);
    if (to) assert.equal(route.recommendation.applied, false, `${label}: a recommendation is never applied`);
  }
}

test('Q2: a seat under each continuity policy routes as on the base, says it is not qualified or unknown and names the policy; an acknowledgement turns nothing into qualified', () => {
  const standard = seat => qStrategy([qSeat('Builder', seat, { standard: { version: 'v1' } })]);
  const acknowledged = seat => qStrategy([qSeat('Builder', seat, { assignmentSource: 'override',
    overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Builder', adapterId: seat.adapterId, modelId: seat.modelId }, evidenceStatus: 'unscored' } })]);
  for (const [policy, strategyOf, source] of [[CONTINUITY_POLICY.STANDARD_SEAT, standard, 'recommended'], [CONTINUITY_POLICY.ACKNOWLEDGED_MANUAL, acknowledged, 'override']]) {
    for (const [state, seat, rows] of [['not_qualified', SEAT_NEG, [SEAT_NEG, ALT]], ['unknown', SEAT_UNK, [SEAT_UNK]]]) {
      const route = qRoute(strategyOf(seat), rows);
      const label = `${policy}/${state}`;
      assert.equal(route.decision, 'ROUTED', `${label}: ${route.why}`);
      assert.equal(route.model.modelId, seat.modelId, `${label}: routes as on the base, no substitution`);
      assert.equal(route.assignmentSource, source, label);
      assert.equal(route.substitution, undefined, label);
      assert.equal(route.seatQualification.state, state, label);
      assert.notEqual(route.seatQualification.state, 'qualified', label);
      assert.notEqual(route.seatQualification.source, 'owned_evidence', label);
      assert.deepEqual(route.seatQualification.continuity, { policy, allowed: true, qualificationCredit: false }, label);
    }
  }
  // The third policy is the official provisional tier: only the authority names it (the official route reads it in C3b); it gives no credit either, and a responsibility
  // whose own requirements are not met is not served through it.
  for (const verdict of [scorerVerdict([SEAT_NEG], SEAT_NEG, 'Builder'), scorerVerdict([SEAT_UNK], SEAT_UNK, 'Builder')]) {
    const served = seatStanding({ role: 'Builder', candidate: SEAT, teamProviders: AUTHORIZED, approvedSeat: true, verdict, continuity: CONTINUITY_POLICY.OFFICIAL_PROVISIONAL });
    assert.notEqual(served.qualification.state, 'qualified');
    assert.deepEqual(served.continuity, { policy: 'official_provisional_tier', allowed: true, qualificationCredit: false });
    assert.equal(served.eligibility.eligible, true);
    assert.equal(served.eligibility.viaContinuity, 'official_provisional_tier');
    assert.deepEqual(seatNeedsSubstitution(served), { required: false, code: null });
    for (const policy of Object.values(CONTINUITY_POLICY)) {
      const unmet = seatStanding({ role: 'Builder', candidate: SEAT, teamProviders: AUTHORIZED, approvedSeat: true, verdict, continuity: policy, requirementsMet: false });
      assert.equal(unmet.continuity.allowed, false, `${policy}: the policy skips no mandatory requirement`);
      assert.equal(unmet.eligibility.eligible, false, policy);
      assert.equal(seatNeedsSubstitution(unmet).required, true, policy);
    }
  }
  // An acknowledgement skips no other requirement: an acknowledged seat on an unauthorized provider is replaced, never routed.
  const outside = qModel('ext-one', 'ext-one-m');
  const route = qRoute(qStrategy([qSeat('Builder', outside, { assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Builder', adapterId: 'ext-one', modelId: 'ext-one-m' } } })]),
    [outside, ALT], { eligibility: { ...qOpen, 'ext-one': { ok: true } } });
  assert.notEqual(route.provider, 'ext-one');
  assert.equal(route.substitution?.reasonCode, PROVIDER_NOT_IN_TEAM);
});

test('Q3: an approved seat with unknown qualification and no policy: rule 1 substitutes inside the policy, rule 2 proposes a reapproval, rule 3 blocks the responsibility', () => {
  const strategy = qStrategy([qSeat('Builder', SEAT_UNK)]);
  // Rule 1: the scorer does not list the seat; a qualified alternative takes it, recorded.
  const inside = qRoute(strategy, [ALT]);
  assert.equal(inside.decision, 'ROUTED', inside.why);
  assert.equal(inside.assignmentSource, 'policy-substitution');
  assert.equal(inside.seatQualification.state, 'qualification_unknown');
  assert.equal(rejected(inside, SEAT_UNK.modelId).reasonCode, 'qualification_unknown');
  assertJustified(inside, { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'policy_substitution', reasonCode: 'qualification_unknown', from: SEAT_UNK.modelId, to: ALT.modelId }, 'Q3 rule 1');
  assert.equal(inside.reapprovalRequired, undefined);
  // Rule 2: the only alternative has no evidence of its own, so it is outside the policy: a proposal, never applied.
  const proposal = qRoute(strategy, [SEAT_UNK, PEER_UNK]);
  assert.equal(proposal.decision, 'WAIT_FOR_PROJECT_TEAM', proposal.why);
  assert.equal(proposal.reapprovalRequired, true);
  assert.equal(proposal.policyGap, 'evidence_insufficient');
  assertJustified(proposal, { rule: SUBSTITUTION_RULE.OUTSIDE_POLICY, cause: 'qualification_unknown', from: SEAT_UNK.modelId, to: PEER_UNK.modelId }, 'Q3 rule 2');
  // Rule 3: nothing else can take the seat: the responsibility is blocked and names its cause; reapproval would not resolve it.
  const blockedRoute = qRoute(strategy, [SEAT_UNK]);
  assert.equal(blockedRoute.decision, 'WAIT_FOR_PROJECT_TEAM', blockedRoute.why);
  assert.equal(blockedRoute.reapprovalRequired, false);
  assert.equal(blockedRoute.recommendation, undefined);
  assertJustified(blockedRoute, { rule: SUBSTITUTION_RULE.NO_ELIGIBLE, cause: 'qualification_unknown', from: SEAT_UNK.modelId }, 'Q3 rule 3');
  // The approval qualifies nothing: the same three answers whether or not the approval recorded decision evidence.
  const recorded = qStrategy([qSeat('Builder', SEAT_UNK, { decisionEvidence: { decisionType: 'quality', isProvisional: false, requiredFloor: 0.55, retention: 0.7, confidence: 'medium' } })]);
  assert.equal(qRoute(recorded, [SEAT_UNK]).substitutionRule, SUBSTITUTION_RULE.NO_ELIGIBLE);
  assert.equal(qRoute(recorded, [ALT]).substitution.rule, SUBSTITUTION_RULE.INSIDE_POLICY);
});

test('Q4: an approved seat covered by evidence that does not qualify it, with no recorded decision evidence: the four rules', () => {
  const PEER_NEG = qModel('claude', 'claude-haiku-1-4', 2, 'negative');
  const strategy = qStrategy([qSeat('Builder', SEAT_NEG)]);
  assert.equal(strategy.projectTeam[0].decisionEvidence, undefined);
  const inside = qRoute(strategy, [SEAT_NEG, ALT]);
  assert.equal(inside.decision, 'ROUTED', inside.why);
  assert.equal(inside.seatQualification.state, 'qualification_lost');
  assert.equal(inside.seatQualification.qualifiedAtApproval, false);
  assertJustified(inside, { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'policy_substitution', reasonCode: 'qualification_lost', from: SEAT_NEG.modelId, to: ALT.modelId }, 'Q4 rule 1');
  const proposal = qRoute(strategy, [SEAT_NEG, PEER_NEG]);
  assert.equal(proposal.reapprovalRequired, true);
  assertJustified(proposal, { rule: SUBSTITUTION_RULE.OUTSIDE_POLICY, cause: 'qualification_lost', from: SEAT_NEG.modelId, to: PEER_NEG.modelId }, 'Q4 rule 2');
  const blockedRoute = qRoute(strategy, [SEAT_NEG]);
  assert.equal(blockedRoute.reapprovalRequired, false);
  assertJustified(blockedRoute, { rule: SUBSTITUTION_RULE.NO_ELIGIBLE, cause: 'qualification_lost', from: SEAT_NEG.modelId }, 'Q4 rule 3');
  // Negative evidence is never read as unknown: the code is the loss of qualification.
  for (const route of [inside, proposal, blockedRoute]) assert.equal(route.seatQualification.state, 'qualification_lost');
});

test('Q5: an override seat gets the answer an ordinary seat gets: unauthorized provider, billing-gated model, reviewer not independent, no capacity, not qualified without acknowledgement', () => {
  const EXT = qModel('ext-one', 'ext-one-m'), FABLE = qModel('claude', 'claude-fable-5-1'), CDX = qModel('codex', 'codex-a', 2), CDX_C = qModel('codex', 'codex-c', 1);
  const open = { ...qOpen, 'ext-one': { ok: true } };
  const answer = route => ({ decision: route.decision, provider: route.provider ?? null, model: route.model?.modelId ?? null, blockedReason: route.blockedReason ?? null, rule: route.substitutionRule ?? null,
    cause: route.substitution?.cause ?? null, reasonCode: route.substitution?.reasonCode ?? null, from: route.substitution?.approvedModel?.modelId ?? null,
    refused: (route.rejections ?? []).map(entry => `${entry.model}:${entry.reasonCode ?? entry.reason}`).sort() });
  const cases = [
    ['unauthorized provider', 'Builder', EXT, [EXT, ALT], { eligibility: open }, 'provider_not_in_team'],
    ['billing-gated model', 'Builder', FABLE, [FABLE, ALT], {}, 'billing_blocked'],
    ['reviewer not independent', 'Reviewer', CDX_C, [SEAT, CDX, CDX_C, ALT], { role: 'Reviewer' }, 'independence_veto'],
    ['no capacity', 'Builder', SEAT, [SEAT, CDX], { eligibility: { claude: { ok: false, reason: 'quota exhausted' }, codex: { ok: true } } }, 'provider_ineligible'],
    ['not qualified without acknowledgement', 'Builder', SEAT_NEG, [SEAT_NEG, ALT], {}, 'qualification_lost']
  ];
  for (const [label, role, seat, rows, over, reasonCode] of cases) {
    const team = extra => qStrategy([...(role === 'Reviewer' ? [qSeat('Builder', CDX)] : []), qSeat(role, seat, extra)]);
    const ordinary = qRoute(team({}), rows, { role, ...over });
    const override = qRoute(team({ assignmentSource: 'override' }), rows, { role, ...over });
    assert.deepEqual(answer(override), answer(ordinary), label);
    assert.notEqual(override.model?.modelId, seat.modelId, `${label}: the override seat is not routed`);
    assert.equal(rejected(override, seat.modelId)?.reasonCode, reasonCode, label);
  }
});

test('Q5: a manual pick gets the answer an ordinary candidate gets: unauthorized provider, billing-gated model, reviewer not independent, no capacity, not qualified; an unknown pick does not bypass qualification', () => {
  const EXT = qModel('ext-one', 'ext-one-m'), FABLE = qModel('claude', 'claude-fable-5-1'), CDX = qModel('codex', 'codex-a', 2), CDX_C = qModel('codex', 'codex-c', 1);
  const open = { ...qOpen, 'ext-one': { ok: true } };
  const summaryOf = route => ({ decision: route.decision, provider: route.provider ?? null, model: route.model?.modelId ?? null, source: route.assignmentSource ?? null, blockedReason: route.blockedReason ?? null });
  const pick = model => ({ adapterId: model.adapterId, model: model.modelId });
  const builder = qStrategy([qSeat('Builder', SEAT)]);
  const reviewer = qStrategy([qSeat('Builder', CDX), qSeat('Reviewer', ALT)]);
  const unknownPick = qModel('codex', 'codex-u', 2, 'unknown'), negativePick = qModel('codex', 'codex-n', 2, 'negative');
  const cases = [
    ['unauthorized provider', builder, [SEAT, EXT], {}, EXT, { eligibility: open }, /manual pick ext-one\/ext-one-m/],
    ['billing-gated model', builder, [SEAT, FABLE], {}, FABLE, {}, /manual pick claude\/claude-fable-5-1 is not routable now/],
    ['reviewer not independent', reviewer, [SEAT, CDX, ALT, CDX_C], { role: 'Reviewer' }, CDX_C, {}, /dropped: Reviewer must stay independent/],
    ['no capacity', builder, [SEAT, CDX], {}, CDX, { eligibility: { claude: { ok: true }, codex: { ok: false, reason: 'quota exhausted' } } }, /manual pick codex\/codex-a is not routable now/],
    ['unknown qualification (known to the pool only)', builder, [SEAT], { pool: [SEAT, unknownPick] }, unknownPick, {}, /manual pick codex\/codex-u is not qualified for Builder .*a manual pick gives no qualification/],
    ['negative evidence', builder, [SEAT, negativePick], {}, negativePick, {}, /manual pick codex\/codex-n is not qualified for Builder \(below_role_floor\).*a manual pick gives no qualification/]
  ];
  for (const [label, strategy, rows, over, model, extra, note] of cases) {
    const without = qRoute(strategy, rows, { ...over, ...extra });
    const withPick = qRoute(strategy, rows, { ...over, ...extra, manualPick: pick(model) });
    assert.notEqual(withPick.assignmentSource, 'manual', label);
    assert.notEqual(withPick.model?.modelId, model.modelId, `${label}: the pick is not routed`);
    assert.match(withPick.manualNote ?? '', note, label);
    assert.deepEqual(summaryOf(withPick), summaryOf(without), `${label}: the answer is the one the route gives without the pick`);
  }
  // A pick the scorer qualifies is routed as a pick (the requirement is a gate, not a ban).
  const good = qRoute(builder, [SEAT, CDX], { manualPick: pick(CDX) });
  assert.equal(good.assignmentSource, 'manual');
  assert.equal(good.model.modelId, 'codex-a');
});

// The cap of two persistent seats per physical model (rule 9): every persistent substitution counts the seats that already exist, the Master's included.
const HOUR = 3_600_000;
const capOf = (...holders) => holders.map(([role, model]) => qSeat(role, model));
const M = qModel('codex', 'gpt-m', 5), FREE = qModel('codex', 'gpt-f', 1);
const LOST = qModel('claude', 'claude-sonnet-1-4', 1, 'negative');
const capRoute = (seats, rows, over = {}) => qRoute(qStrategy([qSeat('Builder', LOST), ...capOf(...seats)]), [LOST, ...rows], over);
const refusedBy = route => (route.substitutionRefused?.candidates ?? []).map(entry => `${entry.modelId}:${entry.reasonCode}`);

test('Q6: a substitution that would give a model a third seat is refused with model_cap; a model with a free seat is taken', () => {
  // The model already holds two seats before it.
  const full = capRoute([['Explorer', M], ['Documenter', M]], [M]);
  assert.equal(full.decision, 'WAIT_FOR_PROJECT_TEAM', full.why);
  assert.deepEqual(refusedBy(full), ['gpt-m:model_cap']);
  assert.equal(full.substitutionRefused.cause, MODEL_CAP_REASON);
  assert.equal(rejected(full, 'gpt-m').reasonCode, MODEL_CAP_REASON);
  assert.equal(full.reapprovalRequired, false, 'a refused cap is not a reapproval proposal');
  assertJustified(full, { rule: SUBSTITUTION_RULE.NO_ELIGIBLE, cause: 'qualification_lost', from: LOST.modelId }, 'Q6 full');
  // With a free model in the pool the free one is taken, recorded; the full one is still refused.
  const free = capRoute([['Explorer', M], ['Documenter', M]], [M, FREE]);
  assertJustified(free, { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'policy_substitution', reasonCode: 'qualification_lost', from: LOST.modelId, to: 'gpt-f' }, 'Q6 free');
  assert.equal(rejected(free, 'gpt-m').reasonCode, MODEL_CAP_REASON);
  // A model that holds one seat takes the second.
  const one = capRoute([['Explorer', M]], [M]);
  assertJustified(one, { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'policy_substitution', reasonCode: 'qualification_lost', from: LOST.modelId, to: 'gpt-m' }, 'Q6 one');
  assert.equal(one.substitutionRefused, undefined);
});

test('Q6: an alias or another effort level of a model is the same physical model, also across adapters', () => {
  const variants = [
    ['effort level', [['Explorer', qModel('codex', 'gpt-m-high', 5)], ['Documenter', qModel('codex', 'gpt-m-fast', 5)]]],
    ['alias through another adapter', [['Explorer', qModel('cursor', 'gpt-m', 5)], ['Documenter', qModel('cursor', 'gpt-m-high', 5)]]],
    ['one seat under the exact id and one under an effort level', [['Explorer', M], ['Documenter', qModel('codex', 'gpt-m-xhigh', 5)]]]
  ];
  for (const [label, seats] of variants) {
    const refused = capRoute(seats, [M]);
    assert.equal(refused.decision, 'WAIT_FOR_PROJECT_TEAM', `${label}: ${refused.why}`);
    assert.deepEqual(refusedBy(refused), ['gpt-m:model_cap'], label);
    assert.equal(capRoute(seats, [M, FREE]).model?.modelId, 'gpt-f', label);
  }
  // Authority view of the same identity.
  const standing = capStanding({ candidate: M, role: 'Builder', seats: [{ role: 'Explorer', model: qModel('codex', 'gpt-m-high', 5) }, { role: 'Documenter', model: qModel('cursor', 'gpt-m', 5) }], limit: 9 });
  assert.deepEqual([standing.held, standing.limit, standing.within], [2, 2, false], 'the limit is never above the hard cap of two');
});

test('Q6: the Master seat counts like any other persistent seat', () => {
  const withMaster = capRoute([['Explorer', M], ['Master', M]], [M]);
  assert.equal(withMaster.decision, 'WAIT_FOR_PROJECT_TEAM', withMaster.why);
  assert.deepEqual(refusedBy(withMaster), ['gpt-m:model_cap']);
  const masterOnly = capRoute([['Master', M]], [M]);
  assert.equal(masterOnly.model?.modelId, 'gpt-m', 'one Master seat leaves a free seat');
  assert.equal(capRoute([['Explorer', M], ['Master', M]], [M, FREE]).model?.modelId, 'gpt-f');
  // The seat being replaced is not counted against its own candidate: a Master seat that holds the model is judged for another role, not for itself.
  assert.deepEqual(capStanding({ candidate: M, role: 'Master', seats: [{ role: 'Master', model: M }, { role: 'Explorer', model: M }] }), { limit: 2, identity: 'gpt-m', held: 1, within: true });
});

test('Q6: the generation succession and an unauthorized provider ask the cap too; a successor that holds two seats is refused', () => {
  const HEALTHY = { codex: { quotaRemainingPercent: 90, quotaWindows: [{ kind: '5h', remainingPercent: 90, resetsAtIso: new Date(NOW + 2 * HOUR).toISOString() }, { kind: 'weekly', remainingPercent: 90, resetsAtIso: new Date(NOW + 100 * HOUR).toISOString() }] } };
  const old = qModel('codex', 'fam-1', 1, 'measured', { lineageKey: 'fam', generation: 1, lifecycle: 'superseded', entitlement: 'not_applicable' });
  const next = qModel('codex', 'fam-2', 2, 'measured', { lineageKey: 'fam', generation: 2, lifecycle: 'current', entitlement: 'not_applicable' });
  const free = qModel('codex', 'fam-free', 1);
  const world = (holders, rows) => qRoute(qStrategy([qSeat('Builder', old), ...capOf(...holders)]), rows, { teamProviders: ['codex'], eligibility: { codex: { ok: true } }, providerCapacity: HEALTHY });
  const succession = world([], [old, next]);
  assertJustified(succession, { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'generation_succession', reasonCode: 'generation_superseded', from: 'fam-1', to: 'fam-2' }, 'succession, free successor');
  const refused = world([['Explorer', next], ['Master', next]], [old, next]);
  assert.equal(refused.decision, 'WAIT_FOR_PROJECT_TEAM', refused.why);
  assert.equal(refused.blockedReason, 'generation_superseded');
  assert.deepEqual(refusedBy(refused), ['fam-2:model_cap']);
  assert.equal(refused.model, null);
  const alias = world([['Explorer', qModel('codex', 'fam-2-high', 2)], ['Master', qModel('codex', 'fam-2-fast', 2)]], [old, next]);
  assert.deepEqual(refusedBy(alias), ['fam-2:model_cap'], 'an effort level of the successor counts');
  const other = world([['Explorer', next], ['Master', next]], [old, next, free]);
  assertJustified(other, { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'generation_succession', reasonCode: 'generation_superseded', from: 'fam-1', to: 'fam-free' }, 'succession, free model');
  // The four rules for a provider that is not authorized.
  const EXT = qModel('ext-one', 'ext-one-m');
  const outside = (holders, rows) => qRoute(qStrategy([qSeat('Builder', EXT), ...capOf(...holders)]), [EXT, ...rows], { eligibility: { ...qOpen, 'ext-one': { ok: true } } });
  const heldTwice = outside([['Explorer', ALT], ['Master', ALT]], [ALT]);
  assert.equal(heldTwice.decision, 'WAIT_FOR_PROJECT_TEAM', heldTwice.why);
  assert.deepEqual(refusedBy(heldTwice), ['claude-opus-1-6:model_cap']);
  assertJustified(heldTwice, { rule: SUBSTITUTION_RULE.NO_ELIGIBLE, cause: PROVIDER_NOT_IN_TEAM, from: 'ext-one-m' }, 'unauthorized, held twice');
  assertJustified(outside([['Explorer', ALT]], [ALT]), { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'policy_substitution', reasonCode: PROVIDER_NOT_IN_TEAM, from: 'ext-one-m', to: 'claude-opus-1-6' }, 'unauthorized, held once');
});

test('Q6: the post-admission path (a lasting loss found when the task is admitted) asks the cap too', () => {
  const approved = qModel('claude', 'claude-sonnet-1-5', 1), better = qModel('claude', 'claude-opus-1-6', 3), spare = qModel('claude', 'claude-haiku-1-5', 2);
  const windows = remaining => [{ kind: '5h', remainingPercent: remaining, resetsAt: NOW + HOUR }, { kind: 'weekly', remainingPercent: 80, resetsAt: NOW + 5 * 86400000 }];
  const denied = { claude: { 'claude-sonnet-1-5': { status: 'denied', reason: 'plan lacks this model' }, 'claude-opus-1-6': { status: 'allowed' }, 'claude-haiku-1-5': { status: 'allowed' } } };
  const admission = (holders, rows) => resolveProjectRoute({ role: 'Builder', strategy: qStrategy([qSeat('Builder', approved), ...capOf(...holders)]), pool: rows, models: [approved, ...rows], ledger: [], now: NOW,
    eligibility: qOpen, providerCapacity: { claude: { quotaRemainingPercent: 60, quotaWindows: windows(60) } }, teamProviders: AUTHORIZED, modelEntitlement: denied,
    samples: [{ provider: 'claude', window: '5h', timestamp: NOW - 1000, remainingPercent: 60, resetsAt: NOW + HOUR }] });
  const free = admission([], [better]);
  assertJustified(free, { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'policy_substitution', reasonCode: 'not_entitled', from: 'claude-sonnet-1-5', to: 'claude-opus-1-6' }, 'post-admission, free');
  const full = admission([['Explorer', better], ['Master', better]], [better]);
  assert.equal(full.decision, 'WAIT_FOR_PROJECT_TEAM', full.why);
  assert.deepEqual(refusedBy(full), ['claude-opus-1-6:model_cap']);
  assert.equal(full.recommendation, undefined, 'no recommendation of a model that cannot hold the seat');
  assertJustified(full, { rule: SUBSTITUTION_RULE.NO_ELIGIBLE, cause: 'not_entitled', from: 'claude-sonnet-1-5' }, 'post-admission, full');
  const other = admission([['Explorer', better], ['Master', better]], [better, spare]);
  assertJustified(other, { rule: SUBSTITUTION_RULE.INSIDE_POLICY, cause: 'policy_substitution', reasonCode: 'not_entitled', from: 'claude-sonnet-1-5', to: 'claude-haiku-1-5' }, 'post-admission, free model');
});

test('Q7: every substitution carries its rule id, cause, from and to, and the rule ids are the four of the shared authority', () => {
  assert.deepEqual([...Object.values(SUBSTITUTION_RULE)].sort(), ['policy_substitution', 'refresh_evidence', 'reapproval_proposal', 'responsibility_blocked'].sort());
  // The routed substitutions of Q3, Q4 and Q6 are asserted through assertJustified; here the sanitized record keeps a known rule id and marks an unknown one as unrecognized.
  const record = qRoute(qStrategy([qSeat('Builder', SEAT_NEG)]), [SEAT_NEG, ALT]).substitution;
  assert.equal(sanitizeRouteSubstitution(record)?.rule, 'policy_substitution');
  assert.equal(sanitizeRouteSubstitution({ ...record, rule: 'made_up_rule' })?.rule, 'unrecognized');
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// 03B C3b: the official team route asks the shared authority for the seat's standing. It fabricates no qualification, stands in no other team, and the
// approval grants stay false.
import { officialTeamRoute } from '../src/global/team/project-router.js';
import { approved as approvedWorld, evidence as approvalEvidence, NOW as APPROVAL_NOW, serviceFor, world as approvalWorld } from './helpers/official-approval-fixture.js';
import { evaluateOfficialApproval, readOfficialTeamApproval, readOfficialTeamState, officialSeatOf } from '../src/global/team/official-team-approval.js';

const O_SELECTION = { team: 'default', scope: 'project' };
const O_SEAT = { role: 'Builder', available: true, tier: 'provisional', provider: 'codex', modelId: 'gpt-official', physicalKey: 'codex::gpt-official',
  configurationKey: 'codex::gpt-official::medium', effort: 'medium', nativeAgent: { agent: 'team-builder' } };
const O_VALID = { state: 'valid', approvalFingerprint: 'approved-fixture' };
const officialRoute = (seat, over = {}) => officialTeamRoute({ role: 'Builder', selection: O_SELECTION, approval: O_VALID, seat, linked: true, admissionActive: true, ...over });
const noGrants = value => assert.deepEqual(value, { launch: false, write: false, delivery: false });

test('C3b: the official route reads the seat standing from the shared authority: a recommended seat is qualified, a provisional seat is unknown under the official provisional tier and gets no credit', () => {
  const recommended = officialRoute({ ...O_SEAT, tier: 'recommended' });
  assert.equal(recommended.decision, 'ROUTED');
  assert.equal(recommended.provisional, false);
  const standing = recommended.officialTeam.standing;
  assert.deepEqual([standing.qualification.state, standing.eligibility.eligible, standing.eligibility.viaContinuity, standing.continuity], ['qualified', true, null, null]);
  assert.equal(standing.provider.authorized, true);
  noGrants(standing.grants);
  const provisional = officialRoute(O_SEAT);
  assert.equal(provisional.decision, 'ROUTED', 'a provisional official seat routes as it did');
  assert.equal(provisional.provisional, true);
  const unknown = provisional.officialTeam.standing;
  assert.deepEqual([unknown.qualification.state, unknown.qualification.code], ['unknown', 'qualification_unknown']);
  assert.deepEqual(unknown.continuity, { policy: 'official_provisional_tier', allowed: true, qualificationCredit: false });
  assert.equal(unknown.eligibility.viaContinuity, 'official_provisional_tier');
  noGrants(unknown.grants);
  // Nothing grants a qualification: not the approval, the selection, a linked task or the admission; a seat of no tier is unknown too.
  for (const seat of [{ ...O_SEAT, tier: null }, { ...O_SEAT, tier: 'standard' }, { ...O_SEAT, tier: undefined }]) {
    const answer = officialRoute(seat);
    assert.notEqual(answer.officialTeam.standing.qualification.state, 'qualified', String(seat.tier));
    assert.equal(answer.officialTeam.standing.qualification.source, 'none', String(seat.tier));
  }
});

test('C3b: the blocked answer names the cause and no other team stands in; a provider outside the authorized ones never launches', () => {
  const outside = { ...O_SEAT, tier: 'recommended', provider: 'opencode-go', modelId: 'go-official', physicalKey: 'opencode-go::go-official' };
  for (const teamProviders of [undefined, ['claude', 'codex']]) {
    const answer = officialRoute(outside, teamProviders ? { teamProviders } : {});
    assert.equal(answer.decision, 'OFFICIAL_TEAM_BLOCKED');
    assert.equal(answer.reasonCode, PROVIDER_NOT_IN_TEAM);
    assert.deepEqual([answer.provider, answer.model, answer.agentName], [null, null, null]);
    assert.equal(answer.blockedAssignment, null);
    assert.equal(answer.suggestedAlternative, null);
    assert.match(answer.why, /opencode-go, which is not an authorized team provider \(claude, codex\).*no other team stands in/);
    assert.equal(answer.officialTeam.launchable, false);
    assert.equal(answer.officialTeam.standing.provider.authorized, false);
    assert.equal(answer.officialTeam.standing.eligibility.reason, PROVIDER_NOT_IN_TEAM);
    assert.equal(answer.officialTeam.standing.qualification.state, 'qualified', 'the qualification is its own state: it does not authorize the provider');
    noGrants(answer.officialTeam.standing.grants);
  }
  // The same seat launches when the provider is authorized (the limit is the provider policy, not the seat), and the other causes keep their own codes.
  assert.equal(officialRoute(outside, { teamProviders: ['claude', 'codex', 'opencode-go'] }).decision, 'ROUTED');
  assert.equal(officialRoute(O_SEAT, { approval: { state: 'stale', staleEvents: [] } }).reasonCode, 'official_team_approval_stale');
  assert.equal(officialRoute(O_SEAT, { linked: false }).reasonCode, 'official_team_execution_not_authorized');
  assert.equal(officialRoute({ ...O_SEAT, nativeAgent: null }).reasonCode, 'no_native_agent');
  assert.equal(officialRoute({ ...O_SEAT, available: false, reasonCode: 'seat_unavailable' }).reasonCode, 'seat_unavailable');
  assert.equal(officialRoute({ ...O_SEAT, available: false, reasonCode: 'seat_unavailable' }).officialTeam.standing, undefined, 'an unavailable seat has no standing to read');
  assert.equal(officialRoute(O_SEAT, { provider: 'claude' }).reasonCode, 'official_team_provider_mismatch');
});

test('Q8: seatStanding agrees with the router and with evaluateOfficialApproval on the official fixture; the grants stay false', async t => {
  const { home } = await approvedWorld(t);
  const stored = await readOfficialTeamApproval(home);
  const { preset } = await readOfficialTeamState({ homeDir: home, env: {}, now: APPROVAL_NOW }, { officialTeam: { getService: async () => serviceFor(home, approvalWorld().claude), env: {}, userHome: home, evidence: approvalEvidence(approvalWorld()) } });
  const newcomer = 'claude-opus-9-0';
  const moved = (tier, provider = 'claude') => ({ ...preset, candidates: [...preset.candidates, { provider, modelId: newcomer, efforts: { listed: [] } }],
    seats: preset.seats.map(seat => (seat.role !== 'Builder' ? seat : { ...seat, provider, modelId: newcomer, physicalKey: `${provider}::${newcomer}`,
      configurationKey: `${provider}::${newcomer}::medium`, tier, configuration: { ...seat.configuration, effort: 'medium' } })) });
  const approvedProviders = stored.record.scope.providers;
  const standingOf = variant => {
    const seat = officialSeatOf(variant, 'Builder');
    return seatStanding({ role: 'Builder', candidate: { adapterId: seat.provider, modelId: seat.modelId }, teamProviders: variant.teamProviders ?? null, approvedProviders, approvedSeat: true,
      verdict: seat.tier === 'recommended' ? { qualified: true, code: 'official_composition_recommended' } : null,
      continuity: seat.tier === 'recommended' ? null : CONTINUITY_POLICY.OFFICIAL_PROVISIONAL });
  };
  // The unchanged official fixture: the approval is valid and every seat of the composition stands inside the approved policy.
  const same = evaluateOfficialApproval(stored, preset);
  assert.equal(same.state, 'valid');
  assert.ok(Object.keys(same.grants ?? {}).length > 0, 'the approval states its grants');
  for (const [key, value] of Object.entries(same.grants)) assert.equal(value, false, `approval grant ${key}`);
  for (const seat of preset.seats.filter(row => row.available)) {
    const standing = seatStanding({ role: seat.role, candidate: { adapterId: seat.provider, modelId: seat.modelId }, teamProviders: preset.teamProviders ?? null, approvedProviders, approvedSeat: true,
      verdict: seat.tier === 'recommended' ? { qualified: true, code: 'official_composition_recommended' } : null, continuity: seat.tier === 'recommended' ? null : CONTINUITY_POLICY.OFFICIAL_PROVISIONAL });
    assert.equal(standing.approval.provider.authorized && standing.approval.provider.approved, true, `${seat.role}: inside the approved providers`);
    noGrants(standing.grants);
  }
  // Inside the policy (recommended): the approval stays valid with a recorded substitution; the standing is qualified and eligible; the route launches.
  const inside = moved('recommended');
  const insideApproval = evaluateOfficialApproval(stored, inside);
  assert.equal(insideApproval.state, 'valid');
  assert.equal(insideApproval.policySubstitutions?.[0]?.rule, SUBSTITUTION_RULE.INSIDE_POLICY);
  const insideStanding = standingOf(inside);
  assert.deepEqual([insideStanding.approval.standing.inside, insideStanding.qualification.state, insideStanding.eligibility.eligible], [true, 'qualified', true]);
  const insideRoute = officialTeamRoute({ role: 'Builder', selection: O_SELECTION, approval: insideApproval, seat: { ...officialSeatOf(inside, 'Builder'), nativeAgent: { agent: 'team-builder' } }, linked: true, admissionActive: true });
  assert.equal(insideRoute.decision, 'ROUTED');
  assert.deepEqual([insideRoute.officialTeam.standing.qualification.state, insideRoute.officialTeam.standing.eligibility.eligible], ['qualified', true]);
  // Outside the policy (provisional, no evidence of its own): the approval is stale with the gap the standing names; the standing is unknown, not qualified.
  const outside = moved('provisional');
  const outsideApproval = evaluateOfficialApproval(stored, outside);
  assert.equal(outsideApproval.state, 'stale');
  const gap = outsideApproval.staleEvents.find(row => row.event === 'model_outside_authorized_set').policyGap;
  const outsideStanding = standingOf(outside);
  assert.equal(outsideStanding.approval.standing.gap, gap);
  assert.equal(outsideStanding.approval.standing.inside, false);
  assert.equal(outsideStanding.qualification.state, 'unknown');
  assert.equal(officialTeamRoute({ role: 'Builder', selection: O_SELECTION, approval: outsideApproval, seat: { ...officialSeatOf(outside, 'Builder'), nativeAgent: { agent: 'team-builder' } }, linked: true, admissionActive: true }).reasonCode, 'official_team_approval_stale');
  // A provider outside the authorized ones: the approval says new_provider, the standing says unauthorized, the route says provider_not_in_team.
  const foreign = moved('recommended', 'opencode-go');
  const foreignApproval = evaluateOfficialApproval(stored, foreign);
  assert.ok(foreignApproval.staleEvents.some(row => row.event === 'new_provider' && row.provider === 'opencode-go'));
  const foreignStanding = standingOf(foreign);
  assert.equal(foreignStanding.approval.provider.authorized, false);
  assert.equal(foreignStanding.eligibility.reason, PROVIDER_NOT_IN_TEAM);
  const foreignRoute = officialRoute({ ...officialSeatOf(foreign, 'Builder'), nativeAgent: { agent: 'team-builder' } });
  assert.equal(foreignRoute.reasonCode, PROVIDER_NOT_IN_TEAM);
  assert.equal(foreignRoute.officialTeam.standing.provider.authorized, foreignStanding.approval.provider.authorized);
  assert.equal(foreignRoute.officialTeam.standing.provider.approvalRecorded, false, 'the route states no approved provider list: only the authorization limits it');
  // The router reads the same facts for the same candidates: an unauthorized provider is refused, an unknown qualification is unknown, a qualified model is not replaced.
  const onRouter = (seat, rows, over = {}) => qRoute(qStrategy([qSeat('Builder', seat, over)]), rows);
  const routerQualified = onRouter(ALT, [ALT]);
  assert.equal(routerQualified.seatQualification, undefined);
  assert.equal(routerQualified.model.modelId, ALT.modelId);
  assert.equal(insideStanding.qualification.state, 'qualified');
  const routerUnknown = onRouter(SEAT_UNK, [SEAT_UNK], { standard: { version: 'v1' } });
  assert.equal(routerUnknown.seatQualification.state, outsideStanding.qualification.state);
  const routerForeign = qRoute(qStrategy([qSeat('Builder', qModel('opencode-go', 'go-official'))]), [qModel('opencode-go', 'go-official'), ALT], { eligibility: { ...qOpen, 'opencode-go': { ok: true } } });
  assert.equal(rejected(routerForeign, 'go-official').reasonCode, foreignRoute.reasonCode);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// 03B correction: the official team route applies the provider policy of the project before it judges the seat. The policy that applies is the
// intersection of the resolved policy (project profile, else global profile, else the central default) and the official team's own providers; an
// empty intersection authorizes nothing and never falls back to the central default. The cache route and the service route answer the same.
import { mkdir as mkdirOfficial, writeFile as writeOfficial, realpath, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeTeamSelection } from '../src/global/team/team-selection.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { saveGlobalTeamProviders } from '../src/global/profile.js';
import { officialRouteProviders } from '../src/global/team/official-team-approval.js';

const BUILDER_SEAT_PROVIDER = 'claude';   // official fixture: the Builder seat is on claude (team-builder), the Reviewer seat on codex (team-reviewer-codex)
const REVIEWER_SEAT_PROVIDER = 'codex';
const OFFICIAL_TEAM_DEPS = home => ({ getService: async () => serviceFor(home, approvalWorld().claude), env: {}, userHome: home, evidence: approvalEvidence(approvalWorld()) });

/** An approved official team on a scratch home, a project that selects it, a linked task with active admission, and optionally a policy. */
async function officialProject(t, { project: projectProviders = null, global: globalProviders = null } = {}) {
  const { home } = await approvedWorld(t);
  const base = join(home, 'project');
  await mkdirOfficial(base);
  const project = await realpath(base);
  execFileSync('git', ['init', '-q', project], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
  const taskDir = join(project, '.ai', 'tasks', 'task-1');
  await mkdirOfficial(taskDir, { recursive: true });
  await writeOfficial(join(taskDir, 'task.md'), '# Task\n\nImplement the fixture.\n');
  await writeOfficial(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: project,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date().toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const contract = admissionContractPath(home, project);
  await mkdirOfficial(join(contract, '..'), { recursive: true });
  await writeOfficial(contract, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true }));
  await writeTeamSelection({ homeDir: home, projectRoot: project, scope: 'project', team: 'default' });
  if (projectProviders) { await mkdirOfficial(join(project, '.harness')); await writeOfficial(join(project, '.harness', 'kairo.json'), JSON.stringify({ teamProviders: projectProviders })); }
  if (globalProviders) await saveGlobalTeamProviders(home, globalProviders);
  return { home, project };
}
const cacheRouteOf = (w, role, { linked = true, deps = {} } = {}) => readTeamRoute({ role, cwd: w.project, homeDir: w.home, ...(linked ? { taskId: 'task-1', admissionContract: 1 } : {}) },
  { resolveRoot: async () => w.project, now: () => APPROVAL_NOW, env: { HOME: w.home }, officialTeam: OFFICIAL_TEAM_DEPS(w.home), ...deps });
const serviceRouteOf = (w, role) => createConversationService({ homeDir: w.home, resolveRoot: async () => w.project, now: () => APPROVAL_NOW, readProjectStrategy: async () => null,
  listRunRecords: async () => [], officialTeam: OFFICIAL_TEAM_DEPS(w.home) }).routeProjectExecution(role, w.project);
const shape = answer => ({ decision: answer.decision, provider: answer.provider, model: answer.model, launchable: answer.officialTeam?.launchable, execution: answer.officialTeam?.execution,
  standing: answer.officialTeam?.standing });
const notRouted = (answer, label) => {
  assert.equal(answer.decision, 'OFFICIAL_TEAM_BLOCKED', `${label}: ${JSON.stringify(answer.why)}`);
  assert.deepEqual([answer.provider, answer.model, answer.agentName], [null, null, null], label);
  assert.equal(answer.officialTeam.launchable, false, label);
  assert.equal(answer.officialTeam.standing.provider.authorized, false, label);
  assert.equal(answer.officialTeam.standing.eligibility.eligible, false, label);
  assert.equal(answer.officialTeam.standing.eligibility.reason, PROVIDER_NOT_IN_TEAM, label);
};
const namesCause = (answer, label) => {
  assert.equal(answer.reasonCode, PROVIDER_NOT_IN_TEAM, label);
  assert.match(answer.why, /not an authorized team provider.*no other team stands in/, label);
};

test('T1: a project restricted to claude does not route an official codex seat, on the cache route and the service route; the blocked answer names the cause', async t => {
  for (const scope of ['project', 'global']) {
    const w = await officialProject(t, { [scope]: ['claude'] });
    const cached = await cacheRouteOf(w, 'Reviewer');
    notRouted(cached, `${scope} cache`);
    namesCause(cached, `${scope} cache`);
    assert.match(cached.why, new RegExp(`${REVIEWER_SEAT_PROVIDER}, which is not an authorized team provider \\(claude\\)`), scope);
    const served = await serviceRouteOf(w, 'Reviewer');
    notRouted(served, `${scope} service`);
    // The seat the policy allows still routes on the cache route: the restriction is the provider, not the team.
    assert.equal((await cacheRouteOf(w, 'Builder')).decision, 'ROUTED', `${scope}: the claude seat is inside the policy`);
  }
});

test('T2: a project restricted to codex does not route an official claude seat, on the cache route and the service route', async t => {
  for (const scope of ['project', 'global']) {
    const w = await officialProject(t, { [scope]: ['codex'] });
    const cached = await cacheRouteOf(w, 'Builder');
    notRouted(cached, `${scope} cache`);
    namesCause(cached, `${scope} cache`);
    assert.match(cached.why, new RegExp(`${BUILDER_SEAT_PROVIDER}, which is not an authorized team provider \\(codex\\)`), scope);
    notRouted(await serviceRouteOf(w, 'Builder'), `${scope} service`);
    assert.equal((await cacheRouteOf(w, 'Reviewer')).decision, 'ROUTED', `${scope}: the codex seat is inside the policy`);
  }
});

test('T3: without an additional restriction the official seats route as before (pin), and an explicit claude and codex policy changes nothing', async t => {
  for (const providers of [null, ['claude', 'codex']]) {
    const w = await officialProject(t, providers ? { project: providers } : {});
    for (const [role, provider] of [['Builder', BUILDER_SEAT_PROVIDER], ['Reviewer', REVIEWER_SEAT_PROVIDER]]) {
      const cached = await cacheRouteOf(w, role);
      assert.equal(cached.decision, 'ROUTED', `${providers}: ${role}: ${cached.why}`);
      assert.equal(cached.provider, provider);
      assert.equal(cached.assignmentSource, 'officialTeam');
      const served = await serviceRouteOf(w, role);
      assert.equal(served.decision, 'OFFICIAL_TEAM_BLOCKED', 'the service route has no linked task: it never launched, and still does not');
      assert.equal(served.reasonCode, 'official_team_execution_not_authorized');
      assert.deepEqual([served.officialTeam.standing.provider.authorized, served.officialTeam.standing.eligibility.eligible], [true, true], `${providers}: ${role}`);
    }
  }
});

test('T4: an empty intersection of the policies authorizes nothing and never falls back to the central default', async t => {
  // The project allows a provider the official team does not use: the intersection is empty.
  const w = await officialProject(t, { project: ['cursor'] });
  for (const role of ['Builder', 'Reviewer']) {
    const cached = await cacheRouteOf(w, role);
    notRouted(cached, `${role} cache`);
    namesCause(cached, `${role} cache`);
    assert.doesNotMatch(cached.why, /\(claude|codex\)|claude, codex/, 'the answer does not name the central default as the authorized list');
    notRouted(await serviceRouteOf(w, role), `${role} service`);
  }
  // The helper that forms the policy: the intersection, empty stays empty, the central default is used only when nothing restricts.
  assert.deepEqual(officialRouteProviders({ resolved: ['cursor'], preset: null }), []);
  assert.deepEqual(officialRouteProviders({ resolved: [], preset: null }), []);
  assert.deepEqual(officialRouteProviders({ resolved: ['claude', 'codex', 'cursor'], preset: { teamProviders: ['cursor'] } }), ['cursor']);
  assert.deepEqual(officialRouteProviders({ resolved: ['claude'], preset: { teamProviders: ['codex'] } }), []);
  assert.deepEqual(officialRouteProviders({ resolved: ['claude', 'codex'], preset: { teamProviders: ['codex'] } }), ['codex']);
  assert.deepEqual(officialRouteProviders({ resolved: [...TEAM_PROVIDERS], preset: null }).sort(), [...TEAM_PROVIDERS].sort());
  // The preset's own providers limit the route too (the official team states them on the cache route through an injected state).
  const state = await readOfficialTeamState({ homeDir: w.home, env: {}, now: APPROVAL_NOW }, { officialTeam: OFFICIAL_TEAM_DEPS(w.home) });
  const narrowed = { ...state, preset: { ...state.preset, teamProviders: [BUILDER_SEAT_PROVIDER] } };
  const open = await officialProject(t, {});
  const viaPreset = await cacheRouteOf(open, 'Reviewer', { deps: { officialTeamState: narrowed } });
  notRouted(viaPreset, 'preset limited to claude');
  assert.equal((await cacheRouteOf(open, 'Builder', { deps: { officialTeamState: narrowed } })).decision, 'ROUTED');
  // No path to the empty policy falls to the central one: the router itself reads [] as "nothing authorized".
  assert.equal(officialTeamRoute({ role: 'Builder', selection: O_SELECTION, approval: O_VALID, seat: { ...O_SEAT, provider: 'claude', modelId: 'm', tier: 'recommended' }, linked: true, admissionActive: true, teamProviders: [] }).decision, 'OFFICIAL_TEAM_BLOCKED');
});

test('T5: parity: the cache route and the service route answer the same for the same home, policy and selection', async t => {
  const scenarios = [{}, { project: ['claude'] }, { project: ['codex'] }, { project: ['cursor'] }, { global: ['claude'] }, { global: ['codex'] }, { project: ['claude', 'codex'] }];
  for (const policy of scenarios) {
    const w = await officialProject(t, policy);
    for (const role of ['Builder', 'Reviewer']) {
      // Same inputs on both routes: no task link (the service route never carries one), so the answers must be equal field by field that matters.
      const cached = await cacheRouteOf(w, role, { linked: false });
      const served = await serviceRouteOf(w, role);
      assert.deepEqual(shape(cached), shape(served), `${JSON.stringify(policy)} ${role}`);
      assert.equal(cached.reasonCode, served.reasonCode, `${JSON.stringify(policy)} ${role}`);
      // Equal is not enough (both could be wrong together): the answer is also the one the policy of the project states.
      const allowed = policy.project ?? policy.global ?? AUTHORIZED;
      const seatProvider = role === 'Builder' ? BUILDER_SEAT_PROVIDER : REVIEWER_SEAT_PROVIDER;
      assert.equal(served.officialTeam.standing.provider.authorized, allowed.includes(seatProvider), `${JSON.stringify(policy)} ${role}`);
    }
  }
});

test('T6: no implicit grants: the approval grants and the standing grants stay false in every case, and a route writes no approval', async t => {
  const approvalFile = home => harnessHomePaths(home).officialTeamApprovalPath;
  for (const policy of [{}, { project: ['claude'] }, { project: ['codex'] }, { project: ['cursor'] }]) {
    const w = await officialProject(t, policy);
    const before = await readFile(approvalFile(w.home), 'utf8');
    for (const role of ['Builder', 'Reviewer']) {
      for (const answer of [await cacheRouteOf(w, role), await cacheRouteOf(w, role, { linked: false }), await serviceRouteOf(w, role)]) {
        noGrants(answer.officialTeam.standing.grants);
        assert.equal(answer.officialTeam.approval.state, 'valid');
      }
    }
    const state = await readOfficialTeamState({ homeDir: w.home, env: {}, now: APPROVAL_NOW }, { officialTeam: OFFICIAL_TEAM_DEPS(w.home) });
    assert.equal(state.approval.state, 'valid');
    for (const [key, value] of Object.entries(state.approval.grants)) assert.equal(value, false, `approval grant ${key} for ${JSON.stringify(policy)}`);
    assert.equal(await readFile(approvalFile(w.home), 'utf8'), before, 'a route never writes the approval');
  }
});

// 03B corrective batch 2 (odd/tasks/runtime-stage-03.md 03B-L10 to 03B-L14): on the official route the providers a project may use are the INTERSECTION of the
// applicable limits (the explicit global list, the explicit project list, the official team's own list), never the precedence of resolveTeamProviders (the project
// profile wins over the global one). A project may restrict an explicit global authority, never widen it. An absent limit adds no restriction; an explicitly empty
// limit authorizes nothing; an invalid one is an error (fail closed). The cache route and the service route answer the same.
import { getGlobalProfilePath, getProjectProfilePath } from '../src/global/profile.js';

/** `officialProject` plus profile files written as plain JSON at the paths the profile module gives, so any value (empty, invalid) can be stated. */
async function limitedProject(t, { project, global } = {}) {
  const w = await officialProject(t, {});
  if (project !== undefined) {
    await mkdirOfficial(join(w.project, '.harness'), { recursive: true });
    await writeOfficial(getProjectProfilePath(w.project), JSON.stringify({ teamProviders: project }));
  }
  if (global !== undefined) {
    await mkdirOfficial(harnessHomePaths(w.home).root, { recursive: true });
    const current = await readFile(getGlobalProfilePath(w.home), 'utf8').then(JSON.parse, () => ({}));
    await writeOfficial(getGlobalProfilePath(w.home), JSON.stringify({ ...current, teamProviders: global }));
  }
  return w;
}
const serviceRouteWith = (w, role, deps = {}) => createConversationService({ homeDir: w.home, resolveRoot: async () => w.project, now: () => APPROVAL_NOW, readProjectStrategy: async () => null,
  listRunRecords: async () => [], officialTeam: OFFICIAL_TEAM_DEPS(w.home), ...deps }).routeProjectExecution(role, w.project);
const SEAT_PROVIDERS = { Builder: BUILDER_SEAT_PROVIDER, Reviewer: REVIEWER_SEAT_PROVIDER };
const authorizedOf = answer => answer.officialTeam.standing.provider.authorized;
const isAuthorized = (answer, label) => {
  assert.equal(authorizedOf(answer), true, label);
  assert.equal(answer.officialTeam.standing.eligibility.eligible, true, label);
};
/** One scenario through both routes (cache: no task link, so the answers compare with the service route's). `expect` is { Builder, Reviewer } booleans, or 'error'. */
async function runScenario(t, scenario, { routes = ['cache', 'service'] } = {}) {
  const w = await limitedProject(t, scenario.profiles);
  const deps = scenario.deps ?? {};
  let narrowed = null;
  if (scenario.preset) {
    const state = await readOfficialTeamState({ homeDir: w.home, env: {}, now: APPROVAL_NOW }, { officialTeam: OFFICIAL_TEAM_DEPS(w.home) });
    narrowed = { ...state, preset: { ...state.preset, teamProviders: scenario.preset } };
  }
  const answers = {};
  for (const role of Object.keys(SEAT_PROVIDERS)) {
    const calls = {
      cache: () => cacheRouteOf(w, role, { linked: false, deps: { ...deps, ...(scenario.snapshot ? { snapshot: scenario.snapshot } : {}), ...(narrowed ? { officialTeamState: narrowed } : {}) } }),
      service: () => serviceRouteWith(w, role, deps)
    };
    for (const route of routes) {
      const label = `${scenario.id} ${route} ${role}`;
      if (scenario.expect === 'error') { await assert.rejects(calls[route](), /teamProviders/, label); continue; }
      const answer = await calls[route]();
      answers[`${route}:${role}`] = answer;
      if (scenario.expect[role]) isAuthorized(answer, label);
      else notRouted(answer, label);
    }
  }
  return { w, answers };
}
const bothRoutes = async (t, scenarios) => { for (const scenario of scenarios) await runScenario(t, scenario); };

test('U1: global claude and project codex: the official codex seat is not authorized on either route (the project cannot widen the global authority)', async t => {
  await bothRoutes(t, [{ id: 'U1', profiles: { global: ['claude'], project: ['codex'] }, expect: { Builder: false, Reviewer: false } }]);
});

test('U2: global codex and project claude: the official claude seat is not authorized on either route', async t => {
  await bothRoutes(t, [{ id: 'U2', profiles: { global: ['codex'], project: ['claude'] }, expect: { Builder: false, Reviewer: false } }]);
});

test('U3: a project restricts a broader global: the codex seat is not authorized and the claude seat is; a project listing more than the global gains nothing', async t => {
  await bothRoutes(t, [
    { id: 'U3 restrict', profiles: { global: ['claude', 'codex'], project: ['claude'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'U3 restrict codex', profiles: { global: ['claude', 'codex'], project: ['codex'] }, expect: { Builder: false, Reviewer: true } },
    { id: 'U3 no widening', profiles: { global: ['claude'], project: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'U3 no widening codex', profiles: { global: ['codex'], project: ['claude', 'codex'] }, expect: { Builder: false, Reviewer: true } }
  ]);
});

test('U4: no additional restriction: the official seats route as before (pin)', async t => {
  const { w } = await runScenario(t, { id: 'U4', profiles: {}, expect: { Builder: true, Reviewer: true } });
  assert.equal((await cacheRouteOf(w, 'Builder')).decision, 'ROUTED');
  assert.equal((await cacheRouteOf(w, 'Reviewer')).decision, 'ROUTED');
  // A project alone, or a global alone, is still the only stated limit (pin).
  await bothRoutes(t, [
    { id: 'U4 project only', profiles: { project: ['claude'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'U4 global only', profiles: { global: ['codex'] }, expect: { Builder: false, Reviewer: true } }
  ]);
});

test('U5: a global limit that is explicitly empty authorizes nothing: it is an error, never the central default and never the project list', async t => {
  await bothRoutes(t, [
    { id: 'U5 global empty', profiles: { global: [] }, expect: 'error' },
    { id: 'U5 global empty, project codex', profiles: { global: [], project: ['codex'] }, expect: 'error' },
    { id: 'U5 global empty, project claude', profiles: { global: [], project: ['claude'] }, expect: 'error' }
  ]);
});

test('U6: a project limit that is explicitly empty authorizes nothing: it is an error, never the central default and never the global list', async t => {
  await bothRoutes(t, [
    { id: 'U6 project empty', profiles: { project: [] }, expect: 'error' },
    { id: 'U6 project empty, global claude', profiles: { project: [], global: ['claude'] }, expect: 'error' },
    { id: 'U6 project empty, global codex', profiles: { project: [], global: ['codex'] }, expect: 'error' }
  ]);
});

test('U7: the official team own providers intersect with both profile limits (cache route, the route that carries the composed official team)', async t => {
  const cases = [
    { id: 'U7 narrower than both', profiles: { global: ['claude', 'codex'], project: ['claude', 'codex'] }, preset: ['codex'], expect: { Builder: false, Reviewer: true } },
    { id: 'U7 narrower than both, claude', profiles: { global: ['claude', 'codex'], project: ['claude', 'codex'] }, preset: ['claude'], expect: { Builder: true, Reviewer: false } },
    { id: 'U7 three limits', profiles: { global: ['claude'], project: ['claude', 'codex'] }, preset: ['claude', 'codex'], expect: { Builder: true, Reviewer: false } },
    { id: 'U7 disjoint from the profiles', profiles: { global: ['claude'], project: ['claude'] }, preset: ['codex'], expect: { Builder: false, Reviewer: false } },
    { id: 'U7 preset empty', profiles: { global: ['claude', 'codex'] }, preset: [], expect: { Builder: false, Reviewer: false } }
  ];
  for (const scenario of cases) await runScenario(t, scenario, { routes: ['cache'] });
  // The same standing through the helper signature c267d7383 already had.
  assert.deepEqual(officialRouteProviders({ resolved: ['claude', 'codex'], preset: { teamProviders: ['codex'] } }), ['codex']);
});

test('U8: a dependency override narrows the live limits, [] included, the explicit global limit still applies, and it cannot widen the project profile (03B-L15: an injected input is an additional restriction, never a replacement)', async t => {
  await bothRoutes(t, [
    { id: 'U8 override empty, global claude+codex', profiles: { global: ['claude', 'codex'] }, deps: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U8 override empty, no profile', profiles: {}, deps: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U8 override codex, global claude', profiles: { global: ['claude'] }, deps: { teamProviders: ['codex'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U8 override claude+codex, global claude', profiles: { global: ['claude'] }, deps: { teamProviders: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'U8 override claude, global claude+codex', profiles: { global: ['claude', 'codex'] }, deps: { teamProviders: ['claude'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'U8 override codex, no global', profiles: {}, deps: { teamProviders: ['codex'] }, expect: { Builder: false, Reviewer: true } },
    { id: 'U8 override cannot widen the project profile', profiles: { project: ['codex'] }, deps: { teamProviders: ['claude'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U8 override with an explicitly empty global', profiles: { global: [] }, deps: { teamProviders: ['claude'] }, expect: 'error' }
  ]);
});

test('U9: the snapshot narrows the live limits on the cache route, [] included; an override takes precedence over the snapshot; the explicit global limit still applies; the snapshot cannot widen the project profile (03B-L15: an injected input is an additional restriction, never a replacement)', async t => {
  const cases = [
    { id: 'U9 snapshot empty', profiles: {}, snapshot: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U9 snapshot empty, global claude+codex', profiles: { global: ['claude', 'codex'] }, snapshot: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U9 snapshot codex, global claude', profiles: { global: ['claude'] }, snapshot: { teamProviders: ['codex'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U9 snapshot cannot widen the project profile', profiles: { project: ['codex'] }, snapshot: { teamProviders: ['claude'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U9 override beats the snapshot', profiles: {}, deps: { teamProviders: ['claude'] }, snapshot: { teamProviders: ['codex'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'U9 override empty beats the snapshot', profiles: {}, deps: { teamProviders: [] }, snapshot: { teamProviders: ['claude', 'codex'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'U9 snapshot without a list', profiles: { global: ['codex'] }, snapshot: {}, expect: { Builder: false, Reviewer: true } }
  ];
  for (const scenario of cases) await runScenario(t, scenario, { routes: ['cache'] });
});

test('U10: parity: the service route and the cache route give the same standing, reason code and answer for the same home, profiles, dependencies and seat', async t => {
  const scenarios = [
    { id: 'p1', profiles: { global: ['claude'], project: ['codex'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'p2', profiles: { global: ['codex'], project: ['claude'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'p3', profiles: { global: ['claude', 'codex'], project: ['claude'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'p4', profiles: {}, expect: { Builder: true, Reviewer: true } },
    { id: 'p5', profiles: { global: ['claude'], project: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'p6', profiles: { global: ['claude', 'codex'] }, deps: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } },
    { id: 'p7', profiles: { global: ['claude'] }, deps: { teamProviders: ['codex'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'p8', profiles: { global: ['claude', 'codex'] }, deps: { teamProviders: ['codex'] }, expect: { Builder: false, Reviewer: true } },
    { id: 'p9', profiles: { global: [], project: ['codex'] }, expect: 'error' },
    { id: 'p10', profiles: { project: [] }, expect: 'error' }
  ];
  for (const scenario of scenarios) {
    const { answers } = await runScenario(t, scenario);
    if (scenario.expect === 'error') continue;
    for (const role of Object.keys(SEAT_PROVIDERS)) {
      const cached = answers[`cache:${role}`], served = answers[`service:${role}`];
      assert.deepEqual(shape(cached), shape(served), `${scenario.id} ${role}`);
      assert.equal(cached.reasonCode, served.reasonCode, `${scenario.id} ${role}`);
      assert.equal(authorizedOf(served), scenario.expect[role], `${scenario.id} ${role}`);
      assert.equal(authorizedOf(cached), authorizedOf(served), `${scenario.id} ${role}`);
    }
  }
  // An error on one route is an error on the other, with the same message.
  const w = await limitedProject(t, { global: ['claude'], project: ['nonsense'] });
  const messages = [];
  for (const call of [() => cacheRouteOf(w, 'Builder', { linked: false }), () => serviceRouteWith(w, 'Builder')]) {
    messages.push(await call().then(() => null, error => error.message));
  }
  assert.ok(messages[0] && messages[0] === messages[1], `both routes fail the same way: ${messages}`);
});

test('U11: no implicit grants: the grants stay false, and the approval file bytes do not change, in the intersection scenarios', async t => {
  const approvalFile = home => harnessHomePaths(home).officialTeamApprovalPath;
  for (const profiles of [{ global: ['claude'], project: ['codex'] }, { global: ['claude', 'codex'], project: ['claude'] }, { global: ['codex'], project: ['claude', 'codex'] }, {}]) {
    const w = await limitedProject(t, profiles);
    const before = await readFile(approvalFile(w.home), 'utf8');
    for (const role of Object.keys(SEAT_PROVIDERS)) {
      for (const answer of [await cacheRouteOf(w, role), await cacheRouteOf(w, role, { linked: false }), await serviceRouteWith(w, role)]) {
        noGrants(answer.officialTeam.standing.grants);
        assert.equal(answer.officialTeam.approval.state, 'valid');
      }
    }
    const state = await readOfficialTeamState({ homeDir: w.home, env: {}, now: APPROVAL_NOW }, { officialTeam: OFFICIAL_TEAM_DEPS(w.home) });
    for (const [key, value] of Object.entries(state.approval.grants)) assert.equal(value, false, `approval grant ${key} for ${JSON.stringify(profiles)}`);
    assert.equal(await readFile(approvalFile(w.home), 'utf8'), before, `the approval file is unchanged for ${JSON.stringify(profiles)}`);
  }
});

test('U12: invalid configuration stays fail closed: an invalid teamProviders in either profile is an error on both routes, never a permissive answer', async t => {
  for (const invalid of [['opencode'], ['nonsense'], 'claude', [], { claude: true }]) {
    await bothRoutes(t, [
      { id: `U12 project ${JSON.stringify(invalid)}`, profiles: { project: invalid }, expect: 'error' },
      { id: `U12 global ${JSON.stringify(invalid)}`, profiles: { global: invalid }, expect: 'error' },
      // The profile that the precedence would have ignored is still a limit: it cannot be skipped to a permissive answer.
      { id: `U12 global ${JSON.stringify(invalid)} under a valid project`, profiles: { global: invalid, project: ['claude'] }, expect: 'error' },
      { id: `U12 project ${JSON.stringify(invalid)} over a valid global`, profiles: { project: invalid, global: ['claude'] }, expect: 'error' }
    ]);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// 03B corrective batch 3 (odd/tasks/runtime-stage-03.md 03B-L15): the official route reads the profile limits LIVE on every resolution and fails closed.
// Missing file or a profile without teamProviders adds no limit; an unreadable or malformed profile (read error, parse error, non-object) authorizes
// nothing (the loader error propagates). An injected list (override or snapshot) is an ADDITIONAL restriction: it can only narrow the live global limit,
// the live project limit and the official team limit, never widen or replace them. An explicitly empty injected list authorizes nothing.
import { rm as rmOfficial } from 'node:fs/promises';

const RAW_BAD = '{ this is not json';
/** Make `path` unreadable in a deterministic way: a directory in place of the file, so readFile throws (no chmod, no platform dependence). */
async function directoryAt(path) { await rmOfficial(path, { recursive: true, force: true }); await mkdirOfficial(path, { recursive: true }); }
async function rawProfile(path, text) { await mkdirOfficial(join(path, '..'), { recursive: true }); await writeOfficial(path, text); }
const BROKEN = /Invalid profile file at|EISDIR|illegal operation on a directory/;

/** One scenario of corrective batch 3. `setup(w)` shapes the profile files; `expect` is { Builder, Reviewer } or 'error'. A snapshot is a cache-route input only. */
async function liveScenario(t, scenario, { routes = ['cache', 'service'], linked = false } = {}) {
  const w = await limitedProject(t, scenario.profiles ?? {});
  if (scenario.setup) await scenario.setup(w);
  const answers = {}; const errors = {};
  for (const role of Object.keys(SEAT_PROVIDERS)) {
    const calls = {
      cache: () => cacheRouteOf(w, role, { linked, deps: { ...(scenario.deps ?? {}), ...(scenario.snapshot ? { snapshot: scenario.snapshot } : {}) } }),
      service: () => serviceRouteWith(w, role, scenario.deps ?? {})
    };
    for (const route of routes) {
      const label = `${scenario.id} ${route} ${role}`;
      if (scenario.expect === 'error') {
        errors[`${route}:${role}`] = await calls[route]().then(() => assert.fail(`Missing expected rejection: ${label}`), error => error.message);
        assert.match(errors[`${route}:${role}`], scenario.error ?? BROKEN, label);
        continue;
      }
      const answer = await calls[route]();
      answers[`${route}:${role}`] = answer;
      if (scenario.expect[role]) isAuthorized(answer, label); else notRouted(answer, label);
    }
  }
  return { w, answers, errors };
}
const globalPath = w => getGlobalProfilePath(w.home);
const projectPath = w => getProjectProfilePath(w.project);

test('V1: a global profile with malformed JSON rejects both routes, even under a valid project profile; nothing is authorized', async t => {
  const { errors } = await liveScenario(t, { id: 'V1', profiles: { project: ['claude', 'codex'] }, setup: w => rawProfile(globalPath(w), RAW_BAD), expect: 'error' });
  assert.match(errors['cache:Builder'], /Invalid profile file at .*\.json/);
  // A non-object and a truncated document are the same class.
  for (const text of ['[]', '"claude"', '', '{"teamProviders": ["claude"]']) {
    await liveScenario(t, { id: `V1 ${JSON.stringify(text)}`, profiles: { project: ['claude', 'codex'] }, setup: w => rawProfile(globalPath(w), text), expect: 'error' });
  }
});

test('V2: a global profile that cannot be read (a directory in its place) rejects both routes', async t => {
  await liveScenario(t, { id: 'V2', profiles: { project: ['claude', 'codex'] }, setup: w => directoryAt(globalPath(w)), expect: 'error' });
  await liveScenario(t, { id: 'V2 no project profile', profiles: {}, setup: w => directoryAt(globalPath(w)), expect: 'error' });
});

test('V3: a malformed or unreadable project profile rejects both routes, including when an override or a snapshot is injected (the live file is still read)', async t => {
  for (const [kind, setup] of [['malformed', w => rawProfile(projectPath(w), RAW_BAD)], ['unreadable', w => directoryAt(projectPath(w))]]) {
    await liveScenario(t, { id: `V3 ${kind}`, profiles: { global: ['claude', 'codex'] }, setup, expect: 'error' });
    await liveScenario(t, { id: `V3 ${kind} with an override`, profiles: {}, setup, deps: { teamProviders: ['claude', 'codex'] }, expect: 'error' });
    await liveScenario(t, { id: `V3 ${kind} with a snapshot`, profiles: {}, setup, snapshot: { teamProviders: ['claude', 'codex'] }, expect: 'error' }, { routes: ['cache'] });
  }
});

test('V4: legitimately missing profile files, and a valid profile without teamProviders, add no limit: the official seats route as before (pin)', async t => {
  await liveScenario(t, { id: 'V4 neither exists', profiles: {}, setup: async w => { await rmOfficial(globalPath(w), { force: true }); await rmOfficial(projectPath(w), { force: true }); },
    expect: { Builder: true, Reviewer: true } });
  await liveScenario(t, { id: 'V4 profiles without teamProviders', profiles: {}, setup: async w => { await rawProfile(globalPath(w), JSON.stringify({ other: 1 })); await rawProfile(projectPath(w), JSON.stringify({ other: 2 })); },
    expect: { Builder: true, Reviewer: true } });
});

test('V5: a snapshot captured before the project narrowed its list cannot keep the revoked provider (cache route); the live project limit applies', async t => {
  await liveScenario(t, { id: 'V5 snapshot both, project claude', profiles: { project: ['claude'] }, snapshot: { teamProviders: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } }, { routes: ['cache'] });
  await liveScenario(t, { id: 'V5 snapshot both, project codex', profiles: { project: ['codex'] }, snapshot: { teamProviders: ['claude', 'codex'] }, expect: { Builder: false, Reviewer: true } }, { routes: ['cache'] });
});

test('V6: a snapshot captured before a later global restriction cannot keep the revoked provider (the global list is read live)', async t => {
  await liveScenario(t, { id: 'V6 snapshot both, global claude', profiles: { global: ['claude'] }, snapshot: { teamProviders: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } }, { routes: ['cache'] });
});

test('V7: an override that tries to widen a live restriction (global or project) cannot: the extra provider stays denied on both routes', async t => {
  await liveScenario(t, { id: 'V7 override widens project', profiles: { project: ['claude'] }, deps: { teamProviders: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } });
  await liveScenario(t, { id: 'V7 override widens global', profiles: { global: ['claude'] }, deps: { teamProviders: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } });
  await liveScenario(t, { id: 'V7 override widens both', profiles: { global: ['claude', 'codex'], project: ['codex'] }, deps: { teamProviders: ['claude', 'codex'] }, expect: { Builder: false, Reviewer: true } });
  await liveScenario(t, { id: 'V7 override replaces project', profiles: { project: ['codex'] }, deps: { teamProviders: ['claude'] }, expect: { Builder: false, Reviewer: false } });
});

test('V8: an explicitly empty snapshot and an explicitly empty override authorize nothing; the central default is never used', async t => {
  await liveScenario(t, { id: 'V8 override empty', profiles: {}, deps: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } });
  await liveScenario(t, { id: 'V8 override empty over live both', profiles: { global: ['claude', 'codex'], project: ['claude', 'codex'] }, deps: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } });
  await liveScenario(t, { id: 'V8 snapshot empty', profiles: {}, snapshot: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } }, { routes: ['cache'] });
  await liveScenario(t, { id: 'V8 snapshot empty over live both', profiles: { global: ['claude', 'codex'], project: ['claude', 'codex'] }, snapshot: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } }, { routes: ['cache'] });
});

test('V9: parity: for the scenarios of V1 to V8 the service route and the cache route give the same standing, reason code and error', async t => {
  const none = async w => { await rmOfficial(globalPath(w), { force: true }); await rmOfficial(projectPath(w), { force: true }); };
  const scenarios = [
    { id: 'v1', profiles: { project: ['claude', 'codex'] }, setup: w => rawProfile(globalPath(w), RAW_BAD), expect: 'error' },
    { id: 'v2', profiles: { project: ['claude', 'codex'] }, setup: w => directoryAt(globalPath(w)), expect: 'error' },
    { id: 'v3 malformed', profiles: {}, setup: w => rawProfile(projectPath(w), RAW_BAD), deps: { teamProviders: ['claude', 'codex'] }, expect: 'error' },
    { id: 'v3 unreadable', profiles: { global: ['claude'] }, setup: w => directoryAt(projectPath(w)), expect: 'error' },
    { id: 'v4 missing', profiles: {}, setup: none, expect: { Builder: true, Reviewer: true } },
    { id: 'v5', profiles: { project: ['claude'] }, deps: { teamProviders: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'v6', profiles: { global: ['claude'] }, deps: { teamProviders: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'v7 global', profiles: { global: ['claude'] }, deps: { teamProviders: ['claude', 'codex'] }, expect: { Builder: true, Reviewer: false } },
    { id: 'v7 project', profiles: { project: ['codex'] }, deps: { teamProviders: ['claude'] }, expect: { Builder: false, Reviewer: false } },
    { id: 'v8', profiles: { global: ['claude', 'codex'] }, deps: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } }
  ];
  for (const scenario of scenarios) {
    const { answers, errors } = await liveScenario(t, scenario);
    for (const role of Object.keys(SEAT_PROVIDERS)) {
      if (scenario.expect === 'error') { assert.equal(errors[`cache:${role}`], errors[`service:${role}`], `${scenario.id} ${role}: same error`); continue; }
      const cached = answers[`cache:${role}`], served = answers[`service:${role}`];
      assert.deepEqual(shape(cached), shape(served), `${scenario.id} ${role}`);
      assert.equal(cached.reasonCode, served.reasonCode, `${scenario.id} ${role}`);
      assert.equal(authorizedOf(served), scenario.expect[role], `${scenario.id} ${role}`);
    }
  }
});

test('V10: a linked launch on the cache route is denied for a provider the project revoked after the snapshot (and for an override that widens), with the cause named', async t => {
  for (const scenario of [
    { id: 'V10 snapshot', profiles: { project: ['claude'] }, snapshot: { teamProviders: ['claude', 'codex'] } },
    { id: 'V10 override', profiles: { project: ['claude'] }, deps: { teamProviders: ['claude', 'codex'] } }]) {
    const { answers } = await liveScenario(t, { ...scenario, expect: { Builder: true, Reviewer: false } }, { routes: ['cache'], linked: true });
    namesCause(answers['cache:Reviewer'], scenario.id);
    assert.equal(answers['cache:Builder'].decision, 'ROUTED', scenario.id);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// 03B corrective batch 4 (odd/tasks/runtime-stage-03.md 03B-L19): the READ and VALIDATION contract of the authorization limits. Only a genuinely missing profile
// file (ENOENT) or a valid profile without teamProviders means "no additional limit"; any other way of failing to read a profile (EACCES, EPERM, ENOTDIR, an
// unexpected read error, a parse error, a non-object, an invalid or empty teamProviders) is an error and the official route authorizes nothing. An injected
// or preset limit that is not a valid limit (an Array or a Set of known provider ids) is an error, never ignored as absent. Each test says whether the operating
// system condition is REAL or SIMULATED (an injected read error: it proves the code path, not the operating-system behavior).
import { chmod as chmodOfficial, access as accessOfficial, mkdtemp as mkdtempOfficial } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { tmpdir as tmpdirOfficial } from 'node:os';
import { resolveOfficialRouteProviders } from '../src/global/team/official-team-approval.js';

/** Whether chmod 000 on a directory really denies traversal for this process (false for root and for filesystems that ignore the mode). The scratch is removed. */
async function permissionDeniesTraversal() {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return { denied: false, why: 'the process runs as root (uid 0)' };
  const base = await mkdtempOfficial(join(tmpdirOfficial(), 'kairo-perm-probe-'));
  const dir = join(base, 'd');
  try {
    await mkdirOfficial(dir); await writeOfficial(join(dir, 'f'), 'x');
    await chmodOfficial(dir, 0o000);
    const denied = await accessOfficial(join(dir, 'f'), fsConstants.R_OK).then(() => false, () => true);
    return { denied, why: denied ? '' : 'chmod 000 does not deny traversal here (fs.access still succeeds)' };
  } finally {
    await chmodOfficial(dir, 0o755).catch(() => {});
    await rmOfficial(base, { recursive: true, force: true });
  }
}
const scratchDir = async (t, label) => {
  const dir = await realpath(await mkdtempOfficial(join(tmpdirOfficial(), `kairo-${label}-`)));
  t.after(() => rmOfficial(dir, { recursive: true, force: true }));
  return dir;
};
/** An injected readFile that fails with `code` for exactly `target` and is the real readFile for every other path. */
const readFileFailingAt = (target, code, message = `${code}: simulated`) => async (path, ...rest) => {
  if (path === target) throw Object.assign(new Error(message), { code });
  return readFile(path, ...rest);
};
const ACCESS_ERROR = /EACCES|EPERM|ENOTDIR|permission denied|not a directory/i;

test('M1 (REAL): genuinely missing profile files and a valid profile without teamProviders add no limit: the official seats route as before (pin)', async t => {
  await liveScenario(t, { id: 'M1 neither file exists', profiles: {}, setup: async w => { await rmOfficial(globalPath(w), { force: true }); await rmOfficial(projectPath(w), { force: true }); },
    expect: { Builder: true, Reviewer: true } });
  await liveScenario(t, { id: 'M1 project .harness directory absent', profiles: {}, setup: async w => { await rmOfficial(join(w.project, '.harness'), { recursive: true, force: true }); },
    expect: { Builder: true, Reviewer: true } });
  await liveScenario(t, { id: 'M1 valid profiles without teamProviders', profiles: {}, setup: async w => { await rawProfile(globalPath(w), JSON.stringify({ other: 1 })); await rawProfile(projectPath(w), JSON.stringify({ other: 2 })); },
    expect: { Builder: true, Reviewer: true } });
});

test('M2 (REAL): a project profile that states teamProviders codex under a .harness directory the process cannot traverse (chmod 000) rejects both routes; the denied provider is not authorized', async t => {
  const probe = await permissionDeniesTraversal();
  if (!probe.denied) { t.skip(`M2 skipped: ${probe.why}`); return; }
  let dir = null;
  try {
    const { errors } = await liveScenario(t, { id: 'M2', profiles: { project: ['codex'] }, error: ACCESS_ERROR,
      setup: async w => { dir = join(w.project, '.harness'); await chmodOfficial(dir, 0o000); }, expect: 'error' });
    for (const [key, message] of Object.entries(errors)) assert.ok(message.includes('kairo.json'), `M2 ${key}: the error names the profile path: ${message}`);
  } finally {
    if (dir) await chmodOfficial(dir, 0o755);
  }
});

test('M3 (REAL): .harness is a regular file, so the project profile path raises ENOTDIR: both routes reject', async t => {
  await liveScenario(t, { id: 'M3', profiles: { project: ['codex'] }, error: /ENOTDIR/,
    setup: async w => { await rmOfficial(join(w.project, '.harness'), { recursive: true, force: true }); await writeOfficial(join(w.project, '.harness'), 'not a directory'); }, expect: 'error' });
});

test('M4 (SIMULATED through the injected readFile): EACCES and EPERM on the project profile and on the global profile reject; the error names the path and keeps the code and the cause', async t => {
  for (const code of ['EACCES', 'EPERM']) {
    for (const which of ['project', 'global']) {
      const home = await scratchDir(t, 'm4h'); const workspaceRoot = await scratchDir(t, 'm4w');
      const target = which === 'project' ? getProjectProfilePath(workspaceRoot) : getGlobalProfilePath(home);
      await mkdirOfficial(join(target, '..'), { recursive: true });
      await writeOfficial(target, JSON.stringify({ teamProviders: ['codex'] }));
      const label = `M4 ${which} ${code}`;
      await assert.rejects(resolveOfficialRouteProviders({ homeDir: home, workspaceRoot, readFile: readFileFailingAt(target, code) }), error => {
        assert.ok(error instanceof Error, label);
        assert.ok(error.message.includes(target), `${label}: names the path: ${error.message}`);
        assert.ok(error.message.includes(code), `${label}: names the code: ${error.message}`);
        assert.equal(error.code, code, label);
        assert.equal(error.cause?.code, code, `${label}: keeps the original error as the cause`);
        return true;
      }, label);
    }
  }
});

test('M5 (REAL and SIMULATED): a directory in place of the file rejects with a loader message that names the path (REAL); an unexpected read error EIO rejects (SIMULATED)', async t => {
  for (const [kind, pathOf] of [['global', globalPath], ['project', projectPath]]) {
    const { w, errors } = await liveScenario(t, { id: `M5 REAL ${kind}`, profiles: {}, setup: w => directoryAt(pathOf(w)), expect: 'error', error: /Invalid profile file at/ });
    for (const [key, message] of Object.entries(errors)) assert.ok(message.includes(pathOf(w)), `M5 ${kind} ${key}: the loader message names the path: ${message}`);
  }
  const home = await scratchDir(t, 'm5h'); const workspaceRoot = await scratchDir(t, 'm5w');
  const target = getProjectProfilePath(workspaceRoot);
  await assert.rejects(resolveOfficialRouteProviders({ homeDir: home, workspaceRoot, readFile: readFileFailingAt(target, 'EIO') }), error => error.code === 'EIO' && error.message.includes(target) && error.message.includes('EIO'), 'M5 SIMULATED EIO');
});

test('M6 (REAL): a malformed profile still rejects and a profile without a restriction still adds none (pin)', async t => {
  for (const [kind, pathOf] of [['global', globalPath], ['project', projectPath]]) {
    await liveScenario(t, { id: `M6 malformed ${kind}`, profiles: {}, setup: w => rawProfile(pathOf(w), RAW_BAD), expect: 'error' });
    await liveScenario(t, { id: `M6 non-object ${kind}`, profiles: {}, setup: w => rawProfile(pathOf(w), '[]'), expect: 'error' });
    await liveScenario(t, { id: `M6 no restriction ${kind}`, profiles: {}, setup: w => rawProfile(pathOf(w), JSON.stringify({ applyMode: 'prompt' })), expect: { Builder: true, Reviewer: true } });
  }
});

const INVALID_LIMITS = [['a string', 'claude'], ['an object', { claude: true }], ['a number', 7], ['zero', 0], ['an Array with a non-string', ['claude', 42]], ['an Array with an unknown id', ['claude', 'nonsense']],
  ['an Array with the legacy id opencode', ['opencode']]];
const namesBad = value => new RegExp(JSON.stringify(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

test('M7: an injected limit that is not a valid limit rejects both routes (override, snapshot) and the pure helper (resolved, global, project, preset), naming the bad value; it is never ignored as absent', async t => {
  for (const [kind, value] of INVALID_LIMITS) {
    const bad = namesBad(Array.isArray(value) ? value.find(item => typeof item !== 'string' || item === 'nonsense' || item === 'opencode') : value);
    await liveScenario(t, { id: `M7 override ${kind}`, profiles: {}, deps: { teamProviders: value }, expect: 'error', error: bad });
    await liveScenario(t, { id: `M7 snapshot ${kind}`, profiles: {}, snapshot: { teamProviders: value }, expect: 'error', error: bad }, { routes: ['cache'] });
    await liveScenario(t, { id: `M7 override ${kind} over a live project limit`, profiles: { project: ['claude'] }, deps: { teamProviders: value }, expect: 'error', error: bad });
    for (const key of ['resolved', 'global', 'project']) {
      assert.throws(() => officialRouteProviders({ [key]: value }), bad, `M7 pure ${key} ${kind}`);
    }
    const home = await scratchDir(t, 'm7h');
    await assert.rejects(resolveOfficialRouteProviders({ homeDir: home, injected: value }), bad, `M7 resolve injected ${kind}`);
  }
  for (const [kind, value] of INVALID_LIMITS.filter(([, v]) => !Array.isArray(v))) {
    assert.throws(() => officialRouteProviders({ preset: { teamProviders: value } }), namesBad(value), `M7 pure preset ${kind}`);
    const home = await scratchDir(t, 'm7p');
    await assert.rejects(resolveOfficialRouteProviders({ homeDir: home, preset: { teamProviders: value } }), namesBad(value), `M7 resolve preset ${kind}`);
  }
  assert.throws(() => officialRouteProviders({ preset: { teamProviders: ['claude', 'nonsense'] } }), /nonsense/, 'M7 pure preset Array with an unknown id');
});

test('M8: valid injected inputs keep their meaning: null or undefined is no limit, an empty Array or Set authorizes nothing and is not an error, a valid Set limits like an Array, the override beats the snapshot (pin)', async t => {
  assert.deepEqual(officialRouteProviders({ resolved: [] }), []);
  assert.deepEqual(officialRouteProviders({ resolved: new Set() }), []);
  assert.deepEqual(officialRouteProviders({ resolved: new Set(['claude']) }), ['claude']);
  assert.deepEqual(officialRouteProviders({ resolved: new Set(['claude', 'codex']), global: ['claude'] }), ['claude']);
  assert.deepEqual(officialRouteProviders({ resolved: ['claude'], project: ['codex'] }), []);
  assert.deepEqual(officialRouteProviders({ resolved: undefined, global: null, project: undefined, preset: { teamProviders: ['codex'] } }), ['codex']);
  assert.deepEqual(officialRouteProviders({ preset: { teamProviders: [] } }), []);
  const home = await scratchDir(t, 'm8');
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: home, injected: new Set() }), []);
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: home, injected: [] }), []);
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: home, injected: new Set(['claude']) }), ['claude']);
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: home, injected: undefined }), await resolveOfficialRouteProviders({ homeDir: home, injected: null }));
  await liveScenario(t, { id: 'M8 empty Set override', profiles: {}, deps: { teamProviders: new Set() }, expect: { Builder: false, Reviewer: false } });
  await liveScenario(t, { id: 'M8 empty Array override', profiles: {}, deps: { teamProviders: [] }, expect: { Builder: false, Reviewer: false } });
  await liveScenario(t, { id: 'M8 Set claude', profiles: {}, deps: { teamProviders: new Set(['claude']) }, expect: { Builder: true, Reviewer: false } });
  await liveScenario(t, { id: 'M8 Set claude over a live codex project', profiles: { project: ['codex'] }, deps: { teamProviders: new Set(['claude']) }, expect: { Builder: false, Reviewer: false } });
  await liveScenario(t, { id: 'M8 empty Set snapshot', profiles: {}, snapshot: { teamProviders: new Set() }, expect: { Builder: false, Reviewer: false } }, { routes: ['cache'] });
  await liveScenario(t, { id: 'M8 override beats an invalid-free snapshot', profiles: {}, deps: { teamProviders: ['claude'] }, snapshot: { teamProviders: ['codex'] }, expect: { Builder: true, Reviewer: false } }, { routes: ['cache'] });
});

test('M10: parity: for M1 to M8 the service route and the cache route give the same standing, reason code and error', async t => {
  const probe = await permissionDeniesTraversal();
  const none = async w => { await rmOfficial(globalPath(w), { force: true }); await rmOfficial(projectPath(w), { force: true }); };
  const scenarios = [
    { id: 'm1 missing', profiles: {}, setup: none, expect: { Builder: true, Reviewer: true } },
    { id: 'm3 enotdir', profiles: { project: ['codex'] }, error: /ENOTDIR/, expect: 'error',
      setup: async w => { await rmOfficial(join(w.project, '.harness'), { recursive: true, force: true }); await writeOfficial(join(w.project, '.harness'), 'x'); } },
    { id: 'm5 directory', profiles: {}, setup: w => directoryAt(projectPath(w)), expect: 'error', error: /Invalid profile file at/ },
    { id: 'm7 string', profiles: {}, deps: { teamProviders: 'claude' }, expect: 'error', error: /"claude"/ },
    { id: 'm7 unknown id', profiles: {}, deps: { teamProviders: ['claude', 'nonsense'] }, expect: 'error', error: /nonsense/ },
    { id: 'm8 empty Set', profiles: {}, deps: { teamProviders: new Set() }, expect: { Builder: false, Reviewer: false } },
    { id: 'm8 Set', profiles: { global: ['claude', 'codex'] }, deps: { teamProviders: new Set(['claude']) }, expect: { Builder: true, Reviewer: false } }
  ];
  let dir = null;
  try {
    if (probe.denied) scenarios.push({ id: 'm2 eacces', profiles: { project: ['codex'] }, error: ACCESS_ERROR, expect: 'error', setup: async w => { dir = join(w.project, '.harness'); await chmodOfficial(dir, 0o000); } });
    for (const scenario of scenarios) {
      const { answers, errors } = await liveScenario(t, scenario);
      for (const role of Object.keys(SEAT_PROVIDERS)) {
        if (scenario.expect === 'error') { assert.equal(errors[`cache:${role}`], errors[`service:${role}`], `${scenario.id} ${role}: same error`); continue; }
        const cached = answers[`cache:${role}`], served = answers[`service:${role}`];
        assert.deepEqual(shape(cached), shape(served), `${scenario.id} ${role}`);
        assert.equal(cached.reasonCode, served.reasonCode, `${scenario.id} ${role}`);
        assert.equal(authorizedOf(served), scenario.expect[role], `${scenario.id} ${role}`);
      }
    }
  } finally {
    if (dir) await chmodOfficial(dir, 0o755);
  }
  if (!probe.denied) t.diagnostic(`M10 m2 row skipped: ${probe.why}`);
});

test('M11 (REAL): a linked launch on the cache route is not ROUTED for the seat the unreachable project profile would have revoked; the permitted seat is the positive control', async t => {
  const probe = await permissionDeniesTraversal();
  if (!probe.denied) { t.skip(`M11 skipped: ${probe.why}`); return; }
  // Positive control first: the same linked project with a readable profile that permits claude only routes the Builder and refuses the Reviewer.
  const control = await liveScenario(t, { id: 'M11 control', profiles: { project: ['claude'] }, expect: { Builder: true, Reviewer: false } }, { routes: ['cache'], linked: true });
  assert.equal(control.answers['cache:Builder'].decision, 'ROUTED', 'M11 control Builder is routed');
  namesCause(control.answers['cache:Reviewer'], 'M11 control Reviewer');
  // Inaccessible ancestor: the linked cache route must not route either seat (the error propagates; no launchable answer exists).
  const w = await limitedProject(t, { project: ['claude'] });
  const dir = join(w.project, '.harness');
  await chmodOfficial(dir, 0o000);
  try {
    for (const role of Object.keys(SEAT_PROVIDERS)) {
      const outcome = await cacheRouteOf(w, role, { linked: true }).then(answer => ({ answer }), error => ({ error }));
      assert.ok(outcome.error, `M11 ${role}: the linked route rejects instead of answering (${JSON.stringify(outcome.answer?.decision)})`);
      assert.match(outcome.error.message, ACCESS_ERROR, `M11 ${role}`);
    }
  } finally {
    await chmodOfficial(dir, 0o755);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// 03B corrective batch 5 (odd/tasks/runtime-stage-03.md 03B-L23 onward): the shared loader reads directly. loadProfileFile no longer asks existsSync or stat first: ONLY an
// ENOENT raised by the read means "genuinely absent"; every other read error propagates. The race tests below revoke traversal between the first filesystem
// question and the read. SIMULATED tests prove the code path only (an injected readFile forces the order); REAL tests carry the proof of the operating-system
// behavior. None of this proves atomicity against every concurrent filesystem change: it removes the specific stat-then-existsSync window only.
import { loadProfileFile, resolveProfile, resolveTeamProvidersWithSource, resolveTeamProviders, DEFAULT_TEAM_PROVIDERS } from '../src/global/profile.js';

/** A scratch home and workspace; the project profile states `project` (and the global profile `global` when given). */
async function raceFixture(t, { project = ['codex'], global = undefined } = {}) {
  const home = await scratchDir(t, 'n-h'); const workspaceRoot = await scratchDir(t, 'n-w');
  const target = getProjectProfilePath(workspaceRoot);
  await mkdirOfficial(join(target, '..'), { recursive: true });
  await writeOfficial(target, JSON.stringify({ teamProviders: project }));
  if (global !== undefined) { await mkdirOfficial(harnessHomePaths(home).root, { recursive: true }); await writeOfficial(getGlobalProfilePath(home), JSON.stringify({ teamProviders: global })); }
  return { home, workspaceRoot, target, dir: join(workspaceRoot, '.harness') };
}
/** SIMULATED: a readFile that revokes traversal of `dir` (chmod 000) and then runs the real readFile, only for `target`. */
const readFileRevoking = (target, dir) => async (path, ...rest) => {
  if (path === target) await chmodOfficial(dir, 0o000);
  return readFile(path, ...rest);
};
const claudeAuthorizedBy = outcome => (outcome.list ? providerAuthority({ provider: 'claude', teamProviders: outcome.list }).authorized : false);
const codexAuthorizedBy = outcome => (outcome.list ? providerAuthority({ provider: 'codex', teamProviders: outcome.list }).authorized : false);

test('N1 (SIMULATED window, real chmod): traversal revoked right before the read makes the official route resolution REJECT with EACCES; the project limit codex is not dropped', async t => {
  const probe = await permissionDeniesTraversal();
  if (!probe.denied) { t.skip(`N1 skipped: ${probe.why}`); return; }
  const w = await raceFixture(t);
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: w.home, workspaceRoot: w.workspaceRoot }), ['codex'], 'N1 control: the project limit codex is read');
  try {
    await assert.rejects(resolveOfficialRouteProviders({ homeDir: w.home, workspaceRoot: w.workspaceRoot, readFile: readFileRevoking(w.target, w.dir) }), error => {
      assert.equal(error.code, 'EACCES', `N1: the code is kept on the error: ${error.message}`);
      assert.ok(error.message.includes(w.target), `N1: names the path: ${error.message}`);
      assert.ok(error.message.includes('EACCES'), `N1: names the code: ${error.message}`);
      assert.equal(error.cause?.code, 'EACCES', 'N1: keeps the original error as the cause');
      return true;
    }, 'N1 race');
  } finally {
    await chmodOfficial(w.dir, 0o755);
  }
});

test('N2 (SIMULATED window, real chmod): project limit codex, a Claude seat and a Codex seat: after the race the Claude seat is not authorized (an error authorizes nothing); the routes are covered by M2 and M11 (REAL), which cannot receive the injected readFile', async t => {
  const probe = await permissionDeniesTraversal();
  if (!probe.denied) { t.skip(`N2 skipped: ${probe.why}`); return; }
  const w = await raceFixture(t);
  const control = { list: await resolveOfficialRouteProviders({ homeDir: w.home, workspaceRoot: w.workspaceRoot }) };
  assert.equal(claudeAuthorizedBy(control), false, 'N2 control: the Claude seat is not authorized under the project limit codex');
  assert.equal(codexAuthorizedBy(control), true, 'N2 control: the Codex seat is authorized');
  try {
    const outcome = await resolveOfficialRouteProviders({ homeDir: w.home, workspaceRoot: w.workspaceRoot, readFile: readFileRevoking(w.target, w.dir) })
      .then(list => ({ list }), error => ({ error }));
    assert.equal(claudeAuthorizedBy(outcome), false, `N2 race: the Claude seat is NOT authorized (got ${JSON.stringify(outcome.list ?? outcome.error?.message)})`);
    assert.deepEqual(outcome.list ?? [], [], 'N2 race: nothing is authorized, and the codex limit does not come back as the central default');
  } finally {
    await chmodOfficial(w.dir, 0o755);
  }
});

test('N3 (REAL): genuinely absent profile files (ENOENT from the read) add no limit, at the helper and at the loader', async t => {
  const home = await scratchDir(t, 'n3h'); const workspaceRoot = await scratchDir(t, 'n3w');
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: home, workspaceRoot }), officialRouteProviders({}), 'N3 neither file, neither directory');
  await mkdirOfficial(join(workspaceRoot, '.harness'));
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: home, workspaceRoot }), officialRouteProviders({}), 'N3 .harness directory present, file absent');
  assert.equal(await loadProfileFile(getGlobalProfilePath(home)), null, 'N3 loader global');
  assert.equal(await loadProfileFile(getProjectProfilePath(workspaceRoot)), null, 'N3 loader project');
});

test('N4 (REAL): a valid read with a limit is kept, and global and project limits intersect after the change', async t => {
  const only = await raceFixture(t, { project: ['codex'] });
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: only.home, workspaceRoot: only.workspaceRoot }), ['codex'], 'N4 project only');
  const both = await raceFixture(t, { project: ['codex'], global: ['claude', 'codex'] });
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: both.home, workspaceRoot: both.workspaceRoot }), ['codex'], 'N4 global claude and codex, project codex');
  const opposed = await raceFixture(t, { project: ['codex'], global: ['claude'] });
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: opposed.home, workspaceRoot: opposed.workspaceRoot }), [], 'N4 global claude, project codex: empty, never widened');
  const globalOnly = await raceFixture(t, { project: [], global: ['claude'] });
  await rmOfficial(getProjectProfilePath(globalOnly.workspaceRoot));
  assert.deepEqual(await resolveOfficialRouteProviders({ homeDir: globalOnly.home, workspaceRoot: globalOnly.workspaceRoot }), ['claude'], 'N4 global only');
});

test('N5 (REAL and SIMULATED): loadProfileFile returns null only for ENOENT from the read; every other read error throws naming the path and the code; parse and shape errors keep their messages', async t => {
  const dir = await scratchDir(t, 'n5');
  const file = join(dir, 'p.json');
  assert.equal(await loadProfileFile(join(dir, 'missing.json')), null, 'N5 REAL missing path');
  await mkdirOfficial(join(dir, 'asdir'));
  await assert.rejects(loadProfileFile(join(dir, 'asdir')), error => error.message.includes(join(dir, 'asdir')) && error.message.includes('EISDIR') && /Invalid profile file at/.test(error.message), 'N5 REAL directory in place of the file');
  await writeOfficial(file, '{ this is not json');
  await assert.rejects(loadProfileFile(file), /Invalid profile file at/, 'N5 REAL invalid JSON');
  await writeOfficial(file, '[]');
  await assert.rejects(loadProfileFile(file), /Invalid profile file at .*expected a JSON object/, 'N5 REAL non-object');
  await writeOfficial(file, JSON.stringify({ teamProviders: ['claude'] }));
  assert.deepEqual(await loadProfileFile(file), { teamProviders: ['claude'] }, 'N5 REAL valid profile');
  const underFile = join(file, 'inside.json');
  await assert.rejects(loadProfileFile(underFile), error => error.code === 'ENOTDIR' && error.message.includes(underFile) && error.message.includes('ENOTDIR'), 'N5 REAL ENOTDIR (a regular file in place of the directory)');
  await assert.rejects(loadProfileFile(file, { readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }), error => {
    assert.equal(error.code, 'EACCES', 'N5 SIMULATED EACCES keeps the code');
    assert.ok(error.message.includes(file) && error.message.includes('EACCES'), `N5 SIMULATED EACCES names path and code: ${error.message}`);
    assert.equal(error.cause?.code, 'EACCES', 'N5 SIMULATED EACCES keeps the cause');
    return true;
  }, 'N5 SIMULATED EACCES');
  assert.equal(await loadProfileFile(file, { readFile: async () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } }), null, 'N5 SIMULATED ENOENT from the read is absence');
  await assert.rejects(loadProfileFile(file, { readFile: async () => 'ENOENT: not json' }), /Invalid profile file at/, 'N5 SIMULATED a parse failure is never absence');
});

test('N6a (REAL): resolveProfile throws on an inaccessible profile path (ENOTDIR) instead of reading it as absent: the deliberate contract change of 03B-L24', async t => {
  const home = await scratchDir(t, 'n6a-h'); const workspaceRoot = await scratchDir(t, 'n6a-w');
  await writeOfficial(join(workspaceRoot, '.harness'), 'not a directory');
  await assert.rejects(resolveProfile({ homeDir: home, workspaceRoot }), error => error.code === 'ENOTDIR' && error.message.includes(getProjectProfilePath(workspaceRoot)), 'N6a project path');
  const home2 = await scratchDir(t, 'n6a-h2'); const workspace2 = await scratchDir(t, 'n6a-w2');
  await writeOfficial(harnessHomePaths(home2).root, 'not a directory');
  await assert.rejects(resolveProfile({ homeDir: home2, workspaceRoot: workspace2 }), error => error.code === 'ENOTDIR' && error.message.includes(getGlobalProfilePath(home2)), 'N6a global path');
  const ok = await resolveProfile({ homeDir: await scratchDir(t, 'n6a-ok'), workspaceRoot: await scratchDir(t, 'n6a-okw') });
  assert.deepEqual([ok.sources.global, ok.sources.project], [null, null], 'N6a pin: genuinely absent files still resolve to the defaults');
});

test('N6b (REAL): the project route resolveTeamProvidersWithSource and resolveTeamProviders are unchanged: an inaccessible profile path (ENOTDIR) still falls back, by their own catch', async t => {
  const home = await scratchDir(t, 'n6b-h'); const workspaceRoot = await scratchDir(t, 'n6b-w');
  await writeOfficial(join(workspaceRoot, '.harness'), 'not a directory');
  assert.deepEqual(await resolveTeamProvidersWithSource({ homeDir: home, workspaceRoot }), { teamProviders: [...DEFAULT_TEAM_PROVIDERS], source: 'default', path: null }, 'N6b project path inaccessible, no global');
  const home2 = await scratchDir(t, 'n6b-h2');
  await mkdirOfficial(harnessHomePaths(home2).root, { recursive: true });
  await writeOfficial(getGlobalProfilePath(home2), JSON.stringify({ teamProviders: ['claude'] }));
  const fallback = await resolveTeamProvidersWithSource({ homeDir: home2, workspaceRoot });
  assert.deepEqual([fallback.teamProviders, fallback.source], [['claude'], 'global'], 'N6b project path inaccessible, global profile used');
  const home3 = await scratchDir(t, 'n6b-h3');
  await writeOfficial(harnessHomePaths(home3).root, 'not a directory');
  assert.deepEqual(await resolveTeamProviders({ homeDir: home3, workspaceRoot: await scratchDir(t, 'n6b-w3') }), [...DEFAULT_TEAM_PROVIDERS], 'N6b global path inaccessible');
});

test('N6c (REAL): saveGlobalTeamProviders on an inaccessible global profile path (ENOTDIR) throws at the load and writes nothing', async t => {
  const home = await scratchDir(t, 'n6c');
  const root = harnessHomePaths(home).root;
  await writeOfficial(root, 'not a directory');
  await assert.rejects(saveGlobalTeamProviders(home, ['claude']), error => error.code === 'ENOTDIR' && error.message.includes(getGlobalProfilePath(home)), 'N6c rejects at the load');
  assert.equal(await readFile(root, 'utf8'), 'not a directory', 'N6c the blocking file is untouched');
});
