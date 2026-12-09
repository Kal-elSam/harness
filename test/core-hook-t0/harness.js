// T0 experimental harness (S111 section 4). It spawns the REAL core (bin/kairo.js of this worktree) as a child process,
// always under a fresh scratch HOME, HARNESS_HOME and TMPDIR outside the worktree, and captures stdout, stderr and the
// exit code. It never calls a model and never touches an active checkout. Every scratch directory it creates is removed
// again: by cleanupScratch() (called from the guard's after hook) and, as the failure-proof net, by a process exit hook, so
// a failing or crashing test case leaves nothing behind. The paths stay listed in scratchPaths for the report.
import { mkdtemp, mkdir, writeFile, realpath, symlink } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';

export const WORKTREE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const KAIRO_BIN = join(WORKTREE, 'bin', 'kairo.js');

// Checkouts that must stay byte-unchanged. Only the ones named in T0_ACTIVE_CHECKOUTS (colon separated) are snapshotted: the
// suite never reads a real checkout outside this worktree unless the caller names it explicitly. Unset means none; writes outside
// the scratch directories are what scripts/test-sandboxed.sh denies.
export const ACTIVE_CHECKOUTS = (process.env.T0_ACTIVE_CHECKOUTS?.split(':').filter(Boolean) ?? []).filter(path => existsSync(path));

export const scratchPaths = [];

const liveScratch = new Set();
/** Remove every scratch root created so far that still exists. Safe to call twice. Never throws. */
export function cleanupScratch() {
  for (const root of liveScratch) { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } }
  liveScratch.clear();
}
// The net for a failing case: node:test runs every file in its own process and that process always reaches 'exit'.
process.on('exit', cleanupScratch);

/** A fresh scratch root outside the worktree. Removed by cleanupScratch() and at process exit. */
export async function scratch(label) {
  const root = await realpath(await mkdtemp(join(tmpdir(), `core-hook-t0-${label}-`)));
  liveScratch.add(root);
  scratchPaths.push(root);
  if (root.startsWith(WORKTREE)) throw new Error(`scratch must live outside the worktree: ${root}`);
  const dirs = { root, home: join(root, 'home'), harness: join(root, 'harness-home'), tmp: join(root, 'tmp'), project: join(root, 'project') };
  for (const key of ['home', 'harness', 'tmp']) await mkdir(dirs[key]);
  return dirs;
}

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t0', '-c', 'user.email=t0@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim();

/** A git repository with one commit. */
export async function initRepo(path) {
  await mkdir(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  await writeFile(join(path, 'README.md'), '# fixture\n');
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'init');
  return path;
}
export const addWorktree = (repo, path, branch) => { git(repo, 'worktree', 'add', '-q', '-b', branch, path); return path; };
export { symlink };

/** The environment of a core child: nothing from the real HOME, no host marker, no model credentials. */
export function coreEnv(dirs, extra = {}) {
  return { PATH: process.env.PATH, HOME: dirs.home, HARNESS_HOME: dirs.harness, TMPDIR: dirs.tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', ...extra };
}

/** Spawn the real core. Captures stdout, stderr, exit code and signal; never throws. */
export function runCore(dirs, argv, { cwd, env = {}, input } = {}) {
  const ran = spawnSync(process.execPath, [KAIRO_BIN, ...argv], { cwd: cwd ?? dirs.project, env: coreEnv(dirs, env), encoding: 'utf8', input, timeout: 60000 });
  const lastJson = () => { try { return JSON.parse(ran.stdout.trim().split('\n').at(-1)); } catch { return null; } };
  return { argv, status: ran.status, signal: ran.signal, stdout: ran.stdout, stderr: ran.stderr, json: lastJson() };
}

/** status, HEAD and a content hash of tracked changes plus untracked files, read-only. */
export function checkoutState(path) {
  const run = (...args) => execFileSync('git', args, { cwd: path, encoding: 'buffer', maxBuffer: 1 << 28, env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: '0' } });
  const porcelain = run('--no-optional-locks', 'status', '--porcelain').toString('utf8');
  const head = run('rev-parse', 'HEAD').toString('utf8').trim();
  const hash = createHash('sha256').update(run('--no-optional-locks', 'diff', 'HEAD', '--binary'));
  for (const file of run('ls-files', '-o', '--exclude-standard', '-z').toString('utf8').split('\0').filter(Boolean).sort()) {
    hash.update(file);
    try { hash.update(readFileSync(join(path, file))); } catch { hash.update('unreadable'); }
  }
  return { porcelain, head, contentHash: hash.digest('hex'), porcelainLines: porcelain.split('\n').filter(Boolean).length };
}
export const snapshotActive = () => Object.fromEntries(ACTIVE_CHECKOUTS.map(path => [path, checkoutState(path)]));

// ---- Fixture project: team, routing cache, Architect task, launch ledger. Product writers are called with the scratch
// ---- home passed explicitly, so every write lands in scratch.
export const CODEX = { adapterId: 'codex', modelId: 'gpt-a', accessMode: 'automatic', utility: 2 };
export const CLAUDE = { adapterId: 'claude', modelId: 'son-a', accessMode: 'automatic', utility: 1 };
export const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };

const src = path => import(new URL(`../../src/global/${path}`, import.meta.url).href);

/** A project whose approved team is Builder on codex and Reviewer on claude, with a fresh routing cache. */
export async function world(label, { team, pools, taskId = 'task-1' } = {}) {
  const dirs = await scratch(label);
  await initRepo(dirs.project);
  const { projectKeyForPath } = await src('next/project-key.js');
  const { writeProjectStrategy } = await src('team/project-strategy-store.js');
  const { admissionContractPath } = await src('team/admission-contract.js');
  const projectTeam = team ?? [['Builder', CODEX], ['Reviewer', CLAUDE]];
  const strategy = { status: 'active', approvedAt: '2026-10-22T10:00:00Z', profileFingerprint: 'fp',
    projectTeam: projectTeam.map(([role, model]) => ({ role, model, assignmentSource: 'recommended' })) };
  await writeProjectStrategy(dirs.harness, dirs.project, strategy);
  const sessions = join(dirs.harness, '.harness', 'sessions', projectKeyForPath(dirs.project));
  const cacheOf = (changes = {}) => ({ schema: 'kairo.routing-input-cache/v2', generatedAt: Date.now(), approvedAt: strategy.approvedAt,
    roles: Object.fromEntries(projectTeam.map(([role]) => [role, { pool: pools?.[role] ?? [CODEX, CLAUDE] }])),
    eligibility: { codex: { ok: true }, claude: { ok: true } }, modelEntitlement: {},
    providerCapacity: { codex: { quotaRemainingPercent: 50 }, claude: { quotaRemainingPercent: 50 } }, models: [CODEX, CLAUDE], registry: null, ...changes });
  const writeCache = async changes => writeFile(join(sessions, 'routing-input-cache.json'), JSON.stringify(cacheOf(changes)));
  await writeCache();
  const taskDir = join(dirs.project, '.ai', 'tasks', taskId);
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: dirs.project, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
  const contractPath = admissionContractPath(dirs.harness, dirs.project);
  const setContract = async value => { await mkdir(dirname(contractPath), { recursive: true }); await writeFile(contractPath, typeof value === 'string' ? value : JSON.stringify(value)); };
  /** Writers recorded in the real launch ledger format, through the product's own appender and the scratch home. */
  const recordWriter = async (adapterId, modelId, n) => {
    const { appendLaunchRecord, appendOutcomeRecord } = await src('team/launch-ledger.js');
    const row = { role: 'Builder', agent: 'Builder', adapterId, modelId, taskId, executionId: `exec-0000-${String(n).padStart(6, '0')}` };
    await appendLaunchRecord(dirs.harness, dirs.project, row);
    await appendOutcomeRecord(dirs.harness, dirs.project, { ...row, status: 'completed' });
  };
  // The literal route argv the hook 0.9.0 emits, with the task and the capability when asked.
  const hookRoute = (agent, { task = false } = {}) => runCore(dirs, ['team', 'route', '--agent', agent, '--cwd', dirs.project, '--json', '--host', 'claude-code',
    ...(task ? [`--task-id=${taskId}`, '--admission-contract', '1'] : [])]);
  const roleRoute = (role, { task = false } = {}) => runCore(dirs, ['team', 'route', '--role', role, '--cwd', dirs.project, '--json', '--host', 'claude-code',
    ...(task ? [`--task-id=${taskId}`, '--admission-contract', '1'] : [])]);
  return { dirs, sessions, setContract, contractPath, recordWriter, hookRoute, roleRoute, writeCache, taskId };
}
