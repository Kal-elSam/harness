// Runtime Convergence S8-S10: install, update, repeat, rollback and recovery of the managed runtime through one journaled
import { projectKeyForPath } from '../src/global/next/project-key.js';
// transaction, validated in an isolated temp HOME with real packed archives and a fake claude CLI that models the Claude
// plugin registry (scopes, marketplaces). The real HOME, ~/.claude and ~/.codex are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import {
  ManagedRuntimeError, classifyInstallation, inspectManagedRuntime, installManagedRuntime, managedPaths, recoverManagedRuntime,
  rollbackManagedRuntime
} from '../src/global/runtime/managed-runtime.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'kairo-managed-install-'));
console.log(`managed install scratch: ${scratch}`);
// v1 is the nearest earlier commit packable from the same installed node_modules as HEAD (identical lockfile and package.json
// dependencies). Plain HEAD~1 is wrong in CI: a pull-request checkout is a merge commit whose first parent is the base branch,
// whose lockfile can differ, and the packer correctly refuses a commit whose dependencies are not what is installed.
function earlierCommitWithSameDependencies() {
  const git = args => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const dependencyShape = rev => {
    const lock = git(['rev-parse', `${rev}:pnpm-lock.yaml`]);
    const pkg = git(['show', `${rev}:package.json`]);
    if (lock.status !== 0 || pkg.status !== 0) return null;
    const { dependencies, optionalDependencies } = JSON.parse(pkg.stdout);
    return `${lock.stdout.trim()}|${JSON.stringify({ dependencies, optionalDependencies })}`;
  };
  const head = dependencyShape('HEAD');
  const candidates = git(['rev-list', '--skip=1', '-n', '500', 'HEAD']).stdout.split('\n').filter(Boolean);
  const found = candidates.find(rev => dependencyShape(rev) === head);
  assert.ok(found, 'an earlier commit with the same locked dependencies as HEAD is needed (fetch full history)');
  return found;
}
const v1 = await packManagedDistribution({ repoRoot, ref: earlierCommitWithSameDependencies(), outDir: join(scratch, 'dist-v1') });
const v2 = await packManagedDistribution({ repoRoot, ref: 'HEAD', outDir: join(scratch, 'dist-v2') });
const LEGACY = 'kairo-router@kairo';
const MANAGED = 'kairo-router@kairo-managed';
const readJson = path => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

/** A fake claude CLI over a JSON plugin registry in the temp HOME, with Claude's scope semantics (local overrides user). */
function fakeClaude(homeDir) {
  const known = join(homeDir, '.claude/plugins/known_marketplaces.json');
  const installed = join(homeDir, '.claude/plugins/installed_plugins.json');
  const calls = [];
  let failOn = null;
  const run = async (argv, { cwd }) => {
    calls.push(argv.join(' '));
    if (failOn && argv.join(' ').startsWith(failOn)) throw new Error(`claude ${argv.join(' ')} failed`);
    const k = readJson(known) ?? {}, i = readJson(installed) ?? { version: 2, plugins: {} };
    const settingsPath = join(cwd, '.claude/settings.local.json');
    const settings = readJson(settingsPath) ?? {};
    const [, verb, a, b] = argv;
    if (verb === 'marketplace' && a === 'add') {
      const name = readJson(join(b, '.claude-plugin/marketplace.json')).name;
      if (k[name]) throw new Error(`marketplace ${name} already exists`);
      k[name] = { source: { source: 'directory', path: b } };
      return writeJson(known, k);
    }
    if (verb === 'marketplace' && a === 'remove') {
      if (!k[b]) throw new Error(`no marketplace ${b}`);
      delete k[b];
      for (const id of Object.keys(i.plugins)) if (id.endsWith(`@${b}`)) delete i.plugins[id];
      writeJson(known, k);
      return writeJson(installed, i);
    }
    const id = a;
    if (verb === 'install') {
      if (!k[id.split('@')[1]]) throw new Error(`unknown marketplace for ${id}`);
      const rows = i.plugins[id] ?? [];
      if (rows.some(row => row.scope === 'local' && row.projectPath === cwd)) throw new Error(`${id} already installed`);
      i.plugins[id] = [...rows, { scope: 'local', projectPath: cwd, installPath: k[id.split('@')[1]].source.path }];
      writeJson(installed, i);
      return writeJson(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [id]: true } });
    }
    if (verb === 'uninstall') {
      i.plugins[id] = (i.plugins[id] ?? []).filter(row => !(row.scope === 'local' && row.projectPath === cwd));
      if (!i.plugins[id].length) delete i.plugins[id];
      writeJson(installed, i);
      const { [id]: _drop, ...rest } = settings.enabledPlugins ?? {};
      return writeJson(settingsPath, { ...settings, enabledPlugins: rest });
    }
    if (verb === 'disable' || verb === 'enable') return writeJson(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [id]: verb === 'enable' } });
    throw new Error(`unsupported ${argv.join(' ')}`);
  };
  /** Plugins that would govern a session started in projectDir. */
  const effective = projectDir => {
    const i = readJson(installed) ?? { plugins: {} };
    const local = readJson(join(projectDir, '.claude/settings.local.json'))?.enabledPlugins ?? {};
    return Object.entries(i.plugins).filter(([id, rows]) => local[id] !== false
      && rows.some(row => row.scope === 'user' || (row.scope === 'local' && row.projectPath === projectDir && local[id] === true))).map(([id]) => id).sort();
  };
  return { run, calls, effective, fail: value => { failOn = value; }, known, installed };
}

async function world(name) {
  const homeDir = join(scratch, name, 'home');
  const project = join(scratch, name, 'project');
  const other = join(scratch, name, 'other-project');
  const claude = fakeClaude(homeDir);
  writeJson(claude.known, { kairo: { source: { source: 'github', repo: 'Kal-elSam/harness' } } });
  writeJson(claude.installed, { version: 2, plugins: { [LEGACY]: [{ scope: 'user', version: '0.9.2' }] } });
  const legacyHook = { hooks: [{ type: 'command', command: "'/usr/bin/node' '/legacy/checkout/src/global/hooks/codex-pacing-hook.js'", timeout: 4, statusMessage: 'Kairo quota pacing (managed)' }] };
  const userHook = { hooks: [{ type: 'command', command: 'echo user' }] };
  writeJson(join(homeDir, '.codex/hooks.json'), { hooks: { UserPromptSubmit: [userHook, legacyHook], PreToolUse: [userHook] } });
  writeJson(join(homeDir, '.harness/state.json'), { schema: 'legacy', packageName: '@kal-elsam/kairo-runtime' });
  const wrapper = renderWrapperAgent('codex');
  await mkdir(join(project, '.claude/agents'), { recursive: true });
  await writeFile(join(project, wrapper.path), wrapper.content);
  await writeFile(join(project, '.claude/agents/mine.md'), 'my agent\n');
  writeJson(join(other, '.claude/settings.local.json'), { enabledPlugins: {} });
  const files = [join(homeDir, '.codex/hooks.json'), join(homeDir, '.harness/state.json'), managedPaths(homeDir).statePath,
    join(project, wrapper.path), join(project, '.claude/agents/mine.md'), join(project, '.claude/settings.local.json'),
    join(other, '.claude/settings.local.json'), claude.known, claude.installed];
  const snapshot = () => Object.fromEntries(files.map(path => [path, existsSync(path) ? readFileSync(path, 'utf8') : null]));
  const install = (dist, extra = {}) => installManagedRuntime({ homeDir, archivePath: dist.archivePath, receiptPath: dist.receiptPath, projectDir: project, native: claude.run, ...extra });
  return { homeDir, project, other, claude, wrapperPath: join(project, wrapper.path), snapshot, install };
}

const hooksText = w => readFileSync(join(w.homeDir, '.codex/hooks.json'), 'utf8');
const journals = async w => existsSync(managedPaths(w.homeDir).journalDir) ? (await readdir(managedPaths(w.homeDir).journalDir)).length : 0;

test('install, repeat, update, repeat, rollback and rollback again, all scoped and exact', async () => {
  const w = await world('lifecycle');
  const original = w.snapshot();
  const legacyMarketplace = readJson(w.claude.known).kairo;
  const legacyRows = readJson(w.claude.installed).plugins[LEGACY];

  // Install.
  const installed = await w.install(v1);
  assert.equal(installed.action, 'install');
  const state = inspectManagedRuntime({ homeDir: w.homeDir });
  assert.equal(state.state, 'valid');
  assert.equal(state.runtime.sourceCommit, v1.receipt.sourceCommit);
  const hooks = JSON.parse(hooksText(w));
  assert.equal(hooks.hooks.UserPromptSubmit.length, 2, 'the legacy pacing entry is replaced, not duplicated');
  assert.ok(hooks.hooks.UserPromptSubmit[1].hooks[0].command.includes(join(installed.runtimeRoot, 'src/global/hosts/codex-pacing-hook.js')));
  assert.doesNotMatch(hooksText(w), /legacy\/checkout|runtime-baseline/);
  assert.deepEqual(hooks.hooks.PreToolUse, [{ hooks: [{ type: 'command', command: 'echo user' }] }], 'the guard is not activated');
  assert.ok(readFileSync(w.wrapperPath, 'utf8').includes(`"${installed.runtimeRoot}/bin/kairo.js" team exec`));
  assert.deepEqual(w.claude.effective(w.project), [MANAGED], 'one Kairo plugin governs the project');
  assert.deepEqual(w.claude.effective(w.other), [LEGACY], 'other projects keep the legacy plugin');
  assert.deepEqual(readJson(w.claude.known).kairo, legacyMarketplace, 'legacy marketplace untouched');
  assert.deepEqual(readJson(w.claude.installed).plugins[LEGACY], legacyRows, 'legacy plugin registration untouched');
  assert.equal(readJson(w.claude.known)['kairo-managed'].source.path, installed.runtimeRoot, 'the plugin comes from the verified runtime');
  const afterInstall = w.snapshot();
  for (const path of [join(w.homeDir, '.harness/state.json'), join(w.other, '.claude/settings.local.json'), join(w.project, '.claude/agents/mine.md')]) {
    assert.equal(afterInstall[path], original[path], `${path} unchanged`);
  }

  // Repeat: nothing changes, nothing duplicates.
  const calls = w.claude.calls.length;
  const journalCount = await journals(w);
  assert.equal((await w.install(v1)).action, 'unchanged');
  assert.deepEqual(w.snapshot(), afterInstall);
  assert.equal(w.claude.calls.length, calls);
  assert.equal(await journals(w), journalCount);

  // Update: every managed component moves to v2; blocker (c) no wrapper stays on v1.
  const updated = await w.install(v2);
  assert.equal(updated.action, 'update');
  assert.equal(updated.previousRuntimeRoot, installed.runtimeRoot);
  assert.notEqual(updated.runtimeRoot, installed.runtimeRoot);
  for (const text of [hooksText(w), readFileSync(w.wrapperPath, 'utf8'), readFileSync(managedPaths(w.homeDir).statePath, 'utf8')]) {
    assert.ok(text.includes(updated.runtimeRoot));
    assert.ok(!text.includes(installed.runtimeRoot), 'nothing stays pinned to the previous runtime');
  }
  assert.equal(readJson(w.claude.known)['kairo-managed'].source.path, updated.runtimeRoot);
  assert.equal(readJson(w.claude.installed).plugins[MANAGED].length, 1, 'no duplicate plugin registration');
  assert.deepEqual(w.claude.effective(w.project), [MANAGED]);
  assert.equal(JSON.parse(hooksText(w)).hooks.UserPromptSubmit.length, 2, 'no duplicate hook');
  const afterUpdate = w.snapshot();
  assert.equal((await w.install(v2)).action, 'unchanged');
  assert.deepEqual(w.snapshot(), afterUpdate);

  // Rollback the update: exactly the state after the install.
  const rolled = await rollbackManagedRuntime({ homeDir: w.homeDir, native: w.claude.run, projectDir: w.project });
  assert.equal(rolled.action, 'rolled-back');
  assert.equal(rolled.restoredRuntimeRoot, installed.runtimeRoot);
  const afterRollback = w.snapshot();
  for (const path of Object.keys(afterInstall).filter(path => path !== w.claude.known && path !== w.claude.installed)) {
    assert.equal(afterRollback[path], afterInstall[path], `${path} restored`);
  }
  assert.equal(readJson(w.claude.known)['kairo-managed'].source.path, installed.runtimeRoot);
  assert.equal(readJson(w.claude.installed).plugins[MANAGED].length, 1);
  assert.ok(!existsSync(updated.runtimeRoot), 'the runtime the update created is removed');
  assert.equal(inspectManagedRuntime({ homeDir: w.homeDir }).state, 'valid');

  // Rollback the install: the original files, the legacy registry intact, the managed one gone.
  await rollbackManagedRuntime({ homeDir: w.homeDir, native: w.claude.run, projectDir: w.project });
  const restored = w.snapshot();
  for (const path of Object.keys(original).filter(path => path !== w.claude.known && path !== w.claude.installed)) {
    assert.equal(restored[path], original[path], `${path} back to the original`);
  }
  assert.deepEqual(readJson(w.claude.known), { kairo: legacyMarketplace });
  assert.deepEqual(readJson(w.claude.installed).plugins, { [LEGACY]: legacyRows });
  assert.deepEqual(w.claude.effective(w.project), [LEGACY]);
  assert.equal(inspectManagedRuntime({ homeDir: w.homeDir }).state, 'absent');
  assert.equal(classifyInstallation({ homeDir: w.homeDir }).kind, 'legacy');
  assert.equal((await rollbackManagedRuntime({ homeDir: w.homeDir, native: w.claude.run, projectDir: w.project })).action, 'nothing-to-roll-back');
});

test('blocker (a): a failed native plugin step rolls back every host, Codex included', async () => {
  const w = await world('native-failure');
  const original = w.snapshot();
  w.claude.fail(`plugin install ${MANAGED}`);
  await assert.rejects(w.install(v1), error => error.rolledBack === true && /plugin install/.test(error.message));
  assert.deepEqual(w.snapshot(), original, 'Codex hooks, wrappers, state and Claude registry are all back');
  assert.doesNotMatch(hooksText(w), /managed\/runtimes/, 'Codex is not left on the new path');
  assert.equal(inspectManagedRuntime({ homeDir: w.homeDir }).state, 'absent');
  assert.deepEqual(await readdir(managedPaths(w.homeDir).runtimesDir), []);
  w.claude.fail(null);
  assert.equal((await w.install(v1)).action, 'install', 'a later install succeeds');
});

test('an interrupted install is recovered from its journal; the retry is idempotent', async () => {
  const w = await world('crash');
  const original = w.snapshot();
  await assert.rejects(w.install(v1, { faultInjection: { crashAt: 'wrappers' } }), error => error.crash === true);
  assert.notDeepEqual(w.snapshot(), original, 'the crash left a partial install');
  assert.notEqual(classifyInstallation({ homeDir: w.homeDir }).kind, 'legacy', 'a partial managed install is never legacy');
  const recovered = await recoverManagedRuntime({ homeDir: w.homeDir, native: w.claude.run, projectDir: w.project });
  assert.equal(recovered.length, 1);
  assert.deepEqual(w.snapshot(), original);
  assert.equal((await w.install(v1)).action, 'install');
  const once = w.snapshot();
  assert.equal((await w.install(v1)).action, 'unchanged');
  assert.deepEqual(w.snapshot(), once);
});

test('incompatible or tampered distributions and an incompatible state are refused before any write', async () => {
  const w = await world('refusals');
  const original = w.snapshot();
  const receipt = JSON.parse(await readFile(v1.receiptPath, 'utf8'));
  const incompatible = join(scratch, 'refusals', 'incompatible.receipt.json');
  await writeFile(incompatible, JSON.stringify({ ...receipt, compatibility: 'kairo.managed-runtime/v0' }));
  await assert.rejects(w.install({ ...v1, receiptPath: incompatible }), error => error instanceof ManagedRuntimeError && error.state === 'incompatible');
  const tampered = join(scratch, 'refusals', 'tampered.receipt.json');
  await writeFile(tampered, JSON.stringify({ ...receipt, archive: { ...receipt.archive, sha256: '0'.repeat(64) } }));
  await assert.rejects(w.install({ ...v1, receiptPath: tampered }), /digest/);
  assert.deepEqual(w.snapshot(), original);
  assert.ok(!existsSync(managedPaths(w.homeDir).root), 'nothing managed was written');
  writeJson(managedPaths(w.homeDir).statePath, { schema: 'kairo.managed-state/v1', compatibility: 'kairo.managed-runtime/v0' });
  const before = w.snapshot();
  await assert.rejects(w.install(v1), error => error.state === 'incompatible');
  assert.deepEqual(w.snapshot(), before);
});

test('managed drift reports tampered runtime files, a lost Codex hook and an unpinned wrapper', async () => {
  const { detectManagedRuntimeDrift } = await import('../src/global/drift.js');
  const w = await world('drift');
  assert.deepEqual((await detectManagedRuntimeDrift({ homeDir: w.homeDir })).map(check => check.status), ['absent']);
  const { runtimeRoot } = await w.install(v1);
  const status = async () => Object.fromEntries((await detectManagedRuntimeDrift({ homeDir: w.homeDir })).map(check => [check.name, check.status]));
  assert.deepEqual(await status(), { 'managed:state': 'ok', 'managed:runtime-files': 'ok', 'managed:codex-hooks': 'ok', 'managed:wrappers': 'ok' });
  await writeFile(join(runtimeRoot, 'bin/kairo.js'), '// tampered\n');
  const hooks = JSON.parse(hooksText(w));
  hooks.hooks.UserPromptSubmit.pop();
  await writeFile(join(w.homeDir, '.codex/hooks.json'), JSON.stringify(hooks));
  await writeFile(w.wrapperPath, renderWrapperAgent('codex').content);
  assert.deepEqual(await status(), { 'managed:state': 'ok', 'managed:runtime-files': 'corrupt', 'managed:codex-hooks': 'stale', 'managed:wrappers': 'stale' });
});

/** Every file under the given roots with its sha256: a refused operation must leave this exactly as it was. */
function treeDigest(...roots) {
  const out = {};
  const walk = dir => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[path] = createHash('sha256').update(readFileSync(path)).digest('hex');
    }
  };
  roots.forEach(walk);
  return out;
}

test('B1: the installed bound CLI starts from its vendored dependencies, with an isolated HOME and no working tree on PATH', async () => {
  const w = await world('bound-cli');
  await w.install(v2);
  const { runtime } = inspectManagedRuntime({ homeDir: w.homeDir });
  const cwd = join(scratch, 'bound-cli');
  const env = { HOME: w.homeDir, TMPDIR: cwd, PATH: '/usr/bin:/bin', KAIRO_TEST_ISOLATION: '1' };
  assert.ok(!env.PATH.split(':').some(entry => entry.startsWith(repoRoot.replace(/\/$/, ''))), 'PATH holds no working tree');
  assert.ok(!runtime.cliPath.startsWith(repoRoot), 'the bound CLI is outside the working tree');
  for (const args of [['--version'], ['help']]) {
    const result = spawnSync(runtime.nodePath, [runtime.cliPath, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, `kairo ${args.join(' ')} exits 0: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/);
  }
  const version = spawnSync(runtime.nodePath, [runtime.cliPath, '--version'], { cwd, env, encoding: 'utf8' });
  assert.match(version.stdout, new RegExp(runtime.packageVersion.replace(/\./g, '\\.')));
});

test('B2: rollback refuses a damaged managed state (cliPath removed, compatibility v0, truncated, missing) and changes nothing', async () => {
  const cases = [
    ['cli-removed', text => { const state = JSON.parse(text); delete state.cliPath; return JSON.stringify(state, null, 2); }, 'corrupt'],
    ['incompatible', text => JSON.stringify({ ...JSON.parse(text), compatibility: 'kairo.managed-runtime/v0' }, null, 2), 'incompatible'],
    ['truncated', text => text.slice(0, Math.floor(text.length / 2)), 'corrupt'],
    ['missing', () => null, 'corrupt']
  ];
  for (const [name, damage, expected] of cases) {
    const w = await world(`damaged-${name}`);
    await w.install(v1);
    const statePath = managedPaths(w.homeDir).statePath;
    const damaged = damage(readFileSync(statePath, 'utf8'));
    if (damaged === null) rmSync(statePath); else writeFileSync(statePath, damaged);
    const before = treeDigest(w.homeDir, w.project, w.other);
    const calls = w.claude.calls.length;
    await assert.rejects(rollbackManagedRuntime({ homeDir: w.homeDir, native: w.claude.run }), error => {
      assert.equal(error.state, expected, `${name}: reported state`);
      assert.match(error.message, new RegExp(`is ${expected}`));
      assert.match(error.message, /manual recovery is required/i);
      assert.match(error.message, /Rollback refused and nothing was changed/, `${name}: nothing was recovered, so nothing changed`);
      assert.deepEqual(error.recovered, [], `${name}: no journal was recovered`);
      return true;
    });
    assert.deepEqual(treeDigest(w.homeDir, w.project, w.other), before, `${name}: no file changed`);
    assert.equal(w.claude.calls.length, calls, `${name}: no native step ran`);
  }
});

test('B2: rollback still accepts the exact state the last committed journal recorded', async () => {
  const w = await world('exact-state');
  const original = w.snapshot();
  const { runtimeRoot } = await w.install(v1);
  // The recorded state text is untouched; only its bound runtime CLI went missing, which inspect reports as corrupt.
  await rm(join(runtimeRoot, 'bin/kairo.js'));
  assert.equal(inspectManagedRuntime({ homeDir: w.homeDir }).state, 'corrupt');
  assert.equal((await rollbackManagedRuntime({ homeDir: w.homeDir, native: w.claude.run, projectDir: w.project })).action, 'rolled-back');
  const restored = w.snapshot();
  for (const path of Object.keys(original).filter(path => path !== w.claude.known && path !== w.claude.installed)) {
    assert.equal(restored[path], original[path], `${path} back to the original`);
  }
  assert.equal(inspectManagedRuntime({ homeDir: w.homeDir }).state, 'absent');
});

/**
 * Writes a pending journal like the one an interrupted install leaves: it changed only the owned wrapper, whose
 * pre-image it recorded, so recovery restores that file and leaves the managed state as it is. The journal carries the
 * batch B2 binding (projectKey of the project, scope) and the post-image the wrapper step left (L2 batch B2, S11).
 */
async function interruptWrapperWrite(w) {
  const paths = managedPaths(w.homeDir);
  const preImage = readFileSync(w.wrapperPath, 'utf8');
  const partial = `${preImage}partial write\n`;
  const journalPath = join(paths.journalDir, '9999-12-31T00-00-00-000Z-interrupted.json');
  writeJson(journalPath, {
    evidence: 2, scope: 'project', projectKey: projectKeyForPath(w.project),
    schema: 'kairo.managed-journal/v1', status: 'pending', action: 'update', projectDir: w.project,
    previousRuntimeRoot: null, runtimeRoot: null, createdRuntime: null, stateAfterSha256: null,
    files: [{ path: w.wrapperPath, preImage, step: 'wrappers', postImage: { kind: 'file', sha256: createHash('sha256').update(partial).digest('hex') } }], native: { done: [] }
  });
  await writeFile(w.wrapperPath, partial);
  return { journalPath, preImage };
}

test('B3: a refusal after recovering an interrupted transaction reports the recovery and never claims nothing changed', async () => {
  const w = await world('refused-after-recovery');
  await w.install(v1);
  const statePath = managedPaths(w.homeDir).statePath;
  const damaged = readFileSync(statePath, 'utf8').slice(0, 40);
  writeFileSync(statePath, damaged);
  const { journalPath, preImage } = await interruptWrapperWrite(w);
  await assert.rejects(rollbackManagedRuntime({ homeDir: w.homeDir, native: w.claude.run, projectDir: w.project }), error => {
    assert.equal(error.name, 'ManagedRollbackRefusedError');
    assert.equal(error.state, 'corrupt');
    assert.deepEqual(error.recovered, [journalPath], 'the error carries the recovered journals');
    assert.doesNotMatch(error.message, /nothing was changed/i);
    assert.match(error.message, /1 interrupted transaction was recovered first/);
    assert.match(error.message, /the rollback itself was refused/);
    assert.match(error.message, /manual recovery is required/i);
    return true;
  });
  assert.equal(readFileSync(w.wrapperPath, 'utf8'), preImage, 'the recovery restored the interrupted write');
  assert.equal(readFileSync(statePath, 'utf8'), damaged, 'the refused rollback left the damaged state as it was');
  assert.equal(JSON.parse(readFileSync(journalPath, 'utf8')).status, 'recovered');
});

test('B3: a state rebound to another runtime is refused truthfully, with and without a recovered transaction', async () => {
  for (const pending of [false, true]) {
    const w = await world(`rebound-${pending ? 'recovered' : 'clean'}`);
    await w.install(v1);
    const statePath = managedPaths(w.homeDir).statePath;
    const v1State = readFileSync(statePath, 'utf8');
    await w.install(v2);
    writeFileSync(statePath, v1State); // valid, but bound to the runtime before the last committed install
    const interrupted = pending ? await interruptWrapperWrite(w) : null;
    const before = treeDigest(w.homeDir, w.project, w.other);
    const calls = w.claude.calls.length;
    await assert.rejects(rollbackManagedRuntime({ homeDir: w.homeDir, native: w.claude.run, projectDir: w.project }), error => {
      assert.equal(error.name, 'ManagedRollbackRefusedError');
      assert.equal(error.state, 'valid');
      assert.match(error.message, /the managed state changed after the last install/);
      if (pending) {
        assert.deepEqual(error.recovered, [interrupted.journalPath]);
        assert.doesNotMatch(error.message, /nothing was changed/i);
        assert.match(error.message, /1 interrupted transaction was recovered first.*the rollback itself was refused/);
      } else {
        assert.deepEqual(error.recovered, []);
        assert.match(error.message, /Rollback refused and nothing was changed/);
      }
      return true;
    });
    assert.equal(w.claude.calls.length, calls, 'no native step ran');
    if (pending) assert.equal(readFileSync(w.wrapperPath, 'utf8'), interrupted.preImage);
    else assert.deepEqual(treeDigest(w.homeDir, w.project, w.other), before, 'no file changed');
  }
});
