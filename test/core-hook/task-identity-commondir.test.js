// U2 (S112 2B): Architect task identity and ledger evidence resolve through one canonical project, the shared identity
// derived from the real git commondir. Public interface only: the real core (bin/kairo.js) in an isolated scratch HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { scratch, initRepo, addWorktree, runCore } from './helpers.js';

const open = (dirs, cwd, title = 'identity probe') => {
  const run = runCore(dirs, ['team', 'task', 'open', '--title', title, '--json', '--cwd', cwd]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run.json.taskId;
};
const stateOf = (dirs, cwd, taskId) => {
  const run = runCore(dirs, ['team', 'task-state', '--task-id', taskId, '--json', '--cwd', cwd]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run.json;
};

test('correlation: a task opened in the main checkout is linked from a linked worktree of the same repository', async () => {
  const dirs = await scratch('u2-corr');
  await initRepo(dirs.project);
  const wt = addWorktree(dirs.project, join(dirs.root, 'wt'), 'feature');
  const taskId = open(dirs, dirs.project);
  assert.equal(stateOf(dirs, dirs.project, taskId).authorship.taskIdStatus, 'linked');
  const seen = stateOf(dirs, wt, taskId);
  assert.equal(seen.authorship.taskIdStatus, 'linked');
  assert.ok(!seen.reasons.includes('task_not_linked'), JSON.stringify(seen.reasons));
});

test('correlation: a task opened from a linked worktree is linked from the main checkout and from a second worktree', async () => {
  const dirs = await scratch('u2-corr2');
  await initRepo(dirs.project);
  const a = addWorktree(dirs.project, join(dirs.root, 'wt-a'), 'fa');
  const b = addWorktree(dirs.project, join(dirs.root, 'wt-b'), 'fb');
  const taskId = open(dirs, a);
  for (const cwd of [dirs.project, a, b]) assert.equal(stateOf(dirs, cwd, taskId).authorship.taskIdStatus, 'linked', cwd);
});

test('correlation: a symlinked path to a linked worktree resolves the same task', async () => {
  const dirs = await scratch('u2-sym');
  await initRepo(dirs.project);
  const wt = addWorktree(dirs.project, join(dirs.root, 'wt'), 'feature');
  const taskId = open(dirs, dirs.project);
  const link = join(dirs.root, 'wt-link');
  await symlink(wt, link);
  assert.equal(stateOf(dirs, link, taskId).authorship.taskIdStatus, 'linked');
});

test('isolation: a task of one repository is never visible from a different repository or its worktrees', async () => {
  const dirs = await scratch('u2-iso');
  await initRepo(dirs.project);
  const other = await initRepo(join(dirs.root, 'other'));
  const otherWt = addWorktree(other, join(dirs.root, 'other-wt'), 'feature');
  const taskId = open(dirs, dirs.project);
  for (const cwd of [other, otherWt]) {
    const seen = stateOf(dirs, cwd, taskId);
    assert.equal(seen.authorship.taskIdStatus, 'not_found', cwd);
    assert.ok(seen.reasons.includes('task_not_linked'));
  }
});

test('legacy read compatibility: a record that lives only in a linked worktree stays readable there and is never merged into the canonical project', async () => {
  const dirs = await scratch('u2-legacy');
  await initRepo(dirs.project);
  const wt = await realpath(addWorktree(dirs.project, join(dirs.root, 'wt'), 'feature'));
  const taskId = 'legacy-worktree-task';
  const taskDir = join(wt, '.ai', 'tasks', taskId);
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nlegacy\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: wt, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
  assert.equal(stateOf(dirs, wt, taskId).authorship.taskIdStatus, 'linked', 'old per-toplevel record is still read from its own worktree');
  assert.equal(stateOf(dirs, dirs.project, taskId).authorship.taskIdStatus, 'not_found', 'no silent merge into the main checkout');
});

test('legacy read compatibility: the canonical record wins over a same-id record in the worktree, with no merge', async () => {
  const dirs = await scratch('u2-legacy2');
  await initRepo(dirs.project);
  const wt = await realpath(addWorktree(dirs.project, join(dirs.root, 'wt'), 'feature'));
  const taskId = open(dirs, dirs.project);
  const taskDir = join(wt, '.ai', 'tasks', taskId);
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nbroken\n');
  await writeFile(join(taskDir, 'status.json'), '{not json');
  assert.equal(stateOf(dirs, wt, taskId).authorship.taskIdStatus, 'linked', 'a corrupt shadow record cannot override the canonical record');
});

test('derivation: the canonical task root has the same project key as the linked worktree (ledger and task share one project)', async () => {
  const dirs = await scratch('u2-key');
  await initRepo(dirs.project);
  const wt = addWorktree(dirs.project, join(dirs.root, 'wt'), 'feature');
  const { projectKeyForPath } = await import(new URL('../../src/global/next/project-key.js', import.meta.url).href);
  const { canonicalTaskRoot } = await import(new URL('../../src/global/architect/architect-store.js', import.meta.url).href);
  assert.equal(await canonicalTaskRoot(wt), await realpath(dirs.project));
  assert.equal(await canonicalTaskRoot(dirs.project), await realpath(dirs.project));
  assert.equal(projectKeyForPath(await canonicalTaskRoot(wt)), projectKeyForPath(wt));
});
