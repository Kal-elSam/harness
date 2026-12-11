// `kairo team exec` for a launch that names a role (Builder, Reviewer, a seat). Owner finding (odd/tasks/kairo-runtime-mvp.md L107 item 4):
// exec ran any catalog-executable model without an approved team, bypassing the WAIT_FOR_PROJECT_TEAM gate. Governed first run, step 1
// (odd/tasks/governed-first-run.md S1, L3 decision 1, options 2 and 3): on the legacy path a role launch needs a ROUTED route whose model is the
// requested one, and a linked negotiated launch without an approved team is denied P17 (no_approved_team). Tests still named CHARACTERIZATION pin
// behavior this step leaves unchanged. Every provider process is an injected fake, isModelExecutable is a stub, and home, project and ledger
// live in a scratch directory outside the worktree. No model is called, nothing is networked.
import test from 'node:test';
import { containmentFake } from './helpers/containment-fake.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { harness } from './helpers/setup-harness.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { readProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { routingCacheInputs } from '../src/global/team/service.js';
import { writeRoutingInputCache, readTeamRoute, readRoutingSnapshot } from '../src/global/team/routing-input-cache.js';
import { createPersistentRoleAptitudeEvidenceStore } from '../src/global/intelligence/role-aptitude-evidence.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { launchLedgerPath, appendLaunchRecord, appendOutcomeRecord } from '../src/global/team/launch-ledger.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { handedExec } from './core-hook/handover.js';
import { LAUNCH_DIRECTIVE_SCHEMA, collectLaunchEvidence, parseLaunchFacts, decideLaunch } from '../src/global/team/launch-decision.js';
import { fixture } from './team-route-fixture.test.js';
import { withEvidence } from './helpers/synthetic-evidence.js';
import { saveGlobalTeamProviders } from '../src/global/profile.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { writeTeamSelection } from '../src/global/team/team-selection.js';
import { officialTeamRoute } from '../src/global/team/project-router.js';
import { routingTracePath } from '../src/global/team/routing-trace.js';

const V1 = LAUNCH_DIRECTIVE_SCHEMA;
const ACTIVE = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture',
  activation: { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };
const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));

/** Writes the active admission contract, the file readNegotiationRequired reads. */
async function activate(home, root) {
  const path = admissionContractPath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(ACTIVE));
}

/** A linked architect task: a task directory with its status file. */
async function linkedTask(root, taskId = 'task-1') {
  const dir = join(root, '.ai', 'tasks', taskId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 7200000).toISOString(), artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
}

/** An empty harness home and a project directory; git: false leaves the project outside any repository. */
async function bare(t, { git = true } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-exec-route-gate-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  if (git) execFileSync('git', ['init', '-q', root]);
  return { root, home };
}

const unscored = (adapterId, modelId, entitlement = 'not_applicable') => ({ adapterId, modelId, displayName: modelId, candidateKey: `${adapterId}::${modelId}`, accessMode: 'automatic', evidenceStatus: 'unscored', entitlement, lifecycle: 'current' });
const ROLES = ['Quality Lead', 'Technical Lead'];
const PROFILE = { projectName: 'repo', stack: ['Node.js'], architecture: { pattern: 'x' }, quality: { buildCommand: null, testCommand: null, lintCommand: null, typeCheckCommand: null },
  hotspots: [], workflowCapabilities: [], risks: [], fingerprint: 'fp-1', roleRequirements: [...ROLES, 'Explorer'].map(role => ({ role, capabilities: ['reasoning'], reason: '' })) };
const ANALYSIS = JSON.stringify({ architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
  recommendedRoleNeeds: ROLES.map(role => ({ role, capabilities: ['reasoning'], reason: 'needs a lead', evidence: ['src/app.js'] })), uncertainties: [], evidenceReferences: ['src/app.js'] });

/** The real formation and approval of a standard team (same flow as test/standard-team-launch.test.js), no contract, no ledger rows. */
async function approvedTeam(t) {
  const models = [unscored('codex', 'cx-lead'), unscored('codex', 'cx-test'), unscored('claude', 'claude-haiku-5-5', 'allowed'), unscored('claude', 'claude-sonnet-5-5', 'allowed')];
  const claudeAccess = Object.fromEntries(models.filter(m => m.adapterId === 'claude').map(m => [m.modelId, { status: 'allowed', reason: null }]));
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {}, computeProjectProfile: async () => PROFILE,
    createBootstrapAnalyzerAdapter: () => ({ checkEligibility: async () => ({ eligible: true, isolation: 'verified' }), analyze: async () => ({ status: 'answered', answer: ANALYSIS }) }) } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  Object.assign(h.modelIntelligence, { scoredAll: models, manualSelectionScoredPool: models, unscoredModels: models, eligibility: { codex: { ok: true }, claude: { ok: true } },
    registry: createCapabilityRegistry(), claudeEntitlement: claudeAccess });
  const plan = await h.ops.planSetup({ action: 'run_analysis', analyzerKey: 'codex::cx-lead' });
  await h.ops.runAnalysis({ confirmationTarget: plan.confirmationTarget });
  const saved = process.exitCode; process.exitCode = 0;
  try { await runTeamCli({ teamAction: 'approve', cwd: h.root, yes: true, json: true }, { homeDir: h.home, env: {}, getService: () => h.service, log: () => {} }); } finally { process.exitCode = saved; }
  await writeRoutingInputCache(h.home, h.root, routingCacheInputs({ strategy: await readProjectStrategy(h.home, h.root), teamSelectionPool: h.modelIntelligence.scoredAll,
    eligibility: h.modelIntelligence.eligibility, registry: h.modelIntelligence.registry, ownedEvidenceStore: await createPersistentRoleAptitudeEvidenceStore({ homeDir: h.home }), accountKey: 'default',
    roleCatalog: loadProjectRoleCatalog({ projectRoot: h.root }), modelEntitlement: { claude: claudeAccess }, providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } },
    scoredAll: [], unscoredModels: h.modelIntelligence.unscoredModels, now: Date.now() }));
  return { root: h.root, home: h.home };
}

/** exec through its public entry: fake spawn, stubbed executability, scratch home; the real project resolution runs. */
async function exec(w, options, { task = 'do the work\n', deps = {}, handed = false } = {}) {
  const errors = [], spawns = [], saved = process.exitCode;
  // `handed`: a governed launch (the admission contract is active) reaches exec through its attempt, as the hook hands it over (S11 rule 2); the core decision is the one the attempt
  // takes, and exec runs it by digest. Every other launch (no contract) keeps the plain entry.
  const code = await (handed ? handedExec : runTeamExecCli)({ provider: 'codex', model: 'gpt-any', cwd: w.root, ...options },
    { homeDir: w.home, env: { PATH: process.env.PATH }, stdin: Readable.from([task]), stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) },
      isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
     containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }), // B2 test seam: a Reviewer launch never runs a real sandbox canary here (the canary has its own tests)
      spawn: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
        queueMicrotask(() => { child.stdout.end('ok\n'); child.stderr.end(''); child.emit('close', 0, null); }); return child; }, ...deps });
  process.exitCode = saved;
  return { code, errors: errors.join(''), spawns, ledger: await rowsOf(launchLedgerPath(w.home, w.root)) };
}
const governedExec = (w, options, extra = {}) => exec(w, options, { ...extra, handed: true });
/** The launch and outcome ledger rows reduced to what is asserted. */
const shape = ledger => ledger.map(row => [row.source, row.role, row.adapterId, row.modelId, row.status ?? null, row.taskIdStatus]);
/** Wraps the real core decision and keeps every directive exec asked for. */
const spyRoute = seen => async (...args) => { const answer = await readTeamRoute(...args); seen.push(answer); return answer; };

/** The refusal of a role launch with no ROUTED route: nonzero, the reason and the remedy, nothing spawned, nothing in the ledger. */
function assertNoRoutedRoute(ran, role, reason) {
  assert.equal(ran.code, 1, ran.errors);
  assert.ok(ran.errors.includes(`Launch refused (role "${role}" has no ROUTED route: ${reason}`), ran.errors);
  assert.ok(ran.errors.includes(`kairo team route --role "${role}"`), `the refusal names the remedy: ${ran.errors}`);
  assert.equal(ran.spawns.length, 0);
  assert.deepEqual(ran.ledger, []);
}

test('case 1: with no strategy at all, a legacy Builder launch is refused before spawn and ledger (no_approved_team)', async t => {
  const w = await bare(t);
  assert.equal(await readProjectStrategy(w.home, w.root), null, 'no approved or suggested team exists');
  assertNoRoutedRoute(await exec(w, { role: 'Builder' }), 'Builder', 'no_approved_team');
});

test('case 2: with no strategy at all, a legacy Reviewer launch is refused the same way', async t => {
  const w = await bare(t);
  assertNoRoutedRoute(await exec(w, { role: 'Reviewer' }), 'Reviewer', 'no_approved_team');
});

test('unchanged: exec without a role still launches with no team, task or protocol', async t => {
  const w = await bare(t);
  const ran = await exec(w, {});
  assert.deepEqual([ran.code, ran.errors, ran.spawns.length], [0, '', 1]);
  assert.deepEqual(shape(ran.ledger), [['launch', 'task', 'codex', 'gpt-any', null, 'absent'], ['outcome', 'task', 'codex', 'gpt-any', 'completed', 'absent']]);
});

test('CHARACTERIZATION: an active admission contract does not close the hole for an unlinked Builder: the implied protocol answers a continuity keep (P15) and it launches', async t => {
  const w = await bare(t);
  await activate(w.home, w.root);
  const seen = [];
  const ran = await governedExec(w, { role: 'Builder' }, { deps: { readTeamRoute: spyRoute(seen) } });
  assert.equal(seen.length, 1, 'the negotiated protocol was implied by the active contract and the core was asked once');
  assert.deepEqual([seen[0].row, seen[0].action, seen[0].reasonCode, seen[0].identity.state, seen[0].credit], ['P15', 'keep', 'CONTINUITY_KEEP', 'none', { selection: 'none', independence: 'none' }]);
  assert.deepEqual([ran.code, ran.errors, ran.spawns.length], [0, '', 1]);
  assert.deepEqual(shape(ran.ledger), [['launch', 'Builder', 'codex', 'gpt-any', null, 'absent'], ['outcome', 'Builder', 'codex', 'gpt-any', 'completed', 'absent']]);
});

test('case 4: with an approved active team, a legacy role launch on a model that is not its routed seat is refused, Builder with no seat is refused, and the seated model still launches', async t => {
  const w = await approvedTeam(t);
  const strategy = await readProjectStrategy(w.home, w.root);
  assert.equal(strategy.status, 'active');
  const seat = strategy.projectTeam.find(entry => entry.role === 'Quality Lead');
  assert.equal(seat.model.modelId, 'claude-haiku-5-5');
  assert.equal(strategy.projectTeam.some(entry => entry.role === 'Builder'), false, 'Builder is not a seat of this team');
  const route = await readTeamRoute({ role: 'Quality Lead', cwd: w.root, homeDir: w.home, admissionContract: 1 });
  assert.equal(route.decision, 'ROUTED');
  assert.deepEqual([route.provider, route.model.modelId], ['claude', 'claude-haiku-5-5'], 'the route is the seat');
  const otherModel = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Quality Lead' });
  assert.equal(otherModel.code, 1, otherModel.errors);
  assert.ok(otherModel.errors.includes('Launch refused (role "Quality Lead" is routed to claude/claude-haiku-5-5, approved seat claude/claude-haiku-5-5, not claude/claude-sonnet-5-5)'), otherModel.errors);
  assert.ok(otherModel.errors.includes('kairo team route --role "Quality Lead"'), otherModel.errors);
  assert.deepEqual([otherModel.spawns.length, otherModel.ledger], [0, []]);
  assertNoRoutedRoute(await exec(w, { provider: 'codex', model: 'gpt-any', role: 'Builder' }), 'Builder', 'unknown_role');
  const seated = await exec(w, { provider: 'claude', model: 'claude-haiku-5-5', role: 'Quality Lead' });
  assert.deepEqual([seated.code, seated.errors, seated.spawns.length], [0, '', 1]);
  assert.deepEqual(shape(seated.ledger), [['launch', 'Quality Lead', 'claude', 'claude-haiku-5-5', null, 'absent'], ['outcome', 'Quality Lead', 'claude', 'claude-haiku-5-5', 'completed', 'absent']]);
});

test('case 4b: a legacy role launch also runs on the routed target when the route picks another qualified model than the approved seat; any third model is refused', async t => {
  const w = await approvedTeam(t);
  // The quota-aware route may move a role off its seat; the shared route answer is stubbed to that case, the approved seat is the real one.
  const moved = async args => ({ ...(await readTeamRoute(args)), decision: 'ROUTED', provider: 'claude', model: { modelId: 'claude-sonnet-5-5' } });
  const routed = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Quality Lead' }, { deps: { readTeamRoute: moved } });
  assert.deepEqual([routed.code, routed.errors, routed.spawns.length], [0, '', 1]);
  const seat = await exec(w, { provider: 'claude', model: 'claude-haiku-5-5', role: 'Quality Lead' }, { deps: { readTeamRoute: moved } });
  assert.deepEqual([seat.code, seat.errors, seat.spawns.length], [0, '', 1]);
  const third = await exec(w, { provider: 'codex', model: 'cx-test', role: 'Quality Lead' }, { deps: { readTeamRoute: moved } });
  assert.equal(third.code, 1);
  assert.ok(third.errors.includes('Launch refused (role "Quality Lead" is routed to claude/claude-sonnet-5-5, approved seat claude/claude-haiku-5-5, not codex/cx-test)'), third.errors);
  assert.equal(third.spawns.length, 0);
});

test('case 5: the governed path (linked task, launch protocol, active contract) with no approved team is denied P17 before spawn and ledger', async t => {
  const w = await bare(t);
  await activate(w.home, w.root);
  await linkedTask(w.root);
  const seen = [];
  const ran = await governedExec(w, { role: 'Builder', taskId: 'task-1', launchProtocol: V1 }, { deps: { readTeamRoute: spyRoute(seen) } });
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].row, seen[0].action, seen[0].reasonCode, seen[0].identity, seen[0].credit],
    ['P17', 'deny', 'NO_AUTHORIZED_ROUTE', { state: 'linked', taskId: 'task-1', admissionBound: false }, { selection: 'none', independence: 'none' }]);
  assert.equal(ran.code, 1);
  assert.match(ran.errors, /Launch denied \(NO_AUTHORIZED_ROUTE, P17\): nothing was launched\./);
  assert.deepEqual([ran.spawns.length, ran.ledger], [0, []]);
});

test('CHARACTERIZATION: the governed path with an approved team refuses a linked review on a model that is not the seat (P6), the only refusal row exec produces here', async t => {
  const w = await approvedTeam(t);
  await activate(w.home, w.root);
  await linkedTask(w.root);
  const row = { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'cx-lead', taskId: 'task-1', executionId: 'exec-0000-000001' };
  await appendLaunchRecord(w.home, w.root, row);
  await appendOutcomeRecord(w.home, w.root, { ...row, status: 'completed' });
  const before = (await rowsOf(launchLedgerPath(w.home, w.root))).length;
  const ran = await governedExec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Quality Lead', taskId: 'task-1', launchProtocol: V1 });
  assert.notEqual(ran.code, 0);
  assert.match(ran.errors, /Launch denied \(MODEL_UNREPRESENTABLE, P6\): nothing was launched\./);
  assert.equal(ran.spawns.length, 0);
  assert.equal(ran.ledger.length, before, 'nothing was recorded for the refused launch');
});

test('CHARACTERIZATION: a project that is not a git repository refuses before any decision, spawn or ledger write', async t => {
  const w = await bare(t, { git: false });
  const ran = await exec(w, { role: 'Builder' });
  assert.equal(ran.code, 1);
  assert.match(ran.errors, /^Architect requires a Git repository: .*project\n$/);
  assert.equal(ran.spawns.length, 0);
  assert.deepEqual(ran.ledger, []);
});


test('case 5: no_approved_team reaches core qualification before the P17 decision', async t => {
  const w = await bare(t);
  await activate(w.home, w.root);
  await linkedTask(w.root);
  const parsed = parseLaunchFacts({ role: 'Builder', originalProvider: 'codex', model: 'gpt-any', task: { id: 'task-1' } });
  assert.equal(parsed.ok, true);
  const evidence = await collectLaunchEvidence({ facts: parsed.facts, cwd: w.root, projectRoot: w.root, homeDir: w.home,
    scorer: readTeamRoute, snapshotReader: readRoutingSnapshot });
  assert.equal(evidence.identity.state, 'linked');
  assert.equal(evidence.qualification.reason, 'no_approved_team');
  assert.equal(decideLaunch(parsed.facts, evidence).row, 'P17');
});

test('condition b: review-* and jd-* actors without a linked task keep their continuity row under an active contract with no approved team (never P17)', async t => {
  const w = await bare(t);
  await activate(w.home, w.root);
  const rowOf = async (agent, task) => {
    const parsed = parseLaunchFacts({ agent, originalProvider: 'codex', ...(task ? { task } : {}) });
    assert.equal(parsed.ok, true);
    return decideLaunch(parsed.facts, await collectLaunchEvidence({ facts: parsed.facts, cwd: w.root, projectRoot: w.root, homeDir: w.home, scorer: readTeamRoute, snapshotReader: readRoutingSnapshot })).row;
  };
  // The gentle-ai owned names keep their provider-bound launch: P4 (GENTLE_NAME_CLAIM keep), decided before any route row.
  for (const agent of ['review-risk', 'review-resilience', 'review-readability', 'review-reliability', 'review-refuter', 'jd-judge-a', 'jd-judge-b', 'jd-fix-agent']) {
    assert.equal(await rowOf(agent, null), 'P4', `${agent}, no task`);
    assert.equal(await rowOf(agent, { id: 'ghost-task' }), 'P4', `${agent}, unlinked task`);
  }
  // Any other review-* or jd-* name is an ordinary unrouted agent: P15 continuity keep while no task is linked.
  for (const agent of ['review-other', 'jd-other']) {
    assert.equal(await rowOf(agent, null), 'P15', `${agent}, no task`);
    assert.equal(await rowOf(agent, { id: 'ghost-task' }), 'P15', `${agent}, unlinked task`);
  }
});

// ---- 03B direct-dispatch authority (C4a, C4b, C4c): an approved seat is not a standing authorization --------------------------------------------
// A seat approved earlier may be requested explicitly (role, provider, model). It stays executable only while the CURRENT route still admits it
// (quota moves and rotations keep it; test 'case 4b' above pins that). When the current decision replaced it because the model lost its
// qualification (C4a), its provider left the project or global team limit (C4b), or the current admission of a linked task excludes it (C4c), the
// historical approval cannot recover that authority: nothing is spawned and no ledger or trace row credits the launch. Every provider process is a
// SIMULATED fake spawn; the project strategy, the routing cache, the profile limits, the task and the ledger are REAL files in a scratch directory
// and the route is the REAL readTeamRoute (except where a test says it injects the official-team decision function or strips route fields).

/** A project team whose seat for `role` was approved on codex/gpt-a; the routing cache holds that seat (with the given evidence) and the alternatives (qualified). */
async function seatedProject(t, { role = 'Builder', seatEvidence = 'qualified', alternatives = [] } = {}) {
  const f = await fixture(t);
  const seat = withEvidence({ ...f.model, adapterId: 'codex', modelId: 'gpt-a' }, seatEvidence);
  const others = alternatives.map(([adapterId, modelId]) => withEvidence({ ...f.model, adapterId, modelId }));
  const models = [seat, ...others];
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role, model: seat }] });
  await f.cache({ models, roles: { [role]: { pool: models } } });
  return { root: f.cwd, home: f.home, role, seat };
}
const traceRows = w => rowsOf(routingTracePath(w.home, w.root));
/** The refusal of an explicit request for a revoked seat: nonzero, nothing spawned, no ledger row, no trace row. */
async function assertSeatRefused(w, ran, reason) {
  assert.equal(ran.code, 1, `the revoked seat must be refused (spawns: ${ran.spawns.length}, errors: ${ran.errors})`);
  assert.match(ran.errors, reason);
  assert.equal(ran.spawns.length, 0, 'no provider process');
  assert.deepEqual(ran.ledger, [], 'no ledger row credits the refused launch');
  assert.deepEqual(await traceRows(w), [], 'no trace row credits the refused launch');
}

test('C4a (SIMULATED provider, real project route): a seat whose model lost its qualification is refused when requested explicitly, and the replacement the route chose still launches', async t => {
  for (const [label, alternative] of [['same provider', ['codex', 'gpt-b']], ['other provider', ['claude', 'claude-sonnet-5-5']]]) {
    const w = await seatedProject(t, { seatEvidence: 'negative', alternatives: [alternative] });
    const route = await readTeamRoute({ role: 'Builder', cwd: w.root, homeDir: w.home, admissionContract: 1 });
    assert.deepEqual([route.decision, route.provider, route.model.modelId, route.assignmentSource, route.substitution.cause], ['ROUTED', alternative[0], alternative[1], 'policy-substitution', 'policy_substitution'], label);
    const requested = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Builder' });
    await assertSeatRefused(w, requested, /Launch refused \(role "Builder" approved seat codex\/gpt-a is no longer admissible/);
    assert.ok(requested.errors.includes(`${alternative[0]}/${alternative[1]}`), `the refusal names the routed model: ${requested.errors}`);
    const routed = await exec(w, { provider: alternative[0], model: alternative[1], role: 'Builder' });
    assert.deepEqual([routed.code, routed.errors, routed.spawns.length], [0, '', 1], label);
    assert.deepEqual(shape(routed.ledger), [['launch', 'Builder', alternative[0], alternative[1], null, 'absent'], ['outcome', 'Builder', alternative[0], alternative[1], 'completed', 'absent']], label);
  }
});

test('C4a regression (SIMULATED provider, real project route): a seat the route still admits launches, and so does a model the route does not name only through a quota move', async t => {
  const w = await seatedProject(t, { alternatives: [['claude', 'claude-sonnet-5-5']] });
  const route = await readTeamRoute({ role: 'Builder', cwd: w.root, homeDir: w.home, admissionContract: 1 });
  assert.deepEqual([route.decision, route.provider, route.model.modelId, route.substitution], ['ROUTED', 'codex', 'gpt-a', undefined]);
  const seated = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Builder' });
  assert.deepEqual([seated.code, seated.errors, seated.spawns.length], [0, '', 1]);
  // A route that moved off a still-qualified seat for quota keeps the seat executable (the unchanged contract of 'case 4b'): same real route, its answer moved.
  const quota = async args => ({ ...(await readTeamRoute(args)), provider: 'claude', model: { modelId: 'claude-sonnet-5-5' }, assignmentSource: 'quota-reroute',
    rerouted: true, substitution: { cause: 'quota_reroute' } });
  const moved = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Builder' }, { deps: { readTeamRoute: quota } });
  assert.deepEqual([moved.code, moved.errors, moved.spawns.length], [0, '', 1]);
});

test('C4b (SIMULATED provider, real project route): a seat whose provider left the global or the project team limit is refused when requested explicitly', async t => {
  for (const [label, limit] of [['global limit', async w => saveGlobalTeamProviders(w.home, ['claude'])],
    ['project limit', async w => { await mkdir(join(w.root, '.harness'), { recursive: true }); await writeFile(join(w.root, '.harness', 'kairo.json'), JSON.stringify({ teamProviders: ['claude'] })); }]]) {
    const w = await seatedProject(t, { alternatives: [['claude', 'claude-sonnet-5-5']] });
    await limit(w);
    const route = await readTeamRoute({ role: 'Builder', cwd: w.root, homeDir: w.home, admissionContract: 1 });
    assert.deepEqual([route.decision, route.provider, route.model.modelId], ['ROUTED', 'claude', 'claude-sonnet-5-5'], label);
    await assertSeatRefused(w, await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Builder' }), /Launch refused \(role "Builder" approved seat codex\/gpt-a is no longer admissible/);
    const routed = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Builder' });
    assert.deepEqual([routed.code, routed.errors, routed.spawns.length], [0, '', 1], label);
  }
});

test('C4b: the provider limit alone refuses the seat even when the route answer carries no replacement record (the shared provider authority, not the explanatory fields)', async t => {
  const w = await seatedProject(t, { alternatives: [['claude', 'claude-sonnet-5-5']] });
  await saveGlobalTeamProviders(w.home, ['claude']);
  const bare = async args => { const { substitution, blockedAssignment, approvedModel, assignmentSource, ...rest } = await readTeamRoute(args); return rest; };
  await assertSeatRefused(w, await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Builder' }, { deps: { readTeamRoute: bare } }), /approved seat codex\/gpt-a is no longer admissible: provider codex is not an authorized team provider/);
});

/** A linked task whose Builder (codex/gpt-a) wrote for it, under an enabled admission file with no effective activation: exec stays on its legacy gate. */
async function admittedTask(w) {
  await linkedTask(w.root);
  const path = admissionContractPath(w.home, w.root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true }));
}

test('C4c (SIMULATED provider, real project route and task): the current admission of a linked task excludes a seat approved earlier; an explicit request is refused and nothing is credited', async t => {
  const w = await seatedProject(t, { role: 'Quality Lead', alternatives: [['claude', 'claude-sonnet-5-5']] });
  await admittedTask(w);
  const writer = { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'gpt-a', taskId: 'task-1', executionId: 'exec-0000-000001' };
  await appendLaunchRecord(w.home, w.root, writer);
  const route = await readTeamRoute({ role: 'Quality Lead', cwd: w.root, homeDir: w.home, admissionContract: 1, taskId: 'task-1' });
  assert.deepEqual([route.decision, route.provider, route.model.modelId, route.substitution.cause], ['ROUTED', 'claude', 'claude-sonnet-5-5', 'independent_review']);
  const before = await rowsOf(launchLedgerPath(w.home, w.root));
  const requested = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Quality Lead', taskId: 'task-1' });
  assert.equal(requested.code, 1, requested.errors);
  assert.match(requested.errors, /Admission refused \(WAIT_FOR_INDEPENDENT_REVIEW\): codex wrote for this task, so it cannot review it independently/);
  assert.equal(requested.spawns.length, 0);
  assert.deepEqual(requested.ledger, before, 'only the writer row exists: nothing credits the refused review');
  assert.deepEqual(await traceRows(w), []);
  const routed = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Quality Lead', taskId: 'task-1' });
  assert.deepEqual([routed.code, routed.errors, routed.spawns.length], [0, '', 1]);
});

test('C4c: the route read of the launch gate refuses a seat the current task admission replaced even when the admission predicate does not apply (independent review, injected inapplicable gate)', async t => {
  const w = await seatedProject(t, { role: 'Quality Lead', alternatives: [['claude', 'claude-sonnet-5-5']] });
  await admittedTask(w);
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'gpt-a', taskId: 'task-1', executionId: 'exec-0000-000001' });
  const before = await rowsOf(launchLedgerPath(w.home, w.root));
  // The separate admission predicate is told it does not apply; only the route answer (independent_review, taken from the real route) can still refuse the seat.
  const inapplicable = async () => ({ contract: { state: 'active' }, applicable: false });
  const requested = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Quality Lead', taskId: 'task-1' }, { deps: { evaluateReviewAdmission: inapplicable } });
  assert.equal(requested.code, 1, `spawns: ${requested.spawns.length}, errors: ${requested.errors}`);
  assert.match(requested.errors, /approved seat codex\/gpt-a is no longer admissible: independent_review/);
  assert.deepEqual([requested.spawns.length, requested.ledger, await traceRows(w)], [0, before, []]);
});

test('C4c: the per-task model cap (two roles per model) refuses a seat the current task occupancy replaced, with nothing credited', async t => {
  const w = await seatedProject(t, { alternatives: [['claude', 'claude-sonnet-5-5']] });
  await admittedTask(w);
  for (const [n, role] of [[1, 'Explorer'], [2, 'Quality Lead']]) await appendLaunchRecord(w.home, w.root, { role, agent: role, adapterId: 'codex', modelId: 'gpt-a', taskId: 'task-1', executionId: `exec-0000-00000${n}` });
  const route = await readTeamRoute({ role: 'Builder', cwd: w.root, homeDir: w.home, admissionContract: 1, taskId: 'task-1' });
  assert.deepEqual([route.decision, route.provider, route.model.modelId, route.substitution.cause], ['ROUTED', 'claude', 'claude-sonnet-5-5', 'model_cap']);
  const before = await rowsOf(launchLedgerPath(w.home, w.root));
  const requested = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Builder', taskId: 'task-1' });
  assert.equal(requested.code, 1, `spawns: ${requested.spawns.length}, errors: ${requested.errors}`);
  assert.match(requested.errors, /(gpt-a already holds 2 roles|approved seat codex\/gpt-a is no longer admissible: model_cap)/);
  assert.deepEqual([requested.spawns.length, requested.ledger, await traceRows(w)], [0, before, []]);
});

// ---- the official-team seat (route.officialTeam.seat) -----------------------------------------------------------------------------------------
// The route is the real officialTeamRoute decision function over a fixture seat, approval, linked task and limits (injected as readTeamRoute); the
// selection file, the task and the ledger are real scratch files. The official route is ROUTED only on the seat itself, so a revoked seat can never
// reach the "approved seat" alternative of the launch gate: it must be refused on both executability paths (the catalog says executable, or the
// deferred official-seat check decides).
const OFFICIAL_SEAT = { role: 'Builder', available: true, tier: 'recommended', provider: 'codex', modelId: 'gpt-c1', nativeAgent: { agent: 'kairo-builder-codex' }, effort: null };
const officialDecision = (over = {}) => async () => officialTeamRoute({ role: 'Builder', selection: { team: 'default', scope: 'project' }, approval: { state: 'valid' },
  seat: OFFICIAL_SEAT, linked: true, admissionActive: true, teamProviders: ['codex', 'claude'], ...over });
async function officialWorld(t) {
  const w = await bare(t);
  await linkedTask(w.root);
  await writeTeamSelection({ homeDir: w.home, projectRoot: w.root, scope: 'project', team: 'default' });
  return w;
}

test('official seat (SIMULATED provider, injected official decision): the valid seat is the baseline that launches', async t => {
  const w = await officialWorld(t);
  const route = await officialDecision()();
  assert.deepEqual([route.decision, route.provider, route.model.modelId], ['ROUTED', 'codex', 'gpt-c1']);
  const ran = await exec(w, { provider: 'codex', model: 'gpt-c1', role: 'Builder', taskId: 'task-1' }, { deps: { readTeamRoute: officialDecision() } });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.spawns.length, 1);
});

for (const [label, over, reasonCode] of [
  ['C4a: the composition no longer seats the model (not qualified now)', { seat: { ...OFFICIAL_SEAT, available: false, reasonCode: 'seat_not_qualified' } }, 'seat_not_qualified'],
  ['C4b: the seat provider left the official preset or the project and global team limit', { teamProviders: ['claude'] }, 'provider_not_in_team'],
  ['C4c: the current admission of the linked task excludes the seat provider', { excludedProviders: ['codex'] }, 'independent_provider_required']]) {
  for (const executable of [true, false]) test(`official seat (SIMULATED provider): ${label}: an explicit request is refused (catalog executable: ${executable}), zero spawns, no row`, async t => {
    const w = await officialWorld(t);
    const route = await officialDecision(over)();
    assert.deepEqual([route.decision, route.reasonCode, route.officialTeam.seat.provider, route.officialTeam.seat.modelId], ['OFFICIAL_TEAM_BLOCKED', reasonCode, 'codex', 'gpt-c1']);
    const ran = await exec(w, { provider: 'codex', model: 'gpt-c1', role: 'Builder', taskId: 'task-1' },
      { deps: { readTeamRoute: officialDecision(over), ...(executable ? {} : { isModelExecutable: async () => false, isCatalogModelExecutable: async () => false }) } });
    assert.equal(ran.code, 1, `spawns: ${ran.spawns.length}, errors: ${ran.errors}`);
    assert.match(ran.errors, executable ? /Launch refused \(role "Builder" has no ROUTED route: OFFICIAL_TEAM_BLOCKED\)/ : /Model "gpt-c1" is not executable for codex/);
    assert.deepEqual([ran.spawns.length, ran.ledger, await traceRows(w)], [0, [], []]);
  });
}

// ---- C9 (03B) CHARACTERIZATION: a Reviewer with a task id that does not exist (no link) ---------------------------------------------------------
// Pins what exec does TODAY; it is not a policy decision and claims no independence. With no linked task there is no authorship to compare, so no
// independence check runs at all: the launch is operational, recorded without a task, and earns no credit. SIMULATED provider; real project route,
// profile, contract file and ledger in a scratch directory.
const NO_INDEPENDENCE_EVIDENCE = ['independence', 'excludedProviders', 'unknownAuthorWriters', 'effectiveAuthors', 'authorship', 'credit'];

test('CHARACTERIZATION C9 (SIMULATED provider, legacy gate): a Reviewer with a non-existent task id launches on the requested seat; the task is not_found, no task id is recorded and no independence evidence exists', async t => {
  for (const [label, contract] of [['no admission file', false], ['admission file enabled (no effective activation)', true]]) {
    const w = await seatedProject(t, { role: 'Reviewer', alternatives: [['claude', 'claude-sonnet-5-5']] });
    if (contract) { const path = admissionContractPath(w.home, w.root); await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true })); }
    const ran = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Reviewer', taskId: 'ghost-task' });
    assert.deepEqual([ran.code, ran.errors, ran.spawns.length], [0, '', 1], label);
    assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.modelId, row.status ?? null, row.taskId, row.taskIdStatus]),
      [['launch', 'Reviewer', 'codex', 'gpt-a', null, null, 'not_found'], ['outcome', 'Reviewer', 'codex', 'gpt-a', 'completed', null, 'not_found']], label);
    const trace = await traceRows(w);
    assert.deepEqual(trace.map(row => [row.role, row.taskId, row.taskIdStatus, row.admissionContract, row.routingDecision.kind]), [['Reviewer', null, 'not_found', contract ? 'active' : 'inactive', 'caller_selected']], label);
    for (const row of [...ran.ledger, ...trace]) for (const key of NO_INDEPENDENCE_EVIDENCE) assert.equal(Object.hasOwn(row, key), false, `${label}: no ${key} on a ${row.source ?? 'trace'} row`);
  }
});

test('CHARACTERIZATION C9 (SIMULATED provider, negotiated gate): the directive for a Reviewer with a non-existent task id is an operational redirect (P14) with identity unlinked and no credit; a model outside the team is kept (P7) and also launches', async t => {
  const w = await seatedProject(t, { role: 'Reviewer', alternatives: [['claude', 'claude-sonnet-5-5']] });
  await activate(w.home, w.root);
  const seen = [];
  const seat = await governedExec(w, { provider: 'codex', model: 'gpt-a', role: 'Reviewer', taskId: 'ghost-task' }, { deps: { readTeamRoute: spyRoute(seen) } });
  assert.deepEqual([seat.code, seat.errors, seat.spawns.length], [0, '', 1]);
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].row, seen[0].action, seen[0].reasonCode, seen[0].identity, seen[0].credit],
    ['P14', 'redirect', 'ROUTED_OPERATIONAL', { state: 'unlinked', taskId: null, admissionBound: false }, { selection: 'none', independence: 'none' }]);
  assert.deepEqual([seen[0].target.provider, seen[0].target.model, seen[0].target.role], ['codex', 'gpt-a', 'Reviewer']);
  assert.deepEqual(seat.ledger.map(row => [row.source, row.taskId, row.taskIdStatus]), [['launch', null, 'not_found'], ['outcome', null, 'not_found']]);
  const outside = [];
  const kept = await governedExec(w, { provider: 'codex', model: 'gpt-outside-team', role: 'Reviewer', taskId: 'ghost-task' }, { deps: { readTeamRoute: spyRoute(outside) } });
  assert.deepEqual([kept.code, kept.errors, kept.spawns.length], [0, '', 1]);
  assert.deepEqual([outside[0].row, outside[0].action, outside[0].reasonCode, outside[0].identity.state, outside[0].credit], ['P7', 'keep', 'MODEL_UNREPRESENTABLE', 'unlinked', { selection: 'none', independence: 'none' }]);
  for (const row of [...kept.ledger, ...(await traceRows(w))]) for (const key of NO_INDEPENDENCE_EVIDENCE) assert.equal(Object.hasOwn(row, key), false, `no ${key} on a ${row.source ?? 'trace'} row`);
});
