import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeMemoryDir, claudeMemoryPathPermits, claudeProjectDirName } from '../src/global/team/orchestrator-writes.js';

// Claude Code's own auto-memory (`<config dir>/projects/<cwd with every non-alphanumeric character as "-">/memory/`) is the one place the
// main session may write itself. The hook (hooks/register.ts) carries the same rule; both run the same fixtures.
const HOME = '/home/u';

test('the project directory name replaces every non-alphanumeric character with a dash, as Claude Code names its project directories', () => {
  assert.equal(claudeProjectDirName('/Users/kal-el/Desktop/agentic-harness'), '-Users-kal-el-Desktop-agentic-harness');
  assert.equal(claudeProjectDirName('/Users/kal-el/.config/rex'), '-Users-kal-el--config-rex');
  assert.equal(claudeProjectDirName('/private/var/folders/31/6ktd_ddd0/T/x'), '-private-var-folders-31-6ktd-ddd0-T-x');
});

test('the memory directory follows CLAUDE_CONFIG_DIR, else HOME/.claude, and needs absolute paths', () => {
  assert.equal(claudeMemoryDir({ cwd: '/a/b', home: HOME }), '/home/u/.claude/projects/-a-b/memory');
  assert.equal(claudeMemoryDir({ cwd: '/a/b', home: HOME, configDir: '/cfg/claude' }), '/cfg/claude/projects/-a-b/memory');
  assert.equal(claudeMemoryDir({ cwd: 'a/b', home: HOME }), null);
  assert.equal(claudeMemoryDir({ cwd: '/a/b', home: undefined }), null);
  assert.equal(claudeMemoryDir({ cwd: '/a/b', configDir: 'relative' }), null);
});

test('the core answers every shared hook fixture the way the hook does', async () => {
  const source = await readFile(new URL('../integrations/claude-code/kairo-router/hooks/register.test.ts', import.meta.url), 'utf8');
  const fixtures = JSON.parse(source.match(/\/\* memory-write-fixtures:start \*\/([\s\S]*?)\/\* memory-write-fixtures:end \*\//)[1]);
  assert.ok(fixtures.length >= 10);
  for (const row of fixtures) {
    const permitted = await claudeMemoryPathPermits({ cwd: row.cwd, file: row.file, configDir: row.configDir, home: HOME }, { realpath: async (path) => path, lstat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } });
    assert.equal(permitted, row.allowed, row.label);
  }
});

test('real symbolic links never carry a write out of the memory directory', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-memory-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'work', 'proj');
  const config = join(base, 'claude');
  const memory = claudeMemoryDir({ cwd, configDir: config });
  await mkdir(cwd, { recursive: true });
  await mkdir(join(memory, 'sub'), { recursive: true });
  await mkdir(join(base, 'outside'), { recursive: true });
  await symlink(join(config, 'settings.json'), join(memory, 'escape.md'));
  await symlink(join(base, 'outside'), join(memory, 'dir'));
  const permits = (file) => claudeMemoryPathPermits({ cwd, file, configDir: config });

  assert.equal(await permits(join(memory, 'MEMORY.md')), true);
  // B2: the memory is flat; a subdirectory is never writable.
  assert.equal(await permits(join(memory, 'sub', 'new.md')), false);
  assert.equal(await permits(join(memory, 'escape.md')), false);
  assert.equal(await permits(join(memory, 'dir', 'a.md')), false);
  // Spelled by hand: path.join would collapse the `..` before the guard sees it.
  assert.equal(await permits(`${memory}/dir/../x.md`), false);
  assert.equal(await permits(`${memory}/../settings.json`), false);
  assert.equal(await permits(`${memory}-evil/a.md`), false);
  assert.equal(await permits(memory), false);
});

test('only a regular, singly linked file directly in memory passes; links, hard links and special files are refused (B2)', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-memory-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'proj');
  const config = join(base, 'claude');
  const memory = claudeMemoryDir({ cwd, configDir: config });
  await mkdir(cwd, { recursive: true });
  await mkdir(join(memory, 'sub'), { recursive: true });
  await writeFile(join(memory, 'x.md'), 'x');
  await writeFile(join(base, 'outside.md'), 'o');
  await link(join(base, 'outside.md'), join(memory, 'hard.md'));
  await symlink(join(memory, 'x.md'), join(memory, 'soft.md'));
  const permits = (file) => claudeMemoryPathPermits({ cwd, file, configDir: config });

  assert.equal(await permits(join(memory, 'x.md')), true);
  assert.equal(await permits(join(memory, 'new.md')), true);
  assert.equal(await permits(join(memory, 'sub', 'x.md')), false);
  assert.equal(await permits(join(memory, 'sub')), false);
  assert.equal(await permits(join(memory, 'soft.md')), false);
  assert.equal(await permits(join(memory, 'hard.md')), false);

  // The memory directory and the project directory must be real directories.
  const other = join(base, 'proj2');
  const otherMemory = claudeMemoryDir({ cwd: other, configDir: config });
  await mkdir(other, { recursive: true });
  await mkdir(join(base, 'real-memory'), { recursive: true });
  await mkdir(join(otherMemory, '..'), { recursive: true });
  await symlink(join(base, 'real-memory'), otherMemory);
  assert.equal(await claudeMemoryPathPermits({ cwd: other, file: join(otherMemory, 'x.md'), configDir: config }), false);
  const third = join(base, 'proj3');
  const thirdProject = join(config, 'projects', claudeProjectDirName(third));
  await mkdir(third, { recursive: true });
  await mkdir(join(base, 'real-project', 'memory'), { recursive: true });
  await symlink(join(base, 'real-project'), thirdProject);
  assert.equal(await claudeMemoryPathPermits({ cwd: third, file: join(thirdProject, 'memory', 'x.md'), configDir: config }), false);
});

test('a backslash, NUL or control character in the path is refused whatever it resolves to (B1)', async () => {
  const cwd = '/Users/kal-el/Desktop/agentic-harness';
  const memory = claudeMemoryDir({ cwd, home: HOME });
  const deps = { realpath: async (path) => path, lstat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } };
  assert.equal(await claudeMemoryPathPermits({ cwd, file: `${memory}/ok.md`, home: HOME }, deps), true);
  for (const name of ['\\escape', 'a\\b.md', 'a\u0000.md', 'a\u0001.md', 'a\nb.md']) {
    assert.equal(await claudeMemoryPathPermits({ cwd, file: `${memory}${name.startsWith('\\') ? '' : '/'}${name}`, home: HOME }, deps), false, JSON.stringify(name));
  }
});

test('a memory directory that is itself a symbolic link is refused, and a symbolic config directory is followed', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-memory-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'proj');
  await mkdir(cwd, { recursive: true });

  const linkedConfig = join(base, 'claude-link');
  await mkdir(join(base, 'claude-real', 'projects', claudeProjectDirName(cwd), 'memory'), { recursive: true });
  await symlink(join(base, 'claude-real'), linkedConfig);
  assert.equal(await claudeMemoryPathPermits({ cwd, file: join(claudeMemoryDir({ cwd, configDir: linkedConfig }), 'a.md'), configDir: linkedConfig }), true);

  const config = join(base, 'claude');
  await mkdir(join(config, 'projects', claudeProjectDirName(cwd)), { recursive: true });
  await mkdir(join(base, 'elsewhere'), { recursive: true });
  await symlink(join(base, 'elsewhere'), join(config, 'projects', claudeProjectDirName(cwd), 'memory'));
  assert.equal(await claudeMemoryPathPermits({ cwd, file: join(claudeMemoryDir({ cwd, configDir: config }), 'a.md'), configDir: config }), false);
});
