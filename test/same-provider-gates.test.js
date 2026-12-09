// Owner decision 2026-12-08: ONE effective independence policy for the selector, the team approval and the launch route. The selector seats a
// different model of the Builder's provider labelled `independence {level: 'alternative'}` when no other provider is viable and sustainable
// (for example the other one is below the aptitude floor); approval and routing consult that label through the ladder (labelledSeatDecision ->
// reviewIndependenceDecision) instead of refusing because a second provider is merely configured. Public interfaces only: buildProjectStrategy,
// assertCompatibleProjectTeam, resolveProjectRoute, officialTeamRoute and the launch-decision sets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProjectStrategy, assertCompatibleProjectTeam, qualifiedRolePool, applyProjectTeamOverride } from '../src/global/team/project-strategy.js';
import { officialTeamRoute } from '../src/global/team/project-router.js';
import { deriveSets, collectLaunchEvidence, parseLaunchFacts } from '../src/global/team/launch-decision.js';
import { resolveProjectRoute, seedClaudeAccess } from './helpers/claude-access.js';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { appendLaunchRecord, appendOutcomeRecord } from '../src/global/team/launch-ledger.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { writeTeamSelection } from '../src/global/team/team-selection.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';

const eligibility = { claude: { ok: true }, codex: { ok: true } };
const both = ['codex', 'claude'];
const row = (adapterId, score, price, id) => ({ adapterId, modelId: id ?? `${adapterId}-${score}`, displayName: id ?? `${adapterId}-${score}`, intelligenceIndex: score / 2, codingIndex: score,
  gpqa: score / 100, hle: score / 100, priceInputPerMTok: price, priceOutputPerMTok: price, accessMode: 'automatic', evidenceStatus: 'measured' });
// The other provider (claude) is below the aptitude floor: not viable for the review, so the selector seats codex-75 as the Reviewer.
const belowFloor = [row('codex', 80, .1), row('codex', 75, .2), row('claude', 40, 2, 'claude-haiku-1-0')];
const viable = [...belowFloor, row('claude', 70, 2, 'claude-sonnet-1-2')];
const profile = (roles, extra = {}) => ({ fingerprint: 'gates', roleRequirements: roles.map(role => ({ role, capabilities: ['reasoning'] })), ...extra });
const form = (rows, roles = ['Backend Builder', 'Reviewer'], extra = {}, teamProviders = both) =>
  buildProjectStrategy(profile(roles, extra), { scoredAll: rows, eligibility, teamProviders }, { model: rows[0] });
const activate = strategy => ({ ...strategy, status: 'active' });
const seat = (strategy, role) => strategy.projectTeam.find(entry => entry.role === role);
const unlabelled = strategy => ({ ...strategy, projectTeam: strategy.projectTeam.map(({ independence: _label, ...rest }) => rest) });
const poolOf = (strategy, rows, role = 'Reviewer') => qualifiedRolePool({ role, models: rows, eligibility, roleCapabilities: strategy.roleCapabilities }).pool;
const route = (strategy, rows, extra = {}, role = 'Reviewer', teamProviders = both) =>
  resolveProjectRoute({ role, strategy: activate(strategy), models: rows, pool: poolOf(strategy, rows, role), eligibility, teamProviders, ...extra });
const approve = (strategy, rows, teamProviders = both) => assertCompatibleProjectTeam(activate(strategy), rows, null, null, 'default', teamProviders);
const critical = { demandAssessment: { categories: { actionsAndSecurity: { level: 5 } } } };

// ---- (a) the other provider is not viable: the selector's alternative seat is approvable and launchable ------------------------------------------
test('(a) formation carries the selector label bound to the seat; approval and the route accept it and say alternative, never provider-level independence', () => {
  const strategy = form(belowFloor);
  assert.deepEqual(seat(strategy, 'Reviewer').independence, { level: 'alternative', basis: 'same_provider_different_model', provider: 'codex', modelId: 'codex-75' });
  assert.equal(seat(strategy, 'Backend Builder').independence, undefined);
  assert.deepEqual(seat(strategy, 'Reviewer').recommendedAssignment.independence, seat(strategy, 'Reviewer').independence);
  assert.doesNotThrow(() => approve(strategy, belowFloor));
  const routed = route(strategy, belowFloor);
  assert.equal(routed.decision, 'ROUTED');
  assert.deepEqual([routed.provider, routed.model.modelId, routed.assignmentSource], ['codex', 'codex-75', 'recommended']);
  assert.equal(routed.reviewIndependence.level, 'alternative');
  assert.notEqual(routed.independence, 'independent', 'a same-provider seat is never reported as cross-provider independent');
});

test('(a) a provider that wrote for the task does not exclude the labelled seat by name: the ladder accepts it at the alternative level', () => {
  const strategy = form(belowFloor);
  const routed = route(strategy, belowFloor, { excludedProviders: ['codex'] });
  assert.equal(routed.decision, 'ROUTED');
  assert.deepEqual([routed.provider, routed.model.modelId], ['codex', 'codex-75']);
  assert.equal(routed.reviewIndependence.level, 'alternative');
});

test('(a) the label is the selector\'s: a manual assignment drops it and an unlabelled seat keeps today\'s refusal at approval and at the route', () => {
  const strategy = form(belowFloor);
  const manual = applyProjectTeamOverride(strategy, 'Reviewer', { candidateKey: 'codex::codex-80', adapterId: 'codex', modelId: 'codex-80', displayName: 'codex-80' });
  assert.equal(seat(manual, 'Reviewer').independence, undefined, 'an override never inherits the label of the recommended seat');
  assert.equal(seat(manual, 'Reviewer').recommendedAssignment.independence?.modelId, 'codex-75');
  const old = unlabelled(strategy);
  assert.throws(() => approve(old, belowFloor), error => error.code === 'reviewer_independence');
  const refused = route(old, belowFloor);
  assert.equal(refused.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(refused.model, null);
  const forged = { ...strategy, projectTeam: strategy.projectTeam.map(entry => entry.role === 'Reviewer' ? { ...entry, independence: { ...entry.independence, modelId: 'codex-80' } } : entry) };
  assert.throws(() => approve(forged, belowFloor), error => error.code === 'reviewer_independence', 'a label that does not describe this seat model is not trusted');
  const overridden = { ...strategy, projectTeam: strategy.projectTeam.map(entry => entry.role === 'Reviewer' ? { ...entry, assignmentSource: 'override' } : entry) };
  assert.throws(() => approve(overridden, belowFloor), error => error.code === 'reviewer_independence');
});

// ---- (b) another provider is viable: cross-provider stays preferred ------------------------------------------------------------------------------
test('(b) the other provider is viable: formation seats it unlabelled and the route uses it; a label from an earlier moment yields to it', () => {
  const fresh = form(viable);
  assert.equal(seat(fresh, 'Reviewer').model.adapterId, 'claude');
  assert.equal(seat(fresh, 'Reviewer').independence, undefined);
  assert.doesNotThrow(() => approve(fresh, viable));
  const stale = form(belowFloor);
  const routed = route(stale, viable);
  assert.equal(routed.decision, 'ROUTED');
  assert.deepEqual([routed.provider, routed.model.modelId, routed.assignmentSource], ['claude', 'claude-sonnet-1-2', 'independent-review']);
  assert.equal(routed.reviewIndependence.level, 'preferred');
});

// ---- (c) explicit security-critical requirement keeps the Security Reviewer cross-provider ------------------------------------------------------
test('(c) explicit security-critical (level >= 5): the Security Reviewer is not seated on the Builder provider, acceptance stays pending, the Reviewer keeps its alternative', () => {
  const roles = ['Backend Builder', 'Reviewer', 'Security Reviewer'];
  assert.throws(() => form(belowFloor, roles, critical), error => error.code === 'reviewer_independence' && error.role === 'Security Reviewer');
  const plain = form(belowFloor, roles);
  assert.equal(seat(plain, 'Security Reviewer').independence?.level, 'alternative', 'without the explicit requirement the Security Reviewer takes the alternative like every review seat');
  assert.doesNotThrow(() => approve(plain, belowFloor));
  assert.equal(route(plain, belowFloor, {}, 'Security Reviewer').decision, 'ROUTED');
  const stored = { ...plain, demandAssessment: { levels: { actionsAndSecurity: 5 } } };
  assert.throws(() => approve(stored, belowFloor), error => error.code === 'reviewer_independence' && error.role === 'Security Reviewer', 'a label is not honoured against a stored explicit requirement');
  const waiting = route(stored, belowFloor, {}, 'Security Reviewer');
  assert.notEqual(waiting.decision, 'ROUTED');
  assert.notEqual(waiting.provider, 'codex');
  assert.equal(route(stored, belowFloor, {}, 'Reviewer').decision, 'ROUTED', 'only the role that carries the security risk keeps the hard gate');
});

test('(c) a per-task cross-provider risk still refuses the alternative level at the route', () => {
  const strategy = form(belowFloor);
  const refused = route(strategy, belowFloor, { reviewRisks: ['security'] });
  assert.notEqual(refused.decision, 'ROUTED');
  assert.notEqual(refused.provider, 'codex');
});

// ---- (d) insufficient: the Builder's own model, its alias or its effort variant ----------------------------------------------------------------
test('(d) the Builder\'s own model, a dated alias of it and an effort variant never pass, even with a label', () => {
  const strategy = form(belowFloor);
  const label = modelId => ({ level: 'alternative', basis: 'same_provider_different_model', provider: 'codex', modelId });
  const reseat = (modelId, rows) => ({ ...strategy, projectTeam: strategy.projectTeam.map(entry => entry.role === 'Reviewer'
    ? { ...entry, model: { ...entry.model, modelId }, independence: label(modelId),
      // the selector's frozen record is kept consistent with the seat, so the model identity is the only obstacle under test
      recommendedAssignment: { ...entry.recommendedAssignment, model: { ...entry.model, modelId }, independence: label(modelId) } } : entry), rows });
  const cases = [['its own model', 'codex-80', belowFloor],
    ['an effort variant', 'codex-80-high', [...belowFloor, row('codex', 80, .1, 'codex-80-high')]],
    ['a dated alias', 'codex-80-20260101', [...belowFloor, row('codex', 80, .1, 'codex-80-20260101')]]];
  for (const [name, modelId, rows] of cases) {
    const { rows: catalog, ...team } = reseat(modelId, rows);
    assert.throws(() => approve(team, [...rows, row('codex', 80, .1, 'codex-80')]), error => error.code === 'reviewer_independence', name);
    const routed = route(team, [...rows, row('codex', 80, .1, 'codex-80')]);
    assert.deepEqual([routed.decision, routed.blockedReason, routed.provider, routed.model], ['WAIT_FOR_PROJECT_TEAM', 'no_independent_reviewer', null, null], `${name} is never routed as the Reviewer`);
  }
});

// ---- (e) one provider keeps working exactly as before --------------------------------------------------------------------------------------------
test('(e) one configured provider: a same-provider Reviewer is approved and routed with no label needed; the provider-level exclusion of a task author is unchanged', () => {
  const rows = belowFloor.filter(model => model.adapterId === 'codex');
  const strategy = form(rows, ['Backend Builder', 'Reviewer'], {}, ['codex']);
  const plain = unlabelled(strategy);
  assert.doesNotThrow(() => approve(plain, rows, ['codex']));
  const routed = route(plain, rows, {}, 'Reviewer', ['codex']);
  assert.deepEqual([routed.decision, routed.provider], ['ROUTED', 'codex']);
  for (const team of [strategy, plain]) {
    const excluded = route(team, rows, { excludedProviders: ['codex'] }, 'Reviewer', ['codex']);
    assert.notEqual(excluded.decision, 'ROUTED', 'with one provider the author provider still excludes the review');
  }
});

// ---- the official team route reads the seat's label as the live composition wrote it ---------------------------------------------------------
// The official seat's label comes from the live preset (the selector's decision), completed with the seat it describes where the preset is read
// (routing-input-cache.js). officialTeamRoute never rebuilds it: a label that does not describe the seat, or is incomplete, is not trusted.
const labelOf = (provider, modelId) => ({ level: 'alternative', basis: 'same_provider_different_model', provider, modelId });
const OFFICIAL = { role: 'Reviewer', available: true, tier: 'recommended', provider: 'codex', modelId: 'gpt-b', nativeAgent: { agent: 'kairo-reviewer-codex' }, effort: null, independence: labelOf('codex', 'gpt-b') };
const CATALOG = ['gpt-a', 'gpt-a-20260101', 'gpt-a-high', 'gpt-b'].map(modelId => ({ adapterId: 'codex', modelId }));
const official = (over = {}) => officialTeamRoute({ role: 'Reviewer', selection: { team: 'default', scope: 'project' }, approval: { state: 'valid' }, seat: OFFICIAL, linked: true, admissionActive: true,
  teamProviders: both, excludedProviders: ['codex'], builders: [{ provider: 'codex', modelId: 'gpt-a' }], models: CATALOG, ...over });
const blocked = route => [route.decision, route.reasonCode];
const BLOCKED = ['OFFICIAL_TEAM_BLOCKED', 'independent_provider_required'];

test('official route: a seat labelled alternative is routed when the author provider wrote, and carries the alternative label', () => {
  const routed = official();
  assert.deepEqual([routed.decision, routed.provider, routed.model.modelId], ['ROUTED', 'codex', 'gpt-b']);
  assert.equal(routed.reviewIndependence.level, 'alternative');
  assert.equal(routed.reviewIndependence.seatLabel, true);
});

test('official route (G1): a forged or incomplete label is never completed from the seat: a different model, a missing basis, provider or model, a wrong basis', () => {
  const { basis: _basis, ...noBasis } = OFFICIAL.independence;
  const { provider: _provider, ...noProvider } = OFFICIAL.independence;
  const { modelId: _modelId, ...noModel } = OFFICIAL.independence;
  for (const [name, independence] of [['another model', labelOf('codex', 'gpt-c')], ['another provider', labelOf('claude', 'gpt-b')], ['no basis', noBasis], ['no provider', noProvider],
    ['no model', noModel], ['preset wording', { level: 'alternative', basis: 'same provider, different model' }], ['level only', { level: 'alternative' }]]) {
    assert.deepEqual(blocked(official({ seat: { ...OFFICIAL, independence } })), BLOCKED, name);
  }
});

test('official route (G1): an alias or an effort variant of an author model is that model, never an alternative', () => {
  for (const modelId of ['gpt-a', 'gpt-a-20260101', 'gpt-a-high']) {
    assert.deepEqual(blocked(official({ seat: { ...OFFICIAL, modelId, independence: labelOf('codex', modelId) } })), BLOCKED, modelId);
  }
});

test('official route (G2): an explicit security-critical requirement keeps the Security Reviewer cross-provider for a task its provider wrote', () => {
  const security = { ...OFFICIAL, role: 'Security Reviewer', nativeAgent: { agent: 'kairo-security-codex' } };
  const refused = official({ role: 'Security Reviewer', seat: security, sameProviderAllowed: false });
  assert.deepEqual(blocked(refused), BLOCKED);
  assert.equal(refused.provider, null);
  assert.equal(official({ role: 'Security Reviewer', seat: security }).decision, 'ROUTED', 'without the requirement the Security Reviewer takes the alternative like every review seat');
});

test('official route: an unlabelled seat, the Builder\'s own model, a single provider and a viable other provider keep their answers', () => {
  const { independence: _label, ...plain } = OFFICIAL;
  assert.deepEqual(blocked(official({ seat: plain })), BLOCKED);
  assert.deepEqual(blocked(official({ seat: { ...OFFICIAL, modelId: 'gpt-a', independence: labelOf('codex', 'gpt-a') } })), BLOCKED);
  assert.deepEqual(blocked(official({ teamProviders: ['codex'] })), BLOCKED);
  const other = official({ seat: { ...plain, provider: 'claude', modelId: 'claude-sonnet-1-2' } });
  assert.equal(other.decision, 'ROUTED');
  assert.equal(other.reviewIndependence, undefined, 'a seat on another provider needs no alternative label');
});

test('launch decision: a provider the router accepted at the alternative level is not an S5 exclusion; any other author provider still is', () => {
  const evidence = alternativeProviders => ({ qualification: { state: 'ok', qualified: [{ provider: 'codex' }], ...(alternativeProviders ? { alternativeProviders } : {}) },
    identity: { state: 'linked', excludedProviders: ['codex'] }, restrictions: [] });
  assert.deepEqual(deriveSets({}, evidence(['codex'])).s5Excluded, []);
  assert.deepEqual(deriveSets({}, evidence(['codex'])).eligible, ['codex']);
  assert.deepEqual(deriveSets({}, evidence()).s5Excluded, ['codex']);
  assert.deepEqual(deriveSets({}, evidence([])).eligible, []);
});

// ---- the whole launch path: authorship, shared route, ladder, directive --------------------------------------------------------------------------
const V1 = 'kairo.launch-directive/v1';
const ACTIVE = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture',
  activation: { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };

/** A linked task written by codex (model `writerModel`), the team formed by the selector with claude below the floor, and the directive asked for the Reviewer. */
async function launch(t, writerModel, { rows = belowFloor, edit = strategy => strategy } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-gates-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home); execFileSync('git', ['init', '-q', root]);
  const dir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const contract = admissionContractPath(home, root);
  await mkdir(dirname(contract), { recursive: true });
  await writeFile(contract, JSON.stringify(ACTIVE));
  const at = Date.now() - 1800000;
  const rec = { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: writerModel, taskId: 'task-1', executionId: 'exec-0000-0001' };
  await appendLaunchRecord(home, root, rec, { now: () => at });
  await appendOutcomeRecord(home, root, { ...rec, status: 'completed' }, { now: () => at + 500 });
  const approvedAt = '2026-10-22T10:00:00Z';
  const strategy = edit({ ...form(rows), status: 'active', approvedAt });
  await writeProjectStrategy(home, root, strategy);
  const access = await seedClaudeAccess(home, rows.filter(model => model.adapterId === 'claude').map(model => model.modelId));
  const cachePath = routingInputCachePath(home, root);
  await mkdir(dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: Date.now(), approvedAt, models: rows,
    roles: { Reviewer: { pool: poolOf(strategy, rows) } }, eligibility, modelEntitlement: access, providerCapacity: {} }));
  return readTeamRoute({ role: 'Reviewer', cwd: root, homeDir: home, launchProtocol: V1, launchFacts: JSON.stringify({ originalProvider: 'codex', task: { id: 'task-1' } }) },
    { teamProviders: both });
}

test('launch: the Reviewer seat on the Builder provider is launchable for a task that provider wrote, when the ladder accepts it (a different model)', async t => {
  const directive = await launch(t, 'codex-80');
  assert.equal(directive.reasonCode, 'ROUTED_LINKED', JSON.stringify(directive).slice(0, 400));
  assert.equal(directive.action, 'redirect');
  assert.deepEqual(directive.qualification.candidates.map(candidate => candidate.provider), ['codex']);
});

test('launch: the same seat stays waiting when the task was written by that very model (insufficient)', async t => {
  const directive = await launch(t, 'codex-75');
  assert.equal(directive.reasonCode, 'WAIT_FOR_INDEPENDENT_REVIEW', JSON.stringify(directive).slice(0, 400));
  assert.equal(directive.action, 'deny');
});

// ---- G1/G2/G5 on the project path: a stored label the selector did not write for that seat widens nothing ------------------------------------
test('(5) a hand-edited label on a stored team with no selector record for the seat is not trusted at approval, route or launch', () => {
  const strategy = form(belowFloor);
  const handEdited = { ...strategy, projectTeam: strategy.projectTeam.map(({ recommendedAssignment: _frozen, ...entry }) => entry) };
  assert.equal(seat(handEdited, 'Reviewer').independence.level, 'alternative');
  assert.throws(() => approve(handEdited, belowFloor), error => error.code === 'reviewer_independence');
  assert.equal(route(handEdited, belowFloor).decision, 'WAIT_FOR_PROJECT_TEAM');
  const noRecord = { ...strategy, projectTeam: strategy.projectTeam.map(entry => entry.role === 'Reviewer' ? { ...entry, recommendedAssignment: { ...entry.recommendedAssignment, independence: undefined } } : entry) };
  assert.throws(() => approve(noRecord, belowFloor), error => error.code === 'reviewer_independence');
  const swapped = { ...strategy, projectTeam: strategy.projectTeam.map(entry => entry.role === 'Reviewer' ? { ...entry, recommendedAssignment: { ...entry.recommendedAssignment, model: { ...entry.model, modelId: 'codex-80' } } } : entry) };
  assert.throws(() => approve(swapped, belowFloor), error => error.code === 'reviewer_independence');
});

// ---- the official team on the launch path ---------------------------------------------------------------------------------------------------
async function officialLaunch(t, { writerModel = 'gpt-a', writer = true, reviewerModel = 'gpt-b', role = 'Reviewer', label = true, demand = null, extraModels = [] } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-gates-off-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home); execFileSync('git', ['init', '-q', root]);
  const dir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const contract = admissionContractPath(home, root);
  await mkdir(dirname(contract), { recursive: true });
  await writeFile(contract, JSON.stringify(ACTIVE));
  const at = Date.now() - 1800000;
  const rec = { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: writerModel, taskId: 'task-1', executionId: 'exec-0000-0001' };
  if (writer) {
    await appendLaunchRecord(home, root, rec, { now: () => at });
    await appendOutcomeRecord(home, root, { ...rec, status: 'completed' }, { now: () => at + 500 });
  }
  await writeTeamSelection({ homeDir: home, projectRoot: root, scope: 'project', team: 'default' });
  // The project's stored demand (what an explicit security-critical requirement is read from); the team itself is the official one.
  await writeProjectStrategy(home, root, { status: 'active', approvedAt: '2026-10-22T10:00:00Z', profileFingerprint: 'fp', projectTeam: [], ...(demand ? { demandAssessment: demand } : {}) });
  const seatRow = (seatRole, modelId, extra = {}) => ({ role: seatRole, available: true, tier: 'recommended', provider: 'codex', modelId, physicalKey: `codex::${modelId}`,
    nativeAgent: { agent: `kairo-${seatRole.toLowerCase().replace(/\W+/g, '-')}-codex` }, configuration: { effort: 'medium' }, ...extra });
  const preset = { seats: [seatRow('Builder', 'gpt-a'), seatRow(role, reviewerModel, label ? { independence: { level: 'alternative', basis: 'same provider, different model' } } : {})],
    candidates: ['gpt-a', reviewerModel, ...extraModels].map(modelId => ({ provider: 'codex', modelId })) };
  return readTeamRoute({ role, cwd: root, homeDir: home, launchProtocol: V1, launchFacts: JSON.stringify({ originalProvider: 'codex', task: { id: 'task-1' } }) },
    { teamProviders: both, officialTeamState: { approval: { state: 'valid', approvalFingerprint: 'fixture' }, preset }, env: { HOME: home } });
}

test('official launch: the live preset\'s alternative Reviewer is launchable for a task its provider wrote, when the ladder accepts it', async t => {
  const directive = await officialLaunch(t);
  assert.equal(directive.reasonCode, 'ROUTED_LINKED', JSON.stringify(directive).slice(0, 500));
  assert.deepEqual(directive.qualification.candidates.map(candidate => [candidate.provider, candidate.model]), [['codex', 'gpt-b']]);
});

// Acceptance stays pending: a deny with no eligible provider and the exact reason. The official scorer applies the task's author exclusion and the ladder itself, so a seat it
// refuses answers P9 ELIGIBILITY_FAILURE; a seat it accepts through the label that the launch decision's own ladder check then refuses against the real writers answers P10.
const NO_ROUTE = 'ELIGIBILITY_FAILURE', WAIT = 'WAIT_FOR_INDEPENDENT_REVIEW';
const assertPending = (directive, reasonCode, why) => {
  assert.equal(directive.action, 'deny', `${why}: ${JSON.stringify(directive).slice(0, 300)}`);
  assert.equal(directive.reasonCode, reasonCode, `${why}: ${JSON.stringify(directive).slice(0, 300)}`);
  assert.deepEqual(directive.qualification.eligible, [], why);
};

test('official launch (G1): the Builder\'s own model, its dated alias and its effort variant wait for an independent review', async t => {
  for (const reviewerModel of ['gpt-a', 'gpt-a-20260101', 'gpt-a-high']) {
    const directive = await officialLaunch(t, { reviewerModel, extraModels: ['gpt-a-20260101'] });
    assertPending(directive, NO_ROUTE, reviewerModel);
  }
  const writtenByTheSeat = await officialLaunch(t, { writerModel: 'gpt-b' });
  assertPending(writtenByTheSeat, WAIT, 'the model that wrote the task never reviews it');
});

test('official launch (G2): a stored explicit security-critical requirement leaves the Security Reviewer waiting; the same seat without it is launchable', async t => {
  const stored = { levels: { actionsAndSecurity: 5 } };
  const waiting = await officialLaunch(t, { role: 'Security Reviewer', demand: stored });
  assertPending(waiting, NO_ROUTE, 'security level 5');
  for (const category of ['money', 'personalData']) {
    assertPending(await officialLaunch(t, { role: 'Security Reviewer', demand: { levels: { [category]: 5 } } }), NO_ROUTE, category);
  }
  assert.equal((await officialLaunch(t, { role: 'Security Reviewer', demand: { levels: { actionsAndSecurity: 4 } } })).reasonCode, 'ROUTED_LINKED');
  assert.equal((await officialLaunch(t, { role: 'Security Reviewer' })).reasonCode, 'ROUTED_LINKED');
});

test('official launch: an unlabelled seat on the author provider keeps waiting', async t => {
  assertPending(await officialLaunch(t, { label: false }), NO_ROUTE, 'unlabelled');
});

test('official launch (G2): the security-critical requirement refuses the Security Reviewer when no task author is recorded as well (the mandatory-author wait answers first)', async t => {
  const directive = await officialLaunch(t, { role: 'Security Reviewer', writer: false, demand: { levels: { actionsAndSecurity: 5 } } });
  assert.equal(directive.action, 'deny');
  assert.equal(directive.reasonCode, 'ADMISSION_UNAVAILABLE', JSON.stringify(directive).slice(0, 300));
});

// ---- G2 with an empty author set, G1 fail closed, and the launch hand-edited case -------------------------------------------------------------
test('official route (G2): an explicit security-critical requirement refuses the labelled Security Reviewer when no author provider is known', () => {
  const security = { ...OFFICIAL, role: 'Security Reviewer', nativeAgent: { agent: 'kairo-security-codex' } };
  for (const excludedProviders of [[], ['codex']]) {
    const refused = official({ role: 'Security Reviewer', seat: security, excludedProviders, sameProviderAllowed: false });
    assert.deepEqual(blocked(refused), BLOCKED, `authors: ${excludedProviders.length}`);
    assert.deepEqual([refused.provider, refused.model], [null, null]);
  }
  assert.equal(official({ role: 'Security Reviewer', seat: security, excludedProviders: [] }).decision, 'ROUTED', 'the same seat is routable without the requirement');
  // the Builder's own model and an alias of it are refused with no author provider recorded too: the label was judged and refused
  for (const modelId of ['gpt-a', 'gpt-a-high']) assert.deepEqual(blocked(official({ excludedProviders: [], seat: { ...OFFICIAL, modelId, independence: labelOf('codex', modelId) } })), BLOCKED, modelId);
});

test('project route (G2): under an active admission contract a stored explicit security-critical requirement still refuses the labelled Security Reviewer with no author recorded', () => {
  const plain = form(belowFloor, ['Backend Builder', 'Reviewer', 'Security Reviewer']);
  const stored = { ...plain, demandAssessment: { levels: { actionsAndSecurity: 5 } } };
  for (const admissionActive of [false, true]) {
    const waiting = route(stored, belowFloor, { admissionActive }, 'Security Reviewer');
    // The route's own answer for a review no provider can serve independently: the team waits, nothing is routed and no provider or model is named.
    assert.deepEqual([waiting.decision, waiting.blockedReason, waiting.provider, waiting.model], ['WAIT_FOR_PROJECT_TEAM', 'no_independent_reviewer', null, null], `contract active: ${admissionActive}`);
  }
  assert.equal(route(plain, belowFloor, { admissionActive: true }, 'Security Reviewer').decision, 'ROUTED', 'without the requirement the labelled seat is routable under the contract');
});

test('G1 fail closed: with no real model list nothing is judged and the provider-level refusal stands (approval, official route)', () => {
  const strategy = form(belowFloor);
  assert.doesNotThrow(() => approve(strategy, belowFloor));
  assert.throws(() => assertCompatibleProjectTeam(activate(strategy), [], null, null, 'default', both), error => error.code === 'reviewer_independence');
  for (const models of [[], undefined]) {
    const refused = official({ ...(models ? { models } : { models: undefined }) });
    assert.deepEqual(blocked(refused), BLOCKED, `official models: ${String(models)}`);
  }
});

test('launch decision (G1): the alternative level is accepted only against a real model list that merges aliases, and never against the Builder\'s own model, its alias or a security-critical demand', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-gates-ev-')));
  t.after(() => rm(base, { recursive: true, force: true }));
    const contract = { contract: { state: 'active' }, activation: { protocolVersions: [V1], consumers: ['hook'] } };
  const evidence = async ({ writerModel, reviewerModel = 'gpt-b', catalog = CATALOG, demand = null, role = 'Reviewer' }) => {
    const facts = parseLaunchFacts({ role, originalProvider: 'codex', task: { id: 'task-1' } }).facts;
    const routed = { decision: 'ROUTED', provider: 'codex', role, model: { adapterId: 'codex', modelId: reviewerModel }, reviewIndependence: { level: 'alternative', seatLabel: true } };
    const answer = await collectLaunchEvidence({ facts, cwd: base, homeDir: base, projectRoot: base, activeHost: undefined,
      scorer: async () => routed,
      snapshotReader: async () => ({ strategy: demand ? { demandAssessment: demand } : null, cache: { models: catalog, roles: { [role]: { pool: [{ adapterId: 'codex', modelId: reviewerModel }] } } } }),
      readers: { readContract: async () => contract, readMarkers: async () => ({}),
        readAuthorship: async () => ({ taskIdStatus: 'linked', coverage: 'window', writers: [{ provider: 'codex', requestedModelId: writerModel }], excludedProviders: ['codex'], unknownProviderWriters: 0, relatedAnomalies: [], unattributedWrites: [] }) } });
    return answer.qualification.alternativeProviders;
  };
  assert.deepEqual(await evidence({ writerModel: 'gpt-a' }), ['codex'], 'a different model against a real list is accepted at the alternative level');
  assert.deepEqual(await evidence({ writerModel: 'gpt-a', catalog: [] }), [], 'no model list: nothing is accepted');
  assert.deepEqual(await evidence({ writerModel: 'gpt-b' }), [], 'the model that wrote the task');
  assert.deepEqual(await evidence({ writerModel: 'gpt-a', reviewerModel: 'gpt-a-high' }), [], 'an effort variant of the author model');
  assert.deepEqual(await evidence({ writerModel: 'gpt-a', reviewerModel: 'gpt-a-20260101' }), [], 'a dated alias of the author model');
  const critical = { levels: { actionsAndSecurity: 5 } };
  assert.deepEqual(await evidence({ writerModel: 'gpt-a', role: 'Security Reviewer' }), ['codex'], 'the Security Reviewer takes the alternative without the requirement');
  assert.deepEqual(await evidence({ writerModel: 'gpt-a', role: 'Security Reviewer', demand: critical }), [], 'a stored explicit security-critical requirement refuses it');
  assert.deepEqual(await evidence({ writerModel: 'gpt-a', demand: critical }), ['codex'], 'only the role that carries the security risk keeps the hard gate');
});

test('launch (G5): a hand-edited label on a stored team is refused at launch: the route finds no seat, the directive denies with no eligible provider', async t => {
  const edited = await launch(t, 'codex-80', { edit: strategy => ({ ...strategy, projectTeam: strategy.projectTeam.map(({ recommendedAssignment: _frozen, ...entry }) => entry) }) });
  assert.equal(edited.action, 'deny');
  assert.equal(edited.reasonCode, 'ELIGIBILITY_FAILURE', JSON.stringify(edited).slice(0, 300));
  assert.deepEqual(edited.qualification.eligible, []);
  const swapped = await launch(t, 'codex-80', { edit: strategy => ({ ...strategy, projectTeam: strategy.projectTeam.map(entry => entry.role === 'Reviewer' ? { ...entry, independence: { ...entry.independence, modelId: 'codex-80' } } : entry) }) });
  assert.equal(swapped.reasonCode, 'ELIGIBILITY_FAILURE', 'a label naming another model than the seat');
});
