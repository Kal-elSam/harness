// `kairo team exec` for a launch that names a role (Builder, Reviewer, a seat). Owner finding (odd/tasks/kairo-runtime-mvp.md L107 item 4):
// exec ran any catalog-executable model without an approved team, bypassing the WAIT_FOR_PROJECT_TEAM gate. Governed first run, step 1
// (odd/tasks/governed-first-run.md S1, L3 decision 1, options 2 and 3): on the legacy path a role launch needs a ROUTED route whose model is the
// requested one, and a linked negotiated launch without an approved team is denied P17 (no_approved_team). Tests still named CHARACTERIZATION pin
// behavior this step leaves unchanged. Every provider process is an injected fake, isModelExecutable is a stub, and home, project and ledger
// live in a scratch directory outside the worktree. No model is called, nothing is networked.
import test from 'node:test';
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
import { LAUNCH_DIRECTIVE_SCHEMA, collectLaunchEvidence, parseLaunchFacts, decideLaunch } from '../src/global/team/launch-decision.js';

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
async function exec(w, options, { task = 'do the work\n', deps = {} } = {}) {
  const errors = [], spawns = [], saved = process.exitCode;
  const code = await runTeamExecCli({ provider: 'codex', model: 'gpt-any', cwd: w.root, ...options },
    { homeDir: w.home, env: { PATH: process.env.PATH }, stdin: Readable.from([task]), stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) },
      isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
      spawn: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
        queueMicrotask(() => { child.stdout.end('ok\n'); child.stderr.end(''); child.emit('close', 0, null); }); return child; }, ...deps });
  process.exitCode = saved;
  return { code, errors: errors.join(''), spawns, ledger: await rowsOf(launchLedgerPath(w.home, w.root)) };
}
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
  const ran = await exec(w, { role: 'Builder' }, { deps: { readTeamRoute: spyRoute(seen) } });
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
  const ran = await exec(w, { role: 'Builder', taskId: 'task-1', launchProtocol: V1 }, { deps: { readTeamRoute: spyRoute(seen) } });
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
  const ran = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Quality Lead', taskId: 'task-1', launchProtocol: V1 });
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
