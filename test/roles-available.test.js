// Step 4 of the evidence standard team: Researcher and Change Verifier join the catalog of AVAILABLE responsibilities.
// They are registered, qualifiable roles that a future per-task composer may summon on demand. They are never default
// seats, never auto-activated, and they inherit no aptitude: no probe alias and no QUALIFIED state from Reviewer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ROLE_REGISTRY, DEFAULT_CATALOG_ROLES, DEFAULT_ROLE_CAPABILITIES, activateCatalogRoles, reconcileCatalogRoles, rolesWhere, isModelCompatibleWithRole
} from '../src/global/intelligence/role-registry.js';
import { WORK_ROLE_ALIASES, agentNameToRole, loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { KNOWN_ROLES, buildAnalystPrompt, deriveRoleRequirements } from '../src/global/team/project-analysis.js';
import { buildProjectProposal } from '../src/global/team/project-proposal.js';
import { buildProjectStrategy } from '../src/global/team/project-strategy.js';
import { shippedStandardTeam, validateStandardTeam } from '../src/global/intelligence/standard-team.js';
import { probeForRole, listRoleAptitudeProbes } from '../src/global/intelligence/role-aptitude-probes.js';
import { aptitudeStateOf, evidenceReaderFromAttempts, APTITUDE_STATES } from '../src/global/intelligence/role-aptitude-state.js';
import { fixture } from './team-route-fixture.test.js';
import { scoredModels } from './helpers/synthetic-evidence.js';
import { matrixWorld } from './core-hook/helpers.js';

const NEW_ROLES = ['Researcher', 'Change Verifier'];
const DEFAULT_TWELVE = ['Frontier Authority', 'Delivery Coordinator', 'Technical Lead', 'Explorer', 'Execution Coordinator', 'Builder',
  'Documenter', 'Quality Lead', 'Reviewer', 'Security Reviewer', 'Test Repro Runner', 'Deliverer'];

test('both roles are registered as available, read-only, never default, never auto-activated', () => {
  for (const role of NEW_ROLES) {
    const entry = ROLE_REGISTRY[role];
    assert.ok(entry, `${role} registered`);
    assert.equal(entry.catalog, 'available', role);
    assert.equal(entry.permission, 'read-only', role);
    assert.equal(entry.defaultTeam, false, role);
    assert.equal(entry.alwaysOn, false, role);
    assert.equal(entry.orchestrator, false, role);
    assert.equal(entry.cellLead, false, role);
    assert.equal(entry.builder, false, role);
    assert.equal(entry.executionRole, false, role);
    assert.equal(entry.assessmentRaised, false, role);
    assert.deepEqual(entry.activation, { any: [] }, `${role} activation is NEVER`);
    assert.ok(!entry.profile.allowedActionIds.some(id => ['repo.write', 'test.write', 'git.commit', 'git.push', 'pr.open'].includes(id)), role);
    assert.ok(entry.profile.objective && entry.profile.responsibility && entry.profile.deliverable && entry.profile.completionCriteria, role);
  }
  assert.equal(ROLE_REGISTRY.Researcher.class, 'labor');
  assert.equal(ROLE_REGISTRY.Researcher.cell, 'design');
  assert.equal(ROLE_REGISTRY.Researcher.tier, 'light');
  assert.equal(ROLE_REGISTRY.Researcher.independentReview, false);
  assert.equal(ROLE_REGISTRY['Change Verifier'].class, 'verification');
  assert.equal(ROLE_REGISTRY['Change Verifier'].cell, 'quality');
  assert.equal(ROLE_REGISTRY['Change Verifier'].independentReview, true);
});

test('contracts: Researcher is sourced and read-only, Change Verifier re-checks named items and is not the adversarial Reviewer', () => {
  const researcher = ROLE_REGISTRY.Researcher.profile;
  assert.match(`${researcher.objective} ${researcher.responsibility} ${researcher.deliverable}`, /URL|source/i);
  assert.match(`${researcher.deliverable} ${researcher.completionCriteria}`, /VERIFIED/);
  assert.match(`${researcher.deliverable} ${researcher.completionCriteria}`, /UNVERIFIED/);
  assert.deepEqual(ROLE_REGISTRY.Researcher.capabilities.required, ['reasoning', 'instructionFollowing']);
  const verifier = ROLE_REGISTRY['Change Verifier'].profile;
  assert.match(`${verifier.objective} ${verifier.responsibility}`, /named|spec|blocker/i);
  assert.notEqual(verifier.responsibility, ROLE_REGISTRY.Reviewer.profile.responsibility);
  assert.notEqual(verifier.objective, ROLE_REGISTRY.Reviewer.profile.objective);
  assert.match(verifier.responsibility, /not .*adversarial/i, 'it states it is not the adversarial hunt');
  assert.notDeepEqual(ROLE_REGISTRY['Change Verifier'].capabilities, ROLE_REGISTRY.Reviewer.capabilities);
  assert.ok(verifier.dependencies.independentOf.includes('Builder'));
});

test('the Default Team is untouched: exactly the 12 roles, no new default, no new default capability entry', () => {
  assert.equal(DEFAULT_CATALOG_ROLES.length, 12);
  assert.deepEqual([...DEFAULT_CATALOG_ROLES].sort(), [...DEFAULT_TWELVE].sort());
  // The pre-existing signal-staffed default set (the other four default-catalog roles are activated by rule, not by default).
  const STAFFED = ['Explorer', 'Builder', 'Reviewer', 'Technical Lead', 'Quality Lead', 'Test Repro Runner', 'Frontier Authority', 'Delivery Coordinator'];
  assert.deepEqual(rolesWhere('defaultTeam'), STAFFED);
  assert.deepEqual(Object.keys(DEFAULT_ROLE_CAPABILITIES), STAFFED);
  assert.deepEqual(rolesWhere('alwaysOn'), ['Explorer', 'Technical Lead']);
  assert.deepEqual(rolesWhere('assessmentRaised'), ['Reviewer', 'Security Reviewer', 'Technical Lead']);
  // The new roles come after every pre-existing role, so registry order (a tie-break elsewhere) never moves.
  const keys = Object.keys(ROLE_REGISTRY);
  assert.deepEqual(keys.slice(-2), NEW_ROLES);
});

test('no signal, command or verified assessment ever activates them', () => {
  const signals = Object.fromEntries(['ui', 'server', 'ci', 'docker', 'deploy', 'docs', 'publishedLibrary', 'gitRemote', 'build-command', 'known-stack', 'lint-command', 'typecheck-command'].map(name => [name, true]));
  const levels = Object.fromEntries(['actionsAndSecurity', 'money', 'personalData', 'realtimeConcurrency', 'aiIntegration', 'domainComplexity'].map(name => [name, { level: 5 }]));
  const context = { signals, quality: { testCommand: 'npm test', lintCommand: 'npm run lint', buildCommand: 'npm run build' }, demandAssessment: { categories: levels } };
  const activated = activateCatalogRoles([], context).map(entry => entry.role);
  for (const role of NEW_ROLES) assert.ok(!activated.includes(role), role);
  const reconciled = reconcileCatalogRoles([{ role: 'Researcher', capabilities: ['reasoning'], source: 'profile', reason: 'stale' }], context);
  assert.ok(!reconciled.requirements.some(entry => entry.role === 'Researcher'), 'a stale profile-sourced entry leaves');
  for (const role of NEW_ROLES) assert.ok(!reconciled.activated.includes(role), role);
});

test('the Bootstrap Analyst is not offered them by default, and can recommend them only with cited evidence', () => {
  for (const role of NEW_ROLES) assert.ok(KNOWN_ROLES.has(role), `${role} stays a recognized id`);
  const profile = { projectName: 'p', stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [] };
  const prompt = buildAnalystPrompt(profile);
  for (const role of NEW_ROLES) assert.ok(!prompt.includes(role), `${role} is not in the analyst prompt`);
  assert.ok(prompt.includes('Technical Lead'), 'default roles stay in the prompt');
  assert.ok(!prompt.includes('Verifier|'), 'the legacy Verifier id is still absent');

  const need = (role, evidence) => ({ role, capabilities: ['reasoning'], reason: 'needs outside facts', evidence });
  const derive = (needs, realFiles) => deriveRoleRequirements({ recommendedRoleNeeds: needs }, [], realFiles).map(entry => entry.role);
  assert.ok(derive([need('Researcher', ['README.md'])], ['README.md']).includes('Researcher'), 'cited and verified evidence: recommended');
  assert.ok(!derive([need('Researcher', ['ghost.md'])], ['README.md']).includes('Researcher'), 'unverified citation: dropped');
  assert.ok(!derive([need('Researcher', [])], null).includes('Researcher'), 'no evidence and no file list: dropped for an available role');
  assert.ok(!derive([need('Change Verifier', undefined)], null).includes('Change Verifier'), 'no evidence at all: dropped');
  assert.ok(derive([need('Change Verifier', ['README.md'])], null).includes('Change Verifier'), 'cited evidence without a file list: kept');
  // Existing behavior: a default role without a file list still passes on vocabulary alone, a legacy id still never does.
  assert.ok(derive([need('Reviewer', [])], null).includes('Reviewer'));
  assert.ok(!derive([need('Verifier', ['README.md'])], ['README.md']).includes('Verifier'));
});

test('a project proposal never seats them, with or without an analyst recommending them', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'roles-available-proposal-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' }).status, 0);
  git('init', '-q');
  for (const [subject, path] of [['feat(db): users', 'db/migrations/001.sql'], ['fix(db): index', 'db/migrations/002.sql'], ['feat(db): orders', 'db/migrations/003.sql']]) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), `-- ${subject}\n`);
    git('add', '.');
    git('commit', '-q', '-m', subject);
  }
  const plain = await buildProjectProposal({ root });
  const recommended = await buildProjectProposal({ root, analysis: { recommendedRoleNeeds: NEW_ROLES.map(role => ({ role, reason: 'wanted', evidence: ['db/migrations/001.sql'] })) } });
  for (const proposal of [plain, recommended]) {
    const named = [...proposal.seats.map(seat => seat.role), ...proposal.dropped.map(entry => entry.role), ...proposal.cells.flatMap(cell => cell.seats)];
    for (const role of NEW_ROLES) assert.ok(!named.includes(role), role);
  }
  assert.deepEqual(recommended.seats.map(seat => seat.role), plain.seats.map(seat => seat.role));
  assert.deepEqual(recommended.dropped, plain.dropped);
});

test('the standard team does not list them and still validates unchanged', () => {
  const shipped = shippedStandardTeam();
  assert.deepEqual(validateStandardTeam(JSON.parse(JSON.stringify(shipped))), { valid: true, errors: [] });
  for (const role of NEW_ROLES) assert.equal(Object.hasOwn(shipped.roles, role), false, role);
  assert.equal(Object.keys(shipped.roles).length, 23, 'the 23 roles of the previous registry, no more');
});

const OLD_ALIASES = {
  'team-builder': 'Builder', 'team-builder-codex': 'Builder',
  'team-test-runner': 'Test Repro Runner', 'team-test-designer': 'Quality Lead', 'kairo-debugger': 'Builder', 'team-explorer': 'Explorer',
  'team-reviewer-codex': 'Reviewer', 'team-plan-critic-codex': 'Technical Lead',
  'kairo-builder': 'Builder', 'kairo-explorer': 'Explorer', 'kairo-tester': 'Test Repro Runner', 'kairo-test-runner': 'Test Repro Runner',
  'kairo-reviewer': 'Reviewer', 'kairo-architect': 'Technical Lead', 'kairo-deliverer': 'Deliverer'
};

test('host agent names resolve to the new roles and every previous alias is unchanged', () => {
  for (const [name, role] of Object.entries(OLD_ALIASES)) assert.equal(WORK_ROLE_ALIASES[name], role, name);
  assert.deepEqual(Object.keys(WORK_ROLE_ALIASES).filter(name => !(name in OLD_ALIASES)).sort(), ['team-researcher', 'team-researcher-codex', 'team-verifier']);
  const { byAgent } = agentNameToRole(loadProjectRoleCatalog({}));
  assert.equal(byAgent.get('team-researcher'), 'Researcher');
  assert.equal(byAgent.get('team-verifier'), 'Change Verifier');
  assert.equal(byAgent.get('kairo-researcher'), 'Researcher');
  assert.equal(byAgent.get('kairo-change-verifier'), 'Change Verifier');
  assert.equal(byAgent.get('Researcher'), 'Researcher');
  assert.equal(byAgent.get('team-researcher-codex'), 'Researcher', 'the codex variant plays Researcher like team-researcher');
  for (const [name, role] of Object.entries(OLD_ALIASES)) assert.equal(byAgent.get(name), role, name);
  assert.equal(byAgent.get('Verifier'), 'Verifier', 'the legacy Verifier id keeps its own meaning');
});

test('team route for an unseated available role is the same typed error as any unknown role: no seat, no route, nothing written', async t => {
  const f = await fixture(t);
  await f.cache();
  for (const role of [...NEW_ROLES, 'Unknown']) {
    const result = f.cli('--role', role);
    assert.notEqual(result.status, 0, role);
    const body = JSON.parse(result.stdout);
    assert.equal(body.decision, 'ERROR', role);
    assert.equal(body.code, 'unknown_role', role);
    assert.match(body.message, /in the approved team/, role);
  }
});

test('once a composer seats them, the real route serves them: recommended for the Researcher, independent of the Builder provider for the Change Verifier, and neither is aptitude qualified', async t => {
  const f = await fixture(t);
  const other = { adapterId: 'claude', modelId: 'claude-haiku-1-1', accessMode: 'automatic', utility: 1 };
  const strategy = { ...f.strategy, projectTeam: [
    { role: 'Builder', model: f.model, assignmentSource: 'recommended' },
    { role: 'Researcher', model: other, assignmentSource: 'recommended' },
    { role: 'Change Verifier', model: f.model, assignmentSource: 'recommended' }] };
  const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  await writeProjectStrategy(f.home, f.cwd, strategy);
  // The cached models carry benchmark evidence the scorer qualifies (03B: an approved seat is not a qualified model).
  const scored = scoredModels([f.model, other]);
  await f.cache({ models: scored, roles: { Builder: { pool: scored }, Researcher: { pool: scored }, 'Change Verifier': { pool: scored } } });
  const route = role => JSON.parse(f.cli('--role', role).stdout);
  const researcher = route('Researcher');
  assert.equal(researcher.decision, 'ROUTED');
  assert.equal(researcher.assignmentSource, 'recommended');
  assert.equal(researcher.eligibility.aptitudeQualified.state, 'none', 'no probe has run: nothing is qualified');
  const verifier = route('Change Verifier');
  assert.equal(verifier.decision, 'ROUTED');
  assert.equal(verifier.model.adapterId, 'claude', 'the Builder provider (codex) is excluded for the verifier');
  assert.equal(verifier.independence, 'independent');
  assert.equal(verifier.eligibility.aptitudeQualified.state, 'none');
});

const task = { id: 'task-1' };
const directive = async (agent, facts) => {
  const world = await matrixWorld(`roles-available-${agent}`);
  const run = world.directive(agent, facts);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run.json;
};

test('the new host aliases never turn an untracked launch into a denial and never grant a route', async () => {
  const base = await directive('no-such-agent', { originalProvider: 'codex' });
  for (const agent of ['team-verifier', 'team-researcher']) {
    const d = await directive(agent, { originalProvider: 'codex' });
    assert.equal(d.action, base.action, agent);
    assert.equal(d.row, base.row, agent);
    assert.equal(d.reasonCode, base.reasonCode, agent);
    assert.notEqual(d.action, 'deny', agent);
    assert.equal(d.target, undefined, `${agent} gets no redirect target`);
    assert.equal(d.credit.selection, 'none', agent);
  }
});

test('a task-linked launch of a new alias is still denied, never kept and never credited', async () => {
  const before = await directive('no-such-agent', { originalProvider: 'codex', task });
  assert.equal(before.row, 'P17');
  assert.equal(before.action, 'deny');
  // The Researcher is not a review role: the same denial as the unknown agent it was.
  const researcher = await directive('team-researcher', { originalProvider: 'codex', task });
  assert.equal(researcher.row, 'P17');
  assert.equal(researcher.reasonCode, 'NO_AUTHORIZED_ROUTE');
  // The Change Verifier is an independent-review role with no seat: still a denial, now under the review row for a failed qualification.
  const verifier = await directive('team-verifier', { originalProvider: 'codex', task });
  assert.equal(verifier.row, 'P9');
  assert.equal(verifier.reasonCode, 'ELIGIBILITY_FAILURE');
  for (const d of [researcher, verifier]) {
    assert.equal(d.action, 'deny');
    assert.equal(d.credit.selection, 'none');
    assert.equal(d.target, undefined);
  }
});

test('Change Verifier has no probe and inherits nothing: not Reviewer\'s probe, never QUALIFIED from a Reviewer row', () => {
  assert.equal(probeForRole('Change Verifier'), null);
  const reviewerProbe = probeForRole('Reviewer');
  assert.ok(reviewerProbe);
  assert.ok(!listRoleAptitudeProbes().some(probe => probe.role === 'Change Verifier'));
  // A QUALIFIED real-bridge Reviewer pass on this very candidate and probe.
  const candidate = { adapterId: 'codex', modelId: 'm-1' };
  const row = { adapterId: 'codex', modelId: 'm-1', role: 'Reviewer', probeId: reviewerProbe.probeId, probeVersion: reviewerProbe.probeVersion, validatorId: reviewerProbe.validatorId,
    validatorVersion: reviewerProbe.validatorVersion, verdict: 'pass', origin: 'operational', executionKind: 'real-bridge', accountKey: 'default', finishedAt: '2026-11-19T00:00:00.000Z',
    identity: { requestedModel: 'm-1', servedModel: 'm-1', identityConfidence: 'confirmed', identitySource: 'provider' } };
  const evidence = evidenceReaderFromAttempts([row]);
  assert.equal(aptitudeStateOf({ candidate, role: 'Reviewer', probe: reviewerProbe, evidence }).state, APTITUDE_STATES.QUALIFIED, 'the fixture row does qualify a Reviewer');
  const asVerifier = aptitudeStateOf({ candidate, role: 'Change Verifier', probe: reviewerProbe, evidence });
  assert.equal(asVerifier.state, APTITUDE_STATES.PENDING);
  assert.equal(asVerifier.reason, 'no_evidence');
  // With no probe at all the role is simply not probe-qualified: the planner has nothing to ask.
  assert.equal(aptitudeStateOf({ candidate, role: 'Change Verifier', probe: null, evidence }).state, APTITUDE_STATES.PENDING);
});

const model = (modelId, adapterId = 'codex', score = 80) => ({ adapterId, modelId, intelligenceIndex: Math.min(score, 54.4), codingIndex: score, gpqa: score / 100, hle: score / 100,
  priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: 'automatic' });

test('seating them still respects the two-roles-per-model cap and review independence', () => {
  const models = [model('a', 'codex', 90), model('b', 'codex', 85), model('c', 'claude', 80), model('d', 'claude', 78)];
  const names = ['Explorer', 'Builder', 'Researcher', 'Change Verifier', 'Reviewer', 'Documenter'];
  const strategy = buildProjectStrategy({ fingerprint: 'cap-available', roleRequirements: names.map(role => ({ role, capabilities: ROLE_REGISTRY[role].capabilities.required })) },
    { roleCatalog: { registry: ROLE_REGISTRY }, scoredAll: models, teamProviders: ['codex', 'claude'], eligibility: { codex: { ok: true }, claude: { ok: true } }, orchestrator: { source: 'host', model: models[0] } },
    { model: models[0] });
  for (const team of [strategy.projectTeam, strategy.qualityTeam, strategy.efficientTeam]) {
    const counts = {};
    for (const entry of team) if (entry.model) counts[entry.model.modelId] = (counts[entry.model.modelId] ?? 0) + 1;
    assert.ok(Object.values(counts).every(count => count <= 2), JSON.stringify(counts));
    for (const role of NEW_ROLES) assert.ok(team.find(entry => entry.role === role)?.model, `${role} is seated when a composer adds it`);
    const builder = team.find(entry => entry.role === 'Builder')?.model;
    const verifier = team.find(entry => entry.role === 'Change Verifier')?.model;
    if (builder && verifier) assert.notEqual(verifier.adapterId, builder.adapterId, 'Change Verifier is independent of the Builder provider');
  }
});

test('with more seats than the cap allows, the new roles never push a model past two', () => {
  const models = [model('a', 'codex', 90), model('c', 'claude', 80)];
  const names = ['Explorer', 'Builder', 'Researcher', 'Change Verifier', 'Reviewer', 'Documenter'];
  const strategy = buildProjectStrategy({ fingerprint: 'cap-full', roleRequirements: names.map(role => ({ role, capabilities: ROLE_REGISTRY[role].capabilities.required })) },
    { roleCatalog: { registry: ROLE_REGISTRY }, scoredAll: models, teamProviders: ['codex', 'claude'], eligibility: { codex: { ok: true }, claude: { ok: true } }, orchestrator: { source: 'host', model: models[0] } },
    { model: models[0] });
  for (const team of [strategy.projectTeam, strategy.qualityTeam, strategy.efficientTeam]) {
    const counts = {};
    for (const entry of team) if (entry.model) counts[entry.model.modelId] = (counts[entry.model.modelId] ?? 0) + 1;
    assert.ok(Object.values(counts).every(count => count <= 2), JSON.stringify(counts));
  }
});

test('class gate: a labor Researcher never holds a frontier model, Change Verifier (verification, not a cell lead) may, as Reviewer may', () => {
  const frontier = { adapterId: 'x', modelId: 'frontier', intelligenceIndex: 60, codingIndex: 95, gpqa: .9, hle: .8 };
  const ordinary = { adapterId: 'x', modelId: 'ordinary', intelligenceIndex: 40, codingIndex: 90, gpqa: .8, hle: .7 };
  assert.equal(isModelCompatibleWithRole(frontier, 'Researcher'), false);
  assert.equal(isModelCompatibleWithRole(ordinary, 'Researcher'), true);
  assert.equal(isModelCompatibleWithRole(frontier, 'Change Verifier'), true);
  assert.equal(isModelCompatibleWithRole(ordinary, 'Change Verifier'), true);
  assert.equal(isModelCompatibleWithRole(frontier, 'Reviewer'), true);
});
