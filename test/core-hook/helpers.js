// Shared helpers for the T1 product tests. They reuse the T0 harness (scratch HOME and HARNESS_HOME outside the worktree,
// real core, never a model) instead of duplicating it. `matrixWorld` builds a real project in scratch with the product's own
// writers; the directive is always produced by the real core in a child process, never typed by hand.
import { mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scratch, initRepo, coreEnv, KAIRO_BIN } from '../core-hook-t0/harness.js';
export * from '../core-hook-t0/harness.js';

const src = path => import(new URL(`../../src/global/${path}`, import.meta.url).href);
export const V1 = 'kairo.launch-directive/v1';
const model = (adapterId, modelId, price, score = 90) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: 40, codingIndex: score, agenticIndex: score,
  priceInputPerMTok: price, priceOutputPerMTok: price, utility: 1 });
export const SOL = model('codex', 'sol', 3), LUNA = model('codex', 'luna', 1), SONNET = model('claude', 'sonnet', 3), HAIKU = model('claude', 'haiku', 1);
// The shared scorer derives Reviewer independence from the approved team, so a team that also seats a Builder qualifies one
// Reviewer provider only. Reviewer rows therefore use a Reviewer-only team (both providers qualify) and Builder rows a Builder-only team.
export const REVIEWER_TEAM = [['Reviewer', SONNET]];
export const BUILDER_TEAM = [['Builder', SOL]];
export const ACTIVE = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture',
  activation: { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };

/**
 * Register native agents in a world through the host's own discovery mechanism: one minimal file per name with a frontmatter `name` in the
 * world's scratch `<home>/.claude/agents` (the directory `readUserAgentNames` reads for `kairo team check-agent`). Only a scenario that
 * expects a launch of a `kairo-*` agent calls this; `matrixWorld` registers nothing, so a world without the call keeps the unregistered
 * denial. The scratch HOME is the only place written, never the real home.
 */
export async function registerAgents(dirs, names) {
  const agents = join(dirs.home, '.claude', 'agents');
  await mkdir(agents, { recursive: true });
  for (const name of [names].flat()) await writeFile(join(agents, `${name}.md`), `---\nname: ${name}\ndescription: Registered by the test world\n---\nFixture agent.\n`);
  return agents;
}

/**
 * Default team: a Reviewer on claude with both providers in its pool (both qualify). One Architect task,
 * `task-1`, registered in the project.
 */
export async function matrixWorld(label, { team, pools } = {}) {
  const dirs = await scratch(label);
  await initRepo(dirs.project);
  const { projectKeyForPath } = await src('next/project-key.js');
  const { writeProjectStrategy } = await src('team/project-strategy-store.js');
  const { admissionContractPath } = await src('team/admission-contract.js');
  const { launchLedgerPath, appendLaunchRecord, appendOutcomeRecord } = await src('team/launch-ledger.js');
  const projectTeam = team ?? REVIEWER_TEAM;
  const strategy = { status: 'active', approvedAt: '2026-10-22T10:00:00Z', profileFingerprint: 'fp',
    projectTeam: projectTeam.map(([role, m]) => ({ role, model: m, assignmentSource: 'recommended' })) };
  await writeProjectStrategy(dirs.harness, dirs.project, strategy);
  const sessions = join(dirs.harness, '.harness', 'sessions', projectKeyForPath(dirs.project));
  const cachePath = join(sessions, 'routing-input-cache.json');
  const poolOf = role => pools?.[role] ?? [SOL, SONNET];
  // Access policy: an absent Claude entry is no evidence, so the sandbox carries allowed entries written by the store's own writer.
  const { seedClaudeAccess, claudeAccessFor } = await import('../helpers/claude-access.js');
  const access = await seedClaudeAccess(dirs.harness, [SONNET.modelId, HAIKU.modelId, ...Object.keys(claudeAccessFor([projectTeam, pools]))]);
  const writeCache = async changes => writeFile(cachePath, JSON.stringify({ schema: 'kairo.routing-input-cache/v2', generatedAt: Date.now(), approvedAt: strategy.approvedAt,
    roles: Object.fromEntries(projectTeam.map(([role]) => [role, { pool: poolOf(role) }])), eligibility: { codex: { ok: true }, claude: { ok: true } }, modelEntitlement: access,
    providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } }, models: [SOL, LUNA, HAIKU, SONNET], registry: null, ...changes,
    // Explicit entries a test sets (denied, unverified) win; the seeded allowed entries fill in the rest. Claude models a test adds are seeded first.
    modelEntitlement: await (async () => {
      const added = Object.keys(claudeAccessFor(changes ?? {}));
      const seeded = added.length ? await seedClaudeAccess(dirs.harness, added) : { claude: {} };
      return { ...access, ...changes?.modelEntitlement, claude: { ...access.claude, ...seeded.claude, ...changes?.modelEntitlement?.claude } };
    })() }));
  await writeCache();
  const taskDir = id => join(dirs.project, '.ai', 'tasks', id);
  const registerTask = async (id = 'task-1') => {
    await mkdir(taskDir(id), { recursive: true });
    await writeFile(join(taskDir(id), 'task.md'), '# Task\n\nTask\n');
    await writeFile(join(taskDir(id), 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: id, projectRoot: dirs.project, baseHead: 'a'.repeat(40), state: 'draft',
      createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: `.ai/tasks/${id}/task.md`, plan: `.ai/tasks/${id}/plan.md` } }));
  };
  await registerTask();
  const contractPath = admissionContractPath(dirs.harness, dirs.project);
  const setContract = async value => { await mkdir(dirname(contractPath), { recursive: true }); await writeFile(contractPath, typeof value === 'string' ? value : JSON.stringify(value)); };
  await setContract(ACTIVE);
  const ledgerPath = launchLedgerPath(dirs.harness, dirs.project);
  let n = 0;
  const writer = async (adapterId, modelId, taskId = 'task-1') => {
    const row = { role: 'Builder', agent: 'Builder', adapterId, modelId, taskId, executionId: `exec-0000-${String(++n).padStart(6, '0')}` };
    await appendLaunchRecord(dirs.harness, dirs.project, row);
    await appendOutcomeRecord(dirs.harness, dirs.project, { ...row, status: 'completed' });
  };
  const exhaust = (adapterId, modelId) => appendOutcomeRecord(dirs.harness, dirs.project, { role: 'Builder', agent: 'team-builder', adapterId, modelId, status: 'exhausted', reason: 'usage limit' });
  /** A directory where the ledger file belongs: every read of it fails with a real EISDIR. */
  const breakLedger = async () => { await rm(ledgerPath, { force: true }); await mkdir(ledgerPath, { recursive: true }); };
  const breakTask = (id = 'task-1') => writeFile(join(taskDir(id), 'status.json'), '{not json');
  /** The real bin/kairo.js in a child process under the scratch environment. */
  const directive = (agent, facts, { offered = V1, host = 'claude-code', args = [] } = {}) => {
    const ran = spawnSync(process.execPath, [KAIRO_BIN, 'team', 'route', '--agent', agent, '--cwd', dirs.project, '--json', '--host', host,
      ...(offered === null ? [] : ['--launch-protocol', offered]), '--launch-facts', typeof facts === 'string' ? facts : JSON.stringify(facts), ...args],
    { cwd: dirs.project, env: coreEnv(dirs), encoding: 'utf8', timeout: 60000 });
    let json = null;
    try { json = JSON.parse(ran.stdout.trim().split('\n').at(-1)); } catch { /* not JSON */ }
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, json };
  };
  const projectKey = projectKeyForPath(dirs.project);
  /** Opt-in: register native agents (see `registerAgents`); a world never has any by default. */
  const registerNativeAgents = names => registerAgents(dirs, names);
  return { projectKey, dirs, sessions, cachePath, access, writeCache, registerTask, setContract, contractPath, writer, exhaust, breakLedger, breakTask, ledgerPath, directive, registerAgents: registerNativeAgents };
}


// ---- The real-flow fixture (MA30-A): a seat built the way a user builds it, with the product's own operations and no hand-written seat or route ----
// A home with no evaluation data and models with verified access; the analysis result, `assign --yes`, `approve --yes` and the real routing refresh
// that writes the routing input cache. Nothing here sets evidenceStatus, a capability label or a route field by hand.
export async function realFlowWorld(t, { assignments = [['Technical Lead', 'cx-lead'], ['Quality Lead', 'cl-review']], contract = true } = {}) {
  const { harness } = await import('../helpers/setup-harness.js');
  const { createCapabilityRegistry } = await import('../../src/global/intelligence/model-capability-registry.js');
  const { runTeamCli } = await import('../../src/global/team/team-cli.js');
  const { readProjectStrategy: readStrategy } = await import('../../src/global/team/project-strategy-store.js');
  const unscored = (adapterId, modelId, entitlement = 'not_applicable') => ({ adapterId, modelId, displayName: modelId, candidateKey: `${adapterId}::${modelId}`, accessMode: 'automatic', evidenceStatus: 'unscored', entitlement, lifecycle: 'current' });
  const ROLES = ['Technical Lead', 'Quality Lead'];
  const PROFILE = { projectName: 'repo', stack: ['Node.js'], architecture: { pattern: 'x' }, quality: { buildCommand: null, testCommand: null, lintCommand: null, typeCheckCommand: null },
    hotspots: [], workflowCapabilities: [], risks: [], fingerprint: 'fp-1', roleRequirements: [...ROLES, 'Explorer', 'Documenter'].map(role => ({ role, capabilities: ['reasoning'], reason: '' })) };
  const ANALYSIS = JSON.stringify({ architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
    recommendedRoleNeeds: ROLES.map(role => ({ role, capabilities: ['reasoning'], reason: 'needs a lead', evidence: ['src/app.js'] })), uncertainties: [], evidenceReferences: ['src/app.js'] });
  const models = [unscored('codex', 'cx-lead'), unscored('codex', 'cx-test'), unscored('claude', 'cl-review', 'allowed'), unscored('claude', 'claude-haiku-5-5', 'allowed'), unscored('claude', 'claude-sonnet-5-5', 'allowed')];
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {}, computeProjectProfile: async () => PROFILE,
    createBootstrapAnalyzerAdapter: () => ({ checkEligibility: async () => ({ eligible: true, isolation: 'verified' }), analyze: async () => ({ status: 'answered', answer: ANALYSIS }) }) } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  // Access policy: an absent Claude entry is no evidence, so the sandbox carries allowed entries written by the store's own writer.
  const { seedClaudeAccess } = await import('../helpers/claude-access.js');
  const access = await seedClaudeAccess(h.home, models.filter(m => m.adapterId === 'claude' && m.entitlement === 'allowed').map(m => m.modelId));
  Object.assign(h.modelIntelligence, { scoredAll: [], manualSelectionScoredPool: [], unscoredModels: models, eligibility: { codex: { ok: true }, claude: { ok: true } },
    registry: createCapabilityRegistry(), claudeEntitlement: access.claude });
  const plan = await h.ops.planSetup({ action: 'run_analysis', analyzerKey: 'codex::cx-lead' });
  await h.ops.runAnalysis({ confirmationTarget: plan.confirmationTarget });
  const run = async (teamAction, extra = {}) => runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, env: {}, getService: () => h.service, log: () => {} });
  const savedExit = process.exitCode;
  for (const [role, model] of assignments) await run('assign', { role, model, yes: true });
  await run('approve', { yes: true });
  process.exitCode = savedExit;
  // The harness replaces the service snapshot (no provider probes), so the cache is written by the same function the real snapshot writes it with,
  // from the same intelligence the harness holds: no scored model, the unscored identities, and the approved team.
  const { routingCacheInputs } = await import('../../src/global/team/service.js');
  const { writeRoutingInputCache } = await import('../../src/global/team/routing-input-cache.js');
  const { createPersistentRoleAptitudeEvidenceStore } = await import('../../src/global/intelligence/role-aptitude-evidence.js');
  const { loadProjectRoleCatalog } = await import('../../src/global/intelligence/role-catalog.js');
  // The real routing refresh: also run again by a test after the evidence changes, as the product does after a probe.
  const refreshRouting = async () => {
    const approved = await readStrategy(h.home, h.root);
    return writeRoutingInputCache(h.home, h.root, routingCacheInputs({ strategy: approved, teamSelectionPool: h.modelIntelligence.manualSelectionScoredPool, eligibility: h.modelIntelligence.eligibility,
      registry: h.modelIntelligence.registry, ownedEvidenceStore: await createPersistentRoleAptitudeEvidenceStore({ homeDir: h.home }), accountKey: 'default', roleCatalog: loadProjectRoleCatalog({ projectRoot: h.root }),
      modelEntitlement: access, providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } }, scoredAll: h.modelIntelligence.scoredAll, unscoredModels: h.modelIntelligence.unscoredModels, now: Date.now() }));
  };
  const routing = await refreshRouting();
  const { admissionContractPath } = await import('../../src/global/team/admission-contract.js');
  const { launchLedgerPath, appendLaunchRecord } = await import('../../src/global/team/launch-ledger.js');
  const { readTeamRoute } = await import('../../src/global/team/routing-input-cache.js');
  if (contract) { const path = admissionContractPath(h.home, h.root); await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(ACTIVE)); }
  const taskDir = join(h.root, '.ai', 'tasks', 'task-1');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: h.root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  let n = 0;
  const { appendOutcomeRecord } = await import('../../src/global/team/launch-ledger.js');
  // The shape the live runner and the core child processes expect (HOME, HARNESS_HOME, TMPDIR, project): the harness home serves as both homes.
  const { tmpdir } = await import('node:os');
  const tmp = join(h.home, 'tmp'); await mkdir(tmp, { recursive: true });
  const dirs = { root: await realpath(tmpdir()), home: h.home, harness: h.home, tmp, project: h.root };
  return { h, dirs, routing, refreshRouting, models, unscored, strategy: () => readStrategy(h.home, h.root), ledgerPath: launchLedgerPath(h.home, h.root),
    route: role => readTeamRoute({ role, cwd: h.root, homeDir: h.home, admissionContract: 1 }),
    /** Another provider wrote for task-1 (a Builder launch row), as in matrixWorld. */
    writer: async (adapterId, modelId) => { const row = { role: 'Builder', agent: 'Builder', adapterId, modelId, taskId: 'task-1', executionId: `exec-0000-${String(++n).padStart(6, '0')}` };
      await appendLaunchRecord(h.home, h.root, row); await appendOutcomeRecord(h.home, h.root, { ...row, status: 'completed' }); },
    /** The core's decision for one launch, exactly as `kairo team route --launch-protocol` answers it. */
    decide: (agent, facts = {}) => readTeamRoute({ agent, cwd: h.root, homeDir: h.home, launchProtocol: V1, launchFacts: JSON.stringify({ originalProvider: 'codex', task: { id: 'task-1' }, ...facts }) }) };
}
