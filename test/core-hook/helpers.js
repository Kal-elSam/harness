// Shared helpers for the T1 product tests. They reuse the T0 harness (scratch HOME and HARNESS_HOME outside the worktree,
// real core, never a model) instead of duplicating it. `matrixWorld` builds a real project in scratch with the product's own
// writers; the directive is always produced by the real core in a child process, never typed by hand.
import { mkdir, writeFile, rm } from 'node:fs/promises';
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
  const writeCache = changes => writeFile(cachePath, JSON.stringify({ schema: 'kairo.routing-input-cache/v2', generatedAt: Date.now(), approvedAt: strategy.approvedAt,
    roles: Object.fromEntries(projectTeam.map(([role]) => [role, { pool: poolOf(role) }])), eligibility: { codex: { ok: true }, claude: { ok: true } }, modelEntitlement: {},
    providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } }, models: [SOL, LUNA, HAIKU, SONNET], registry: null, ...changes }));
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
  return { projectKey, dirs, sessions, cachePath, writeCache, registerTask, setContract, contractPath, writer, exhaust, breakLedger, breakTask, ledgerPath, directive };
}
