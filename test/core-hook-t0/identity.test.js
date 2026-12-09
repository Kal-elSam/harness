// T0 item 4: how the canonical root, HARNESS_HOME, the worktree commondir and the project identity resolve, observed
// through the real core, plus an independent re-derivation that uses only node:fs, node:path and node:crypto.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { scratch, initRepo, addWorktree, symlink, runCore, coreEnv, KAIRO_BIN, CONTRACT } from './harness.js';
import { projectKeyForPath } from '../../src/global/next/project-key.js';
import { admissionContractPath } from '../../src/global/team/admission-contract.js';
import { guardActiveCheckouts } from './guard.js';

guardActiveCheckouts();

/** What a hook would have to reproduce: realpath, commondir of a linked worktree, lowercase, SHA-256, first 16 hex digits. */
function independentPath(harnessHome, cwdGitRoot) {
  const real = realpathSync(cwdGitRoot);
  let root = real;
  try {
    const gitFile = readFileSync(join(real, '.git'), 'utf8');
    const gitdir = resolve(real, /^gitdir:\s*(.+?)\s*$/m.exec(gitFile)[1]);
    root = dirname(resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()));
  } catch { /* a plain checkout has a .git directory: the root stays */ }
  const key = createHash('sha256').update(realpathSync(root).toLowerCase()).digest('hex').slice(0, 16);
  return { key, path: join(harnessHome, '.harness', 'sessions', key, 'admission-contract.json') };
}

const statusPath = (dirs, cwd, env = {}) => runCore(dirs, ['team', 'admission', 'status', '--json', '--cwd', cwd], { cwd: dirs.root, env }).json?.path;

test('the admission contract path is derived from HARNESS_HOME and the commondir-aware project key; symlinks and subdirectories collapse', async () => {
  const d = await scratch('identity');
  await initRepo(d.project);
  const linked = addWorktree(d.project, join(d.root, 'linked-wt'), 'branch-one');
  const sym = join(d.root, 'sym-to-project');
  await symlink(d.project, sym);
  await mkdir(join(d.project, 'sub'));
  const expected = admissionContractPath(d.harness, d.project);
  assert.equal(expected, join(d.harness, '.harness', 'sessions', projectKeyForPath(d.project), 'admission-contract.json'));
  for (const cwd of [d.project, sym, join(d.project, 'sub'), linked]) {
    assert.equal(statusPath(d, cwd), expected, `core path for ${cwd}`);
    assert.equal(independentPath(d.harness, cwd === join(d.project, 'sub') ? d.project : cwd).path, expected, `independent derivation for ${cwd}`);
  }
  // The linked worktree has a .git FILE and its own toplevel, yet shares the main checkout's identity through commondir.
  assert.match(readFileSync(join(linked, '.git'), 'utf8'), /^gitdir: .+\/\.git\/worktrees\//);
  assert.notEqual(realpathSync(linked), realpathSync(d.project));
  assert.equal(projectKeyForPath(linked), projectKeyForPath(d.project));
});

test('HARNESS_HOME decides the root; without it the core falls back to HOME; a different home yields a different path and key space', async () => {
  const d = await scratch('home');
  await initRepo(d.project);
  const withHarness = statusPath(d, d.project);
  assert.ok(withHarness.startsWith(`${d.harness}/.harness/sessions/`));
  // Child without HARNESS_HOME: the core uses the scratch HOME instead (src/global/paths.js resolveHomeDir).
  const env = { PATH: process.env.PATH, HOME: d.home, TMPDIR: d.tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const { spawnSync } = await import('node:child_process');
  const ran = spawnSync(process.execPath, [KAIRO_BIN, 'team', 'admission', 'status', '--json', '--cwd', d.project], { env, encoding: 'utf8', cwd: d.root });
  const viaHome = JSON.parse(ran.stdout).path;
  assert.equal(viaHome, withHarness.replace(d.harness, d.home));
  const other = await scratch('home-other');
  await initRepo(other.project);
  assert.notEqual(projectKeyForPath(other.project), projectKeyForPath(d.project), 'a different project root is a different key');
  assert.deepEqual(Object.keys(coreEnv(d)).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'HARNESS_HOME', 'HOME', 'PATH', 'TMPDIR']);
});

test('an approximation from cwd is unsafe: the linked worktree path, taken as a root, yields another key and another contract file', async () => {
  const d = await scratch('approx');
  await initRepo(d.project);
  const linked = addWorktree(d.project, join(d.root, 'wt'), 'b2');
  const naive = path => createHash('sha256').update(realpathSync(path).toLowerCase()).digest('hex').slice(0, 16);
  assert.notEqual(naive(linked), projectKeyForPath(linked), 'cwd approximation differs from the core key for a linked worktree');
  assert.equal(naive(d.project), projectKeyForPath(d.project), 'for the main checkout both agree');
  // And the contract written for the main checkout is the one a route from the linked worktree reads.
  await mkdir(dirname(admissionContractPath(d.harness, d.project)), { recursive: true });
  await writeFile(admissionContractPath(d.harness, d.project), JSON.stringify(CONTRACT));
  const status = runCore(d, ['team', 'admission', 'status', '--json', '--cwd', linked], { cwd: d.root }).json;
  assert.equal(status.state, 'active');
  const approx = join(d.harness, '.harness', 'sessions', naive(linked), 'admission-contract.json');
  assert.notEqual(approx, status.path);
});

test('a task registered in the main checkout is linked from a linked worktree (T1 U2: tasks and ledger share the commondir identity; T0 observed not_found here)', async () => {
  const d = await scratch('task-scope');
  await initRepo(d.project);
  const linked = addWorktree(d.project, join(d.root, 'wt'), 'b3');
  const taskDir = join(d.project, '.ai', 'tasks', 'task-1');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# T\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: await realpath(d.project), baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const main = runCore(d, ['team', 'task-state', '--task-id', 'task-1', '--cwd', d.project, '--json'], { cwd: d.root });
  const wt = runCore(d, ['team', 'task-state', '--task-id', 'task-1', '--cwd', linked, '--json'], { cwd: d.root });
  assert.equal(main.json.authorship.taskIdStatus, 'linked');
  assert.equal(wt.json.authorship.taskIdStatus, 'linked');
  assert.ok(!wt.json.reasons.includes('task_not_linked'));
});
