import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, realpath, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { ROUTE_SUBSTITUTION_CAUSES, ROUTE_SUBSTITUTION_REASON_CODES } from '../src/global/team/route-substitution.js';
import { MODEL_ROLE_CAP, MODEL_CAP_BLOCKED_REASON, ACTIVE_LAUNCH_WINDOW_MS, ACTIVE_LAUNCH_CEILING_MS, activeTaskOccupancy, createModelCapView } from '../src/global/team/model-cap-occupancy.js';
import { appendLaunchRecord, appendOutcomeRecord, readTaskOccupancy, launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { resolveTaskIdentity } from '../src/global/team/task-identity.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { scoredModels } from './helpers/synthetic-evidence.js';

// G5: the hard limit of two roles per model holds while a task routes and activates roles, not only when the team is formed.
// The router counts the DISTINCT roles a task already holds per F7 model identity (assignedRoles) and never selects a model that
// already holds two other roles; with no eligible capacity it blocks with model_cap_reached and an explicit remedy.
const NOW = Date.parse('2026-11-19T12:00:00Z');
const model = (adapterId, modelId, price = 3) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic', utility: 1,
  intelligenceIndex: 50, gpqa: 1, hle: 1, priceInputPerMTok: price, priceOutputPerMTok: price
});
const a1 = model('alpha', 'a1'), a2 = model('alpha', 'a2'), b1 = model('beta', 'b1'), b2 = model('beta', 'b2');
const eligibility = { alpha: { ok: true }, beta: { ok: true } };
const providerCapacity = { alpha: { quotaRemainingPercent: 60 }, beta: { quotaRemainingPercent: 60 } };
const WRITERS = ['Builder', 'Test Repro Runner', 'Documenter'];

const strategyOf = (roles, seat, fallback = null, extra = {}) => ({
  status: 'active', profileFingerprint: 'fp',
  projectTeam: roles.map(role => ({ role, model: seat, assignmentSource: 'recommended', fallback, ...extra }))
});
const routeOf = (role, { pool, seat = pool[0], fallback = null, roles = [role], assigned, extra = {} }) => resolveProjectRoute({
  role, strategy: strategyOf(roles, seat, fallback), eligibility, providerCapacity, pool, models: pool, priceCatalog: pool, teamProviders: ['alpha', 'beta'],
  roleCapabilities: { [role]: { required: ['reasoning'] } }, ledger: [], now: NOW, ...(assigned ? { assignedRoles: assigned } : {}), ...extra
});
// One task: every role is routed in turn and a routed role joins the occupancy, exactly like a launch recorded in the ledger.
function simulateTask(roles, pool, options = {}) {
  const assigned = [];
  const routes = [];
  for (const role of roles) {
    const route = routeOf(role, { pool, roles, assigned, ...options });
    routes.push(route);
    if (route.model) assigned.push({ role, adapterId: route.model.adapterId, modelId: route.model.modelId });
  }
  return { routes, assigned };
}
const rolesPerModel = assigned => {
  const buckets = new Map();
  for (const row of assigned) buckets.set(row.modelId, new Set([...(buckets.get(row.modelId) ?? []), row.role]));
  return Object.fromEntries([...buckets].map(([id, roles]) => [id, roles.size]));
};

test('the substitution vocabulary names the model cap', () => {
  assert.equal(MODEL_ROLE_CAP, 2);
  assert.ok(ROUTE_SUBSTITUTION_CAUSES.includes('model_cap'));
  assert.ok(ROUTE_SUBSTITUTION_REASON_CODES.includes('model_cap'));
  assert.equal(MODEL_CAP_BLOCKED_REASON, 'model_cap_reached');
});

test('the per-task cap equals the formation cap', async () => {
  const source = await readFile(new URL('../src/global/intelligence/model-intelligence.js', import.meta.url), 'utf8');
  assert.equal(Number(/const HARD_MODEL_ROLE_CAP = (\d+);/.exec(source)?.[1]), MODEL_ROLE_CAP);
});

test('RED case: six roles of one task on four models never put three roles on one model (approved seat, independent review)', () => {
  const roles = ['Builder', 'Reviewer', 'Quality Lead', 'Test Repro Runner', 'Security Reviewer', 'Documenter'];
  const { routes, assigned } = simulateTask(roles, [a1, a2, b1, b2], { fallback: b1 });
  assert.deepEqual(routes.map(route => route.decision), roles.map(() => 'ROUTED'));
  for (const [id, count] of Object.entries(rolesPerModel(assigned))) assert.ok(count <= 2, `${id} holds ${count} roles`);
});

test('three writer roles on a single-model pool: the third is blocked with model_cap_reached and a remedy', () => {
  const { routes } = simulateTask(WRITERS, [a1]);
  assert.deepEqual(routes.slice(0, 2).map(route => route.decision), ['ROUTED', 'ROUTED']);
  const third = routes[2];
  assert.equal(third.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(third.model, null);
  assert.equal(third.provider, null);
  assert.equal(third.blockedReason, 'model_cap_reached');
  assert.equal(third.reapprovalRequired, false, 'a full model is not a team change');
  assert.match(third.remedy, /every eligible model already holds two roles in this task/);
  assert.match(third.remedy, /finish or release a role/);
  assert.match(third.why, /a1 already holds 2 roles/);
  assert.equal(third.suggestedAlternative, null);
  assert.deepEqual(third.modelCap, { limit: 2, holders: ['Builder', 'Test Repro Runner'], blocked: { provider: 'alpha', modelId: 'a1' } });
});

test('four writer roles on two models: two per model, and the fifth role has no capacity', () => {
  const roles = ['Builder', 'Test Repro Runner', 'Documenter', 'Deliverer', 'Explorer'];
  const { routes, assigned } = simulateTask(roles, [a1, a2]);
  assert.deepEqual(routes.slice(0, 4).map(route => route.decision), ['ROUTED', 'ROUTED', 'ROUTED', 'ROUTED']);
  assert.deepEqual(rolesPerModel(assigned), { a1: 2, a2: 2 });
  assert.equal(routes[4].decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(routes[4].blockedReason, 'model_cap_reached');
});

test('a full approved model yields to an eligible alternative, recorded as a task-level model_cap substitution', () => {
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }, { role: 'Test Repro Runner', adapterId: 'alpha', modelId: 'a1' }];
  const route = routeOf('Documenter', { pool: [a1, a2], assigned });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'a2');
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  assert.equal(route.substitution.cause, 'model_cap');
  assert.equal(route.substitution.reasonCode, 'model_cap');
  assert.equal(route.substitution.class, 'task_dynamic');
  assert.deepEqual(route.substitution.scope, { kind: 'this_task', persisted: false });
  assert.deepEqual(route.substitution.approvedModel, { provider: 'alpha', modelId: 'a1' });
  assert.deepEqual(route.substitution.selectedModel, { provider: 'alpha', modelId: 'a2' });
  assert.equal(route.reapprovalRequired, undefined);
  assert.match(route.why, /a1 already holds 2 roles/);
});

test('a role relaunched in the task counts once: its own slot is never a second role', () => {
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }, { role: 'Builder', adapterId: 'alpha', modelId: 'a1' }, { role: 'Documenter', adapterId: 'alpha', modelId: 'a1' }];
  // Builder is one of the two roles on a1: relaunching it stays on a1.
  const builder = routeOf('Builder', { pool: [a1, a2], assigned });
  assert.equal(builder.model.modelId, 'a1');
  assert.equal(builder.decisionClass, 'approved_composition');
  // Two launches of Builder are one role, so a third responsibility still fits next to Documenter and Builder only when a1 is not full.
  const third = routeOf('Test Repro Runner', { pool: [a1, a2], assigned });
  assert.equal(third.model.modelId, 'a2', 'Builder and Documenter are two roles on a1: the third moves');
  const oneRole = routeOf('Test Repro Runner', { pool: [a1, a2], assigned: [assigned[0], assigned[1]] });
  assert.equal(oneRole.model.modelId, 'a1', 'two launches of one role are one role');
});

test('role aliases of one responsibility are one role: Builder and its legacy names never count twice', () => {
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }, { role: 'Refactorer', adapterId: 'alpha', modelId: 'a1' }, { role: 'Backend Builder', adapterId: 'alpha', modelId: 'a1' }];
  const route = routeOf('Documenter', { pool: [a1, a2], assigned });
  assert.equal(route.model.modelId, 'a1', 'three names, one Builder role: a1 holds one role, so a second fits');
});

test('a dated and an undated twin of one model are one model for the per-task cap (F7)', () => {
  const dated = model('alpha', 'a1-20251001');
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }, { role: 'Test Repro Runner', adapterId: 'alpha', modelId: 'a1-20251001' }];
  const route = routeOf('Documenter', { pool: [a1, dated, a2], assigned, seat: dated });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'a2', 'the twins together hold two roles, so neither id takes a third');
});

test('a manual pick that would breach the cap blocks instead of being allowed', () => {
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }, { role: 'Test Repro Runner', adapterId: 'alpha', modelId: 'a1' }];
  const route = routeOf('Documenter', { pool: [a2, a1], seat: a2, assigned, extra: { manualPick: { adapterId: 'alpha', model: 'a1' } } });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.blockedReason, 'model_cap_reached');
  assert.equal(route.model, null);
  assert.match(route.remedy, /finish or release a role/);
});

test('availability fallback and quota reroute never land on a full model', () => {
  const assigned = [{ role: 'Reviewer', adapterId: 'beta', modelId: 'b1' }, { role: 'Quality Lead', adapterId: 'beta', modelId: 'b1' }];
  const unavailable = routeOf('Builder', { pool: [a1, b1, b2], roles: ['Builder'], fallback: b1, assigned, extra: { eligibility: { alpha: { ok: false, reason: 'cli missing' }, beta: { ok: true } } } });
  assert.equal(unavailable.decision, 'ROUTED');
  assert.equal(unavailable.model.modelId, 'b2');
  const exhausted = routeOf('Builder', { pool: [a1, b1, b2], roles: ['Builder'], fallback: null, assigned,
    extra: { providerCapacity: { alpha: { quotaRemainingPercent: 0 }, beta: { quotaRemainingPercent: 60 } } } });
  assert.equal(exhausted.decision, 'ROUTED');
  assert.equal(exhausted.model.modelId, 'b2');
});

test('capacity rotation skips a full model even when it is the most under-served', () => {
  const assigned = [{ role: 'Reviewer', adapterId: 'beta', modelId: 'b1' }, { role: 'Quality Lead', adapterId: 'beta', modelId: 'b1' }];
  for (const seat of [a1, b1]) {
    const route = routeOf('Documenter', { pool: [a1, a2, b1, b2], seat, assigned });
    assert.equal(route.decision, 'ROUTED');
    assert.notEqual(route.model.modelId, 'b1', `seat ${seat.modelId}`);
  }
});

test('independent review keeps task-level independence while it avoids a full model', () => {
  const assigned = [{ role: 'Quality Lead', adapterId: 'beta', modelId: 'b1' }, { role: 'Security Reviewer', adapterId: 'beta', modelId: 'b1' }];
  const route = routeOf('Reviewer', { pool: [a1, b1, b2], seat: a1, roles: ['Builder', 'Reviewer'], assigned, extra: { excludedProviders: ['alpha'] } });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'beta');
  assert.equal(route.model.modelId, 'b2');
  assert.equal(route.substitution.independence.taskIndependent, true);
  assert.equal(route.model.adapterId === 'alpha', false, 'a provider that wrote for the task never reviews it');
});

test('a replacement whose primary cause is independent review also records that the model cap applied', () => {
  const assigned = [{ role: 'Quality Lead', adapterId: 'beta', modelId: 'b1' }, { role: 'Security Reviewer', adapterId: 'beta', modelId: 'b1' }];
  const route = routeOf('Reviewer', { pool: [a1, b1, b2], seat: a1, roles: ['Builder', 'Reviewer'], assigned, extra: { excludedProviders: ['alpha'] } });
  assert.equal(route.substitution.cause, 'independent_review', 'the primary cause rules are unchanged');
  const also = route.substitution.evidence.filter(row => row.kind === 'also_applied');
  assert.equal(also.length, 1);
  assert.ok(also[0].causes.includes('model_cap'), JSON.stringify(also));
  // Without the occupancy nothing is added.
  const plain = routeOf('Reviewer', { pool: [a1, b1, b2], seat: a1, roles: ['Builder', 'Reviewer'], extra: { excludedProviders: ['alpha'] } });
  assert.equal(plain.substitution.evidence.some(row => row.kind === 'also_applied' && row.causes.includes('model_cap')), false);
});

test('without task occupancy the route is exactly the route of today', () => {
  const base = routeOf('Builder', { pool: [a1, a2, b1] });
  for (const assigned of [undefined, [], [{ role: 'Documenter', adapterId: 'alpha', modelId: 'a2' }], [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }]]) {
    assert.equal(JSON.stringify(routeOf('Builder', { pool: [a1, a2, b1], assigned })), JSON.stringify(base));
  }
  const noCapAtAll = resolveProjectRoute({ role: 'Builder', strategy: strategyOf(['Builder'], a1), eligibility, providerCapacity, pool: [a1, a2, b1], models: [a1, a2, b1], priceCatalog: [a1, a2, b1], teamProviders: ['alpha', 'beta'], roleCapabilities: { Builder: { required: ['reasoning'] } }, ledger: [], now: NOW });
  assert.equal(JSON.stringify(noCapAtAll), JSON.stringify(base));
});

test('occupancy of another task never reaches this route', () => {
  const view = createModelCapView({ occupancy: [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }], role: 'Documenter' });
  assert.equal(view.isCapped({ adapterId: 'alpha', modelId: 'a1' }), false);
});

// ---- the ledger side: what counts as assigned and active, and the record-time guard ----
const ID = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
async function world(t) {
  const root = await mkdtemp(join(tmpdir(), 'kairo-modelcap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), project = join(root, 'project');
  await mkdir(project, { recursive: true });
  return { home, project };
}
const linked = (w, taskId = 'task-1') => resolveTaskIdentity(w.project, taskId, { readTaskRecord: async () => ({}) });
const launch = async (w, role, modelId, n, { taskId = 'task-1', adapterId = 'alpha', now = NOW, deps = {} } = {}) => appendLaunchRecord(w.home, w.project,
  { role, agent: `team-${role.toLowerCase().replace(/\W+/g, '-')}`, adapterId, modelId, executionId: ID(n), taskIdentity: await linked(w, taskId) }, { now: () => now, ...deps });

test('occupancy: a role counts once per model, only while its launch has no outcome, and only for its own task', async t => {
  const w = await world(t);
  await launch(w, 'Builder', 'a1', 1);
  await launch(w, 'Builder', 'a1', 2);
  await launch(w, 'Documenter', 'a1', 3);
  await launch(w, 'Reviewer', 'a2', 4, { taskId: 'task-2' });
  assert.deepEqual(await readTaskOccupancy(w.home, w.project, 'task-1', { now: () => NOW }), [
    { role: 'Builder', adapterId: 'alpha', modelId: 'a1' }, { role: 'Documenter', adapterId: 'alpha', modelId: 'a1' }]);
  await appendOutcomeRecord(w.home, w.project, { role: 'Documenter', agent: 'team-documenter', adapterId: 'alpha', modelId: 'a1', executionId: ID(3), status: 'completed' }, { now: () => NOW });
  assert.deepEqual((await readTaskOccupancy(w.home, w.project, 'task-1', { now: () => NOW })).map(row => row.role), ['Builder']);
  assert.deepEqual(await readTaskOccupancy(w.home, w.project, 'task-2', { now: () => NOW }), [{ role: 'Reviewer', adapterId: 'alpha', modelId: 'a2' }]);
  assert.deepEqual(await readTaskOccupancy(w.home, w.project, undefined, { now: () => NOW }), []);
});

test('occupancy: a launch with no outcome stops counting after the execution timeout window', () => {
  const rows = [{ source: 'launch', taskIdStatus: 'linked', taskId: 'task-1', role: 'Builder', adapterId: 'alpha', modelId: 'a1', executionId: ID(1), at: new Date(NOW - 3 * 3600000).toISOString() }];
  assert.deepEqual(activeTaskOccupancy(rows, 'task-1', { now: NOW }), []);
  assert.equal(activeTaskOccupancy(rows, 'task-1', { now: NOW - 3 * 3600000 + 60000 }).length, 1);
});

// The window a launch holds its slot without an outcome follows the timeout that was in force for that launch (recorded as timeoutMs).
const rowOf = (n, extra = {}) => ({ source: 'launch', taskIdStatus: 'linked', taskId: 'task-1', role: 'Builder', adapterId: 'alpha', modelId: 'a1', executionId: ID(n), at: new Date(NOW).toISOString(), ...extra });
const heldAt = (rows, afterMs) => activeTaskOccupancy(rows, 'task-1', { now: NOW + afterMs }).length;

test('occupancy window: a launch holds its slot for the timeout recorded on it, not the default one', () => {
  const HOUR = 3600000;
  assert.equal(ACTIVE_LAUNCH_WINDOW_MS, 3605000);
  assert.equal(ACTIVE_LAUNCH_CEILING_MS, 24 * HOUR);
  const twoHours = [rowOf(1, { timeoutMs: 2 * HOUR })];
  assert.equal(heldAt(twoHours, 3606 * 1000), 1, 'a run configured for two hours still holds its slot after one hour');
  assert.equal(heldAt(twoHours, 2 * HOUR + 5000), 1);
  assert.equal(heldAt(twoHours, 2 * HOUR + 5001), 0, 'the timeout plus the kill grace ends the hold');
  const unlimited = [rowOf(2, { timeoutMs: 0 })];
  assert.equal(heldAt(unlimited, 5 * HOUR), 1, 'a launch with no timeout holds until its outcome');
  assert.equal(heldAt(unlimited, 24 * HOUR), 1);
  assert.equal(heldAt(unlimited, 24 * HOUR + 1), 0, 'a hard safety ceiling bounds a launch that never reports');
  assert.equal(heldAt([rowOf(3, { timeoutMs: 100 * HOUR })], 24 * HOUR + 1), 0, 'a timeout longer than the ceiling is bounded by it');
  const legacy = [rowOf(4)];
  assert.equal(heldAt(legacy, 3605 * 1000), 1);
  assert.equal(heldAt(legacy, 3606 * 1000), 0, 'a row with no timeout (a hook-launched agent) keeps the default window');
  assert.equal(heldAt([rowOf(5, { timeoutMs: -1 }), rowOf(6, { timeoutMs: 'x' })], 3606 * 1000), 0, 'an invalid timeout is treated as no timeout');
});

test('record time: the timeout recorded on a launch keeps its slot, so the third role is refused after the default window', async t => {
  const w = await world(t);
  const HOUR = 3600000;
  const identity = await linked(w);
  const launchAt = (role, n, at, timeoutMs) => appendLaunchRecord(w.home, w.project, { role, agent: role, adapterId: 'alpha', modelId: 'a1', executionId: ID(n), taskIdentity: identity,
    ...(timeoutMs === undefined ? {} : { timeoutMs }) }, { now: () => at, modelCapCatalog: async () => [] });
  await launchAt('Builder', 1, NOW, 2 * HOUR);
  await launchAt('Documenter', 2, NOW, 0);
  await assert.rejects(launchAt('Test Repro Runner', 3, NOW + 3606 * 1000), error => error.code === 'model_cap_reached');
  const row = JSON.parse((await readFile(launchLedgerPath(w.home, w.project), 'utf8')).split('\n')[0]);
  assert.equal(row.timeoutMs, 2 * HOUR, 'the launch row carries the timeout in force');
  // Legacy rows without a timeout free their slot after the default window.
  const legacy = await world(t);
  const legacyIdentity = await linked(legacy);
  const legacyLaunch = (role, n, at) => appendLaunchRecord(legacy.home, legacy.project, { role, agent: role, adapterId: 'alpha', modelId: 'a1', executionId: ID(n), taskIdentity: legacyIdentity }, { now: () => at, modelCapCatalog: async () => [] });
  await legacyLaunch('Builder', 1, NOW);
  await legacyLaunch('Documenter', 2, NOW);
  await legacyLaunch('Test Repro Runner', 3, NOW + 3606 * 1000);
});

test('record time: a launch that would create a third role on one model is refused and writes nothing', async t => {
  const w = await world(t);
  await launch(w, 'Builder', 'a1', 1);
  await launch(w, 'Documenter', 'a1', 2);
  await assert.rejects(launch(w, 'Test Repro Runner', 'a1', 3), error => error.code === 'model_cap_reached' && /a1 already holds 2 roles/.test(error.message) && /finish or release a role/.test(error.remedy));
  const text = await readFile(launchLedgerPath(w.home, w.project), 'utf8');
  assert.equal(text.split('\n').filter(Boolean).length, 2);
  // The same responsibility again (a retry on the same model) and another model are both fine.
  await launch(w, 'Builder', 'a1', 4);
  await launch(w, 'Test Repro Runner', 'a2', 5);
  // A launch of another task, or one without a task, is never counted against this task.
  await launch(w, 'Test Repro Runner', 'a1', 6, { taskId: 'task-2' });
});

test('record time: a dated and an undated twin count as one model when the catalog proves it', async t => {
  const w = await world(t);
  const deps = { modelCapCatalog: async () => [a1, model('alpha', 'a1-20251001')] };
  await launch(w, 'Builder', 'a1', 1, { deps });
  await launch(w, 'Documenter', 'a1-20251001', 2, { deps });
  await assert.rejects(launch(w, 'Test Repro Runner', 'a1', 3, { deps }), error => error.code === 'model_cap_reached');
});

test('concurrency: two simultaneous launches cannot both take the last free slot', async t => {
  const w = await world(t);
  await launch(w, 'Builder', 'a1', 1);
  const results = await Promise.allSettled([launch(w, 'Documenter', 'a1', 2), launch(w, 'Test Repro Runner', 'a1', 3), launch(w, 'Deliverer', 'a1', 4)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason.code), ['model_cap_reached', 'model_cap_reached']);
  assert.equal((await readTaskOccupancy(w.home, w.project, 'task-1', { now: () => NOW })).length, 2);
});

test('concurrency: two routes read the same snapshot, and the record keeps the cap', async t => {
  const w = await world(t);
  await launch(w, 'Builder', 'a1', 1);
  const snapshot = await readTaskOccupancy(w.home, w.project, 'task-1', { now: () => NOW });
  // Both decisions read one snapshot and each sees one free slot on a1: the route cannot be atomic with the launch.
  const first = routeOf('Documenter', { pool: [a1, a2], assigned: snapshot });
  const second = routeOf('Test Repro Runner', { pool: [a1, a2], assigned: snapshot });
  assert.deepEqual([first.model.modelId, second.model.modelId], ['a1', 'a1']);
  // The record is the atomic reservation: the second one is refused, and a re-route on the fresh occupancy moves to a2.
  await launch(w, 'Documenter', first.model.modelId, 2);
  await assert.rejects(launch(w, 'Test Repro Runner', second.model.modelId, 3), error => error.code === 'model_cap_reached');
  const fresh = await readTaskOccupancy(w.home, w.project, 'task-1', { now: () => NOW });
  assert.equal(routeOf('Test Repro Runner', { pool: [a1, a2], assigned: fresh }).model.modelId, 'a2');
});

// ---- the CLI route (kairo team route --task-id) reads the occupancy from the task's own ledger rows ----
test('team route with --task-id: the third role of a task on one model is routed elsewhere, and blocks when no model has room', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-modelcap-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home); execFileSync('git', ['init', '-q', root]);
  const dir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const roles = ['Builder', 'Test Repro Runner', 'Documenter'];
  const approvedAt = '2026-10-22T10:00:00Z';
  const strategy = { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: roles.map(role => ({ role, model: a1, assignmentSource: 'recommended' })) };
  await writeProjectStrategy(home, root, strategy);
  // The cached rows carry benchmark evidence the scorer qualifies for the default role definitions of this world (03B: an approved seat is not a qualified model).
  const writeCache = async (rows, capacity = {}) => {
    const models = scoredModels(rows);
    const path = routingInputCachePath(home, root);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: Date.now(), approvedAt, models,
      roles: Object.fromEntries(roles.map(role => [role, { pool: models }])), eligibility: { alpha: { ok: true } }, modelEntitlement: {}, providerCapacity: capacity }));
  };
  const deps = { teamProviders: ['alpha'], now: () => Date.now(), readUsageSamples: async () => [] };
  const route = role => readTeamRoute({ role, cwd: root, homeDir: home, taskId: 'task-1' }, deps);
  const launchOf = (role, modelId, n) => appendLaunchRecord(home, root, { role, agent: `team-${role.toLowerCase().replace(/\W+/g, '-')}`, adapterId: 'alpha', modelId, executionId: ID(n), taskId: 'task-1' });

  await writeCache([a1, a2]);
  const first = await route('Builder');
  assert.equal(first.model.modelId, 'a1');
  await launchOf('Builder', 'a1', 1);
  await launchOf('Test Repro Runner', 'a1', 2);
  const moved = await route('Documenter');
  assert.equal(moved.decision, 'ROUTED');
  assert.equal(moved.model.modelId, 'a2');
  assert.equal(moved.substitution.cause, 'model_cap');
  // The same responsibility asks again: its own slot is never counted against it, so the cap neither blocks nor moves it.
  // D1 re-pin (2026-12-07, C4): distribution now also runs when every quota is unknown, so the repeated ask may rotate
  // to a peer (as it already did with known quota, see "without task occupancy the route is exactly the route of today").
  const again = await route('Builder');
  assert.equal(again.decision, 'ROUTED');
  assert.notEqual(again.substitution?.cause, 'model_cap');
  assert.equal(again.modelCap, undefined);
  // Another task is never counted.
  assert.equal((await readTeamRoute({ role: 'Documenter', cwd: root, homeDir: home, taskId: 'task-9' }, deps)).model.modelId, 'a1');

  await writeCache([a1]);
  const blockedRoute = await route('Documenter');
  assert.equal(blockedRoute.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(blockedRoute.blockedReason, 'model_cap_reached');
  assert.match(blockedRoute.remedy, /finish or release a role/);
  // Finishing a role frees its slot.
  await appendOutcomeRecord(home, root, { role: 'Test Repro Runner', agent: 'team-test-repro-runner', adapterId: 'alpha', modelId: 'a1', executionId: ID(2), status: 'completed' });
  assert.equal((await route('Documenter')).decision, 'ROUTED');

  await writeCache([a1, a2], { alpha: quotaWindows(35, 90, Date.now()) });
  assert.equal((await route('Documenter')).admission?.decision, 'wait');
  const scoreOnly = await readTeamRoute({ role: 'Documenter', cwd: root, homeDir: home, occupancyTaskId: 'task-1' }, deps);
  assert.equal(scoreOnly.decision, 'ROUTED');
  assert.equal(scoreOnly.admission, undefined);
  await appendOutcomeRecord(home, root, { role: 'Builder', agent: 'team-builder', adapterId: 'alpha', modelId: 'a1', executionId: ID(1), status: 'completed' });
  assert.equal((await route('Documenter')).decision, 'ROUTED');
});

// Observed per-task history (stage 02 Unit 2): three isolated runs of each [role, points] in earlier window instances, with the weekly
// window recorded at the same readings (an observed weekly/5h ratio of 100). The estimate is the provider-tier median, never a constant.
const historyOf = (provider, runs) => {
  const ledger = [], samples = [];
  runs.forEach(([role, points], r) => {
    for (let i = 0; i < 3; i++) {
      const start = NOW - (30 - r * 4 - i) * 3600000, reset = start + 3600000, weeklyReset = NOW + 86400000;
      ledger.push({ adapterId: provider, modelId: 'history', role, at: start, endAt: start + 60000, status: 'completed' });
      for (const [timestamp, remainingPercent] of [[start - 1000, 100], [start + 61000, 100 - points]]) {
        samples.push({ provider, window: '5h', timestamp, remainingPercent, resetsAt: reset },
          { provider, window: 'weekly', timestamp, remainingPercent: remainingPercent === 100 ? 100 : 100 - points, resetsAt: weeklyReset + r * 1000 + i });
      }
    }
  });
  return { ledger, samples };
};
const quotaWindows = (fiveHour, weekly, at = NOW) => ({ quotaWindows: [
  { kind: '5h', remainingPercent: fiveHour, resetsAtIso: new Date(at + 3600000).toISOString() },
  { kind: 'weekly', remainingPercent: weekly, resetsAtIso: new Date(at + 86400000).toISOString() }
] });

test('task quota blocks a second role on the same provider even without historical samples', () => {
  const providerCapacity = { alpha: quotaWindows(35, 90) };
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }];
  assert.equal(routeOf('Documenter', { pool: [a2], extra: { providerCapacity } }).decision, 'ROUTED');
  const route = routeOf('Documenter', { pool: [a2], assigned, extra: { providerCapacity } });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.model, null);
  assert.equal(route.admission.decision, 'wait');
  // Stage 02 Unit 2: without history both roles are unknown amounts, and only one unknown-amount reservation may be open per provider.
  assert.match(route.why, /another launch with an unknown task cost is already open on alpha; at most one unknown-amount reservation per provider/);
});

test('task quota does not charge roles from another provider', () => {
  const providerCapacity = { alpha: quotaWindows(35, 90), beta: quotaWindows(35, 90) };
  const assigned = [{ role: 'Builder', adapterId: 'beta', modelId: 'b1' }];
  assert.equal(routeOf('Documenter', { pool: [a2], assigned, extra: { providerCapacity } }).model?.modelId, 'a2');
});

test('task quota counts a canonical role only once per provider across model retries', () => {
  const providerCapacity = { alpha: quotaWindows(40, 80) };
  const assigned = [
    { role: 'Builder', adapterId: 'alpha', modelId: 'a1' },
    { role: 'Refactorer', adapterId: 'alpha', modelId: 'a2' }
  ];
  // Observed history (stage 02 Unit 2): Builder-tier runs cost 30, Documenter-tier runs 10. Counted once, 30 + 10 = 40 fits in 40.
  const route = routeOf('Documenter', { pool: [a2], assigned, extra: { providerCapacity, ...historyOf('alpha', [['Builder', 30], ['Documenter', 10]]) } });
  assert.equal(route.model?.modelId, 'a2');
  assert.match(route.admission.reason, /5h 40% covers 40%/);
});

test('task quota can reroute to an eligible provider with enough weekly quota', () => {
  const providerCapacity = { alpha: quotaWindows(90, 35), beta: quotaWindows(90, 35) };
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }];
  // Observed history with an observed weekly/5h ratio (stage 02 Unit 2): Builder 30 and Documenter 10, so alpha needs 40 weekly points.
  const history = historyOf('alpha', [['Builder', 30], ['Documenter', 10]]);
  const beta = historyOf('beta', [['Documenter', 10]]);
  const route = routeOf('Documenter', { pool: [a2, b1], assigned, extra: { providerCapacity, ledger: [...history.ledger, ...beta.ledger], samples: [...history.samples, ...beta.samples] } });
  assert.equal(route.model?.modelId, 'b1');
  assert.match(route.why, /weekly 35% left cannot cover 40% task cost \(estimate: provider-tier, 3 samples\)/);
});

test('an occupancy-only scoring request does not activate aggregate task quota', () => {
  const providerCapacity = { alpha: quotaWindows(35, 90) };
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }];
  const route = routeOf('Documenter', { pool: [a2], assigned, extra: { providerCapacity, aggregateQuota: false } });
  assert.deepEqual(route, routeOf('Documenter', { pool: [a2], extra: { providerCapacity } }));
});

test('unknown quota windows do not admit a delegation with reserved active-role costs', () => {
  const capacity = quotaWindows(35, 90);
  capacity.quotaWindows.pop();
  const assigned = [{ role: 'Builder', adapterId: 'alpha', modelId: 'a1' }];
  const route = routeOf('Documenter', { pool: [a2], assigned, extra: { providerCapacity: { alpha: capacity } } });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.admission.waitUntil, null);
  assert.match(route.why, /capacity or task cost is unknown/);
});
