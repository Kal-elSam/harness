// B4: a standard seat keeps its qualification from the real formation through approval, the routing cache, cached routing and the
// launch decision to a recorded ledger row. State is the one a user has with no evaluation data: models with verified access, no
// scored model. Nothing is written by hand: no seat, no route, no evidence status. No model is called, nothing is networked.
import { containmentFake } from './helpers/containment-fake.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, mkdir, writeFile, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { EventEmitter } from 'node:events';
import { harness } from './helpers/setup-harness.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { readProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { routingCacheInputs } from '../src/global/team/service.js';
import { writeRoutingInputCache, readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { createPersistentRoleAptitudeEvidenceStore } from '../src/global/intelligence/role-aptitude-evidence.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { launchLedgerPath, appendLaunchRecord, appendOutcomeRecord } from '../src/global/team/launch-ledger.js';
import { handedExec } from './core-hook/handover.js';
import { shippedStandardTeam } from '../src/global/intelligence/standard-team.js';

const V1 = 'kairo.launch-directive/v1';
const ACTIVE = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture',
  activation: { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };
const unscored = (adapterId, modelId, entitlement = 'not_applicable') => ({ adapterId, modelId, displayName: modelId, candidateKey: `${adapterId}::${modelId}`, accessMode: 'automatic', evidenceStatus: 'unscored', entitlement, lifecycle: 'current' });
const ROLES = ['Quality Lead', 'Technical Lead'];
const PROFILE = { projectName: 'repo', stack: ['Node.js'], architecture: { pattern: 'x' }, quality: { buildCommand: null, testCommand: null, lintCommand: null, typeCheckCommand: null },
  hotspots: [], workflowCapabilities: [], risks: [], fingerprint: 'fp-1', roleRequirements: [...ROLES, 'Explorer'].map(role => ({ role, capabilities: ['reasoning'], reason: '' })) };
const ANALYSIS = JSON.stringify({ architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
  recommendedRoleNeeds: ROLES.map(role => ({ role, capabilities: ['reasoning'], reason: 'needs a lead', evidence: ['src/app.js'] })), uncertainties: [], evidenceReferences: ['src/app.js'] });
const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));

async function world(t) {
  const models = [unscored('codex', 'cx-lead'), unscored('codex', 'cx-test'), unscored('claude', 'claude-haiku-5-5', 'allowed'), unscored('claude', 'claude-sonnet-5-5', 'allowed')];
  // Access policy: an absent Claude entry is no evidence, so each Claude model marked allowed carries a confirmed entry.
  const claudeAccess = Object.fromEntries(models.filter(m => m.adapterId === 'claude' && m.entitlement === 'allowed').map(m => [m.modelId, { status: 'allowed', reason: null }]));
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {}, computeProjectProfile: async () => PROFILE,
    createBootstrapAnalyzerAdapter: () => ({ checkEligibility: async () => ({ eligible: true, isolation: 'verified' }), analyze: async () => ({ status: 'answered', answer: ANALYSIS }) }) } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  // The harness replaces the service snapshot: the formation reads the selection pool from scoredAll, so the unscored identities are in it.
  Object.assign(h.modelIntelligence, { scoredAll: models, manualSelectionScoredPool: models, unscoredModels: models, eligibility: { codex: { ok: true }, claude: { ok: true } },
    registry: createCapabilityRegistry(), claudeEntitlement: claudeAccess });
  const plan = await h.ops.planSetup({ action: 'run_analysis', analyzerKey: 'codex::cx-lead' });
  await h.ops.runAnalysis({ confirmationTarget: plan.confirmationTarget });
  const run = async (teamAction, extra = {}) => { const saved = process.exitCode; process.exitCode = 0;
    try { const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, env: {}, getService: () => h.service, log: () => {} }); return { result, exitCode: process.exitCode }; }
    finally { process.exitCode = saved; } };
  const formed = await readProjectStrategy(h.home, h.root);
  const approved = await run('approve', { yes: true, json: true });
  const refreshRouting = async () => writeRoutingInputCache(h.home, h.root, routingCacheInputs({ strategy: await readProjectStrategy(h.home, h.root), teamSelectionPool: h.modelIntelligence.scoredAll,
    eligibility: h.modelIntelligence.eligibility, registry: h.modelIntelligence.registry, ownedEvidenceStore: await createPersistentRoleAptitudeEvidenceStore({ homeDir: h.home }), accountKey: 'default',
    roleCatalog: loadProjectRoleCatalog({ projectRoot: h.root }), modelEntitlement: { claude: claudeAccess }, providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } },
    scoredAll: [], unscoredModels: h.modelIntelligence.unscoredModels, now: Date.now() }));
  await refreshRouting();
  const contract = admissionContractPath(h.home, h.root);
  await mkdir(dirname(contract), { recursive: true });
  await writeFile(contract, JSON.stringify(ACTIVE));
  const taskDir = join(h.root, '.ai', 'tasks', 'task-1');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: h.root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const row = { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'cx-lead', taskId: 'task-1', executionId: 'exec-0000-000001' };
  await appendLaunchRecord(h.home, h.root, row);
  await appendOutcomeRecord(h.home, h.root, { ...row, status: 'completed' });
  return { h, formed, approved, ledgerPath: launchLedgerPath(h.home, h.root), strategy: () => readProjectStrategy(h.home, h.root),
    route: role => readTeamRoute({ role, cwd: h.root, homeDir: h.home, admissionContract: 1 }),
    decide: (agent, facts = {}) => readTeamRoute({ agent, cwd: h.root, homeDir: h.home, launchProtocol: V1, launchFacts: JSON.stringify({ originalProvider: 'claude', task: { id: 'task-1' }, ...facts }) }) };
}

test('B4 a standard seat formed from unscored models is approved, routed, admitted by the launch decision and recorded in the ledger', async t => {
  const w = await world(t);
  const seat = w.formed.projectTeam.find(entry => entry.role === 'Quality Lead');
  assert.equal(seat.model.modelId, 'claude-haiku-5-5', JSON.stringify(w.formed.projectTeam.map(entry => [entry.role, entry.model?.modelId])));
  assert.equal(seat.standard.version, shippedStandardTeam().version);
  assert.equal(w.approved.exitCode, 0, JSON.stringify(w.approved.result).slice(0, 600));
  const active = await w.strategy();
  assert.equal(active.status, 'active');
  assert.equal(active.projectTeam.some(entry => entry.overrideEvidence?.capabilityAcknowledged === true), false, 'no seat-specific acknowledgement');
  const route = await w.route('Quality Lead');
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'claude-haiku-5-5');
  const decision = await w.decide('kairo-quality-lead', { model: 'claude-haiku-5-5' });
  assert.notEqual(decision.row, 'P6', JSON.stringify(decision).slice(0, 400));
  assert.equal(decision.row, 'P12', JSON.stringify(decision).slice(0, 400));
  // A real team exec of the linked review records the launch, through the real attempt protocol (the core decides the attempt, exec runs it by its digest).
  const spawns = [];
  const errors = [];
  const code = await handedExec({ provider: 'claude', model: 'claude-haiku-5-5', role: 'Quality Lead', cwd: w.h.root }, { homeDir: w.h.home, readTeamRoute, env: { PATH: process.env.PATH },
    isModelExecutable: async () => true, containmentDeps: containmentFake(), stdin: [Buffer.from('Review it.\nKairo-Task-Id: task-1\n')], stderr: { write: text => errors.push(String(text)) }, stdout: { write() {} },
    spawn: command => { spawns.push(command); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); setImmediate(() => child.emit('close', 0, null)); return child; } });
  assert.equal(code, 0, errors.join(''));
  assert.equal(spawns.length, 1);
  const ledger = (await rowsOf(w.ledgerPath)).filter(row => row.source === 'launch' && row.modelId === 'claude-haiku-5-5');
  assert.equal(ledger.length, 1, 'a ledger row is admitted and recorded');
});

test('B4 negative: an unscored model that is not a standard seat is still unrepresentable for a linked review', async t => {
  const w = await world(t);
  const decision = await w.decide('kairo-quality-lead', { model: 'claude-sonnet-5-5' });
  assert.equal(decision.row, 'P6', JSON.stringify(decision).slice(0, 400));
  const seat = (await w.strategy()).projectTeam.find(entry => entry.role === 'Quality Lead');
  assert.notEqual(seat.model.modelId, 'claude-sonnet-5-5');
});
