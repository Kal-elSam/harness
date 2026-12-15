// Stable managed launcher (odd/tasks/managed-path-launcher.md, S1): `<harness home>/managed/bin/kairo` reads runtime.json at every call and
// runs the active runtime; `runtime install|migrate` write it and rebind the PATH `kairo` to it inside their journaled transaction, `runtime
// rollback` restores the original byte for byte, and `runtime detect|status` report the PATH `kairo` against it. Isolated temp homes only
// (a real packed archive of HEAD and a fake claude CLI): the real HOME, ~/.harness, ~/.claude and ~/.codex are never touched, and the
// launcher tests run it as a plain shell script with no hook, no Claude session and no orchestration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import {
  MANAGED_COMPATIBILITY, MANAGED_IDENTITY_SCHEMA, MANAGED_STATE_SCHEMA, ROUTER_PLUGIN, inspectManagedRuntime, installManagedRuntime, managedPaths,
  previewManagedInstall, rollbackManagedRuntime, verifyManagedDistribution
} from '../src/global/runtime/managed-runtime.js';
import { LAUNCHER_MARKER, launcherText } from '../src/global/runtime/managed-launcher.js';
import { runRuntimeCli } from '../src/global/runtime/runtime-cli.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'kairo-managed-launcher-'));
console.log(`managed launcher scratch: ${scratch}`);
test.after(() => rm(scratch, { recursive: true, force: true }));
const dist = await packManagedDistribution({ repoRoot, ref: 'HEAD', outDir: join(scratch, 'dist') });
const put = (path, text, mode) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); if (mode) chmodSync(path, mode); };
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);
const lstatOrNull = (path) => { try { return lstatSync(path); } catch { return null; } };
const NPM_LINK = '../lib/node_modules/@kal-elsam/kairo-runtime/bin/kairo.js';
const BASE_PATH = '/usr/bin:/bin';

/** A fake claude CLI over a JSON plugin registry in the temp HOME: enough for the install, the repeat and the rollback. */
function fakeClaude(homeDir) {
  const known = join(homeDir, '.claude/plugins/known_marketplaces.json');
  const installed = join(homeDir, '.claude/plugins/installed_plugins.json');
  return async (argv, { cwd }) => {
    const k = readJson(known) ?? {}, i = readJson(installed) ?? { version: 2, plugins: {} };
    const settingsPath = join(cwd, '.claude/settings.local.json');
    const settings = readJson(settingsPath) ?? {};
    const write = (path, value) => put(path, `${JSON.stringify(value, null, 2)}\n`);
    const [, verb, a, b] = argv;
    if (verb === 'marketplace' && a === 'add') { k[readJson(join(b, '.claude-plugin/marketplace.json')).name] = { source: { source: 'directory', path: b } }; return write(known, k); }
    if (verb === 'marketplace' && a === 'remove') {
      delete k[b];
      for (const id of Object.keys(i.plugins)) if (id.endsWith(`@${b}`)) delete i.plugins[id];
      write(known, k);
      return write(installed, i);
    }
    if (verb === 'install') {
      i.plugins[a] = [...(i.plugins[a] ?? []), { scope: 'local', projectPath: cwd, installPath: k[a.split('@')[1]].source.path }];
      write(installed, i);
      return write(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [a]: true } });
    }
    if (verb === 'uninstall') {
      i.plugins[a] = (i.plugins[a] ?? []).filter((row) => !(row.scope === 'local' && row.projectPath === cwd));
      if (!i.plugins[a].length) delete i.plugins[a];
      write(installed, i);
      const { [a]: _drop, ...rest } = settings.enabledPlugins ?? {};
      return write(settingsPath, { ...settings, enabledPlugins: rest });
    }
    if (verb === 'disable' || verb === 'enable') return write(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [a]: verb === 'enable' } });
    throw new Error(`unsupported ${argv.join(' ')}`);
  };
}

let counter = 0;
/** A temp home with the legacy npm-global `kairo` as a symlink on PATH (the owner's layout), unless `pathKairo` says otherwise. */
function world({ pathKairo = 'npm-link', suffix = '' } = {}) {
  const base = join(scratch, `w${counter++}${suffix}`);
  const homeDir = join(base, 'home'), project = join(base, 'project'), bin = join(homeDir, '.local', 'bin');
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const pathEntry = join(bin, 'kairo');
  put(join(homeDir, '.local/lib/node_modules/@kal-elsam/kairo-runtime/bin/kairo.js'), '#!/usr/bin/env node\nconsole.log("legacy npm kairo");\n', 0o755);
  if (pathKairo === 'npm-link') symlinkSync(NPM_LINK, pathEntry);
  if (pathKairo === 'foreign-file') put(pathEntry, '#!/bin/sh\necho my own kairo\n', 0o755);
  if (pathKairo === 'foreign-link') { put(join(homeDir, 'dev/kairo.js'), '#!/usr/bin/env node\nconsole.log("dev checkout");\n', 0o755); symlinkSync('../../dev/kairo.js', pathEntry); }
  if (pathKairo === 'marked-file') put(pathEntry, '#!/bin/sh\n# kairo-managed-launcher/v0\necho old launcher\n', 0o750);
  const env = { PATH: pathKairo === 'none' ? BASE_PATH : `${bin}:${BASE_PATH}` };
  const native = fakeClaude(homeDir);
  const install = (extra = {}) => installManagedRuntime({ homeDir, archivePath: dist.archivePath, receiptPath: dist.receiptPath, projectDir: project, native, env, ...extra });
  const cli = async (action, ...flags) => {
    const out = [], errs = [];
    const options = { runtimeAction: action, cwd: project, json: flags.includes('--json'), yes: flags.includes('--yes'),
      ...(action === 'install' || action === 'migrate' ? { runtimeArchive: dist.archivePath, runtimeReceipt: dist.receiptPath, runtimeProject: project } : {}) };
    const code = await runRuntimeCli(options, { homeDir, env, native, stdout: (text) => out.push(text), stderr: (text) => errs.push(text) });
    return { code, out: out.join('\n'), err: errs.join('\n'), json: options.json && out.length ? JSON.parse(out.join('\n')) : null };
  };
  return { homeDir, project, pathEntry, env, native, install, cli, launcher: managedPaths(homeDir).launcherPath };
}
const journalCount = (w) => (existsSync(managedPaths(w.homeDir).journalDir) ? readdirSync(managedPaths(w.homeDir).journalDir).length : 0);

test('preview of install and migrate lists the PATH kairo rewrite and the launcher, and writes nothing', async () => {
  const w = world();
  for (const action of ['install', 'migrate']) {
    const text = await w.cli(action);
    assert.equal(text.code, 0, text.err);
    assert.ok(text.out.includes(`  rewrite ${w.pathEntry} -> ${w.launcher}`), `${action} preview names the rewrite:\n${text.out}`);
    assert.ok(text.out.includes(`  add     ${w.launcher}`), `${action} preview names the launcher file:\n${text.out}`);
    const json = await w.cli(action, '--json');
    assert.ok(json.json.changes.some((entry) => entry.kind === 'path-kairo' && entry.path === w.pathEntry && entry.to === w.launcher && entry.change === 'rewrite'));
    assert.ok(json.json.changes.some((entry) => entry.kind === 'launcher' && entry.path === w.launcher && entry.change === 'add'));
  }
  assert.equal(readlinkSync(w.pathEntry), NPM_LINK, 'the PATH kairo is untouched');
  assert.equal(existsSync(managedPaths(w.homeDir).root), false, 'nothing was written under the managed directory');
});

test('install --yes writes the launcher and rebinds the PATH kairo in one journal; a repeat changes nothing', async () => {
  const w = world();
  const result = await w.install();
  assert.equal(result.action, 'install');
  assert.deepEqual(result.pathKairo, { path: w.pathEntry, action: 'rewrite' });
  assert.equal(readFileSync(w.launcher, 'utf8'), launcherText(w.homeDir));
  assert.equal(statSync(w.launcher).mode & 0o777, 0o755, 'the launcher is executable');
  assert.equal(readlinkSync(w.pathEntry), w.launcher, 'PATH kairo is a symlink to the launcher');
  const journal = readJson(result.journal);
  assert.deepEqual(journal.files.filter((file) => ['launcher', 'pathkairo'].includes(file.step)).map((file) => file.step), ['launcher', 'pathkairo']);
  assert.equal(journal.files.find((file) => file.step === 'pathkairo').symlink, NPM_LINK, 'the journal keeps the original link text');
  assert.equal(journalCount(w), 1, 'one journal for the whole transaction');

  const snapshot = [readlinkSync(w.pathEntry), readFileSync(w.launcher, 'utf8'), readFileSync(managedPaths(w.homeDir).statePath, 'utf8')];
  const again = await w.install();
  assert.equal(again.action, 'unchanged');
  assert.equal(again.journal, null);
  assert.equal(journalCount(w), 1, 'a repeat writes no journal');
  assert.deepEqual([readlinkSync(w.pathEntry), readFileSync(w.launcher, 'utf8'), readFileSync(managedPaths(w.homeDir).statePath, 'utf8')], snapshot);
  const verified = await verifyManagedDistribution({ archivePath: dist.archivePath, receiptPath: dist.receiptPath });
  const preview = await previewManagedInstall({ homeDir: w.homeDir, ...verified, projectDir: w.project, env: w.env });
  assert.equal(preview.changed, false, 'the preview of a repeat plans nothing');
});

test('rollback restores the original symlink text exactly and removes the launcher and its directory', async () => {
  const w = world();
  await w.install();
  const rolled = await rollbackManagedRuntime({ homeDir: w.homeDir, native: w.native, projectDir: w.project });
  assert.equal(rolled.action, 'rolled-back');
  assert.deepEqual(rolled.undoErrors, []);
  const entry = lstatOrNull(w.pathEntry);
  assert.ok(entry?.isSymbolicLink(), 'the PATH kairo is a symlink again');
  assert.equal(readlinkSync(w.pathEntry), NPM_LINK, 'with the original link text');
  assert.equal(existsSync(w.launcher), false);
  assert.equal(existsSync(managedPaths(w.homeDir).binDir), false, 'the launcher directory goes with it');
});

test('a Kairo-marked PATH file is replaced and rollback restores its bytes and mode', async () => {
  const w = world({ pathKairo: 'marked-file' });
  const before = readFileSync(w.pathEntry, 'utf8');
  const result = await w.install();
  assert.equal(result.pathKairo.action, 'rewrite');
  assert.equal(readlinkSync(w.pathEntry), w.launcher);
  const rolled = await rollbackManagedRuntime({ homeDir: w.homeDir, native: w.native, projectDir: w.project });
  assert.equal(rolled.action, 'rolled-back');
  assert.equal(lstatSync(w.pathEntry).isFile(), true);
  assert.equal(readFileSync(w.pathEntry, 'utf8'), before, 'byte for byte');
  assert.equal(statSync(w.pathEntry).mode & 0o777, 0o750, 'with its mode');
});

for (const [kind, expected] of [['foreign-file', /without the Kairo launcher marker/], ['foreign-link', /not an @kal-elsam\/kairo-runtime install/]]) {
  test(`a foreign PATH kairo (${kind}) is kept and reported; the rest of the install proceeds`, async () => {
    const w = world({ pathKairo: kind });
    const before = lstatSync(w.pathEntry).isSymbolicLink() ? readlinkSync(w.pathEntry) : readFileSync(w.pathEntry, 'utf8');
    const preview = await w.cli('install');
    assert.match(preview.out, new RegExp(`  kept    ${w.pathEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(`));
    assert.ok(!preview.out.includes(`rewrite ${w.pathEntry}`), 'no rewrite is planned');
    const json = (await w.cli('install', '--json')).json;
    assert.ok(json.kept.some((entry) => entry.path === w.pathEntry && expected.test(entry.reason)), JSON.stringify(json.kept));
    const result = await w.install();
    assert.equal(result.action, 'install');
    assert.equal(result.pathKairo.action, 'keep');
    assert.match(result.pathKairo.reason, expected);
    assert.equal(lstatSync(w.pathEntry).isSymbolicLink() ? readlinkSync(w.pathEntry) : readFileSync(w.pathEntry, 'utf8'), before, 'the foreign kairo is untouched');
    assert.ok(existsSync(w.launcher), 'the launcher is still written');
    const again = await w.install();
    assert.equal(again.action, 'unchanged', 'a repeat changes nothing');
  });
}

test('a PATH kairo outside the harness home is kept, never rewritten', async () => {
  const w = world({ pathKairo: 'none' });
  const outside = join(scratch, `outside-${counter++}`);
  put(join(outside, 'lib/node_modules/@kal-elsam/kairo-runtime/bin/kairo.js'), 'x', 0o755);
  mkdirSync(join(outside, 'bin'), { recursive: true });
  symlinkSync('../lib/node_modules/@kal-elsam/kairo-runtime/bin/kairo.js', join(outside, 'bin/kairo'));
  const env = { PATH: `${join(outside, 'bin')}:${BASE_PATH}` };
  const result = await w.install({ env });
  assert.equal(result.pathKairo.action, 'keep');
  assert.match(result.pathKairo.reason, /outside the harness home/);
  assert.equal(readlinkSync(join(outside, 'bin/kairo')), '../lib/node_modules/@kal-elsam/kairo-runtime/bin/kairo.js');
});

test('a failure after the rebind rolls the PATH kairo and the launcher back; a failure before it never touches PATH', async () => {
  const w = world();
  await assert.rejects(w.install({ faultInjection: { failAt: 'validate' }, migration: { removals: [], retirements: [] } }), (error) => error.rolledBack === true);
  assert.equal(readlinkSync(w.pathEntry), NPM_LINK, 'the link is back after a late failure');
  assert.equal(existsSync(w.launcher), false);
  assert.equal(existsSync(managedPaths(w.homeDir).statePath), false);
  await assert.rejects(w.install({ faultInjection: { failAt: 'pathkairo' } }), (error) => error.rolledBack === true);
  assert.equal(readlinkSync(w.pathEntry), NPM_LINK);
  assert.equal(existsSync(w.launcher), false);
});

test('a later change of the PATH kairo is kept by the rollback and reported', async () => {
  const w = world();
  await w.install();
  rmSync(w.pathEntry);
  put(w.pathEntry, '#!/bin/sh\necho user installed this\n', 0o755);
  const rolled = await rollbackManagedRuntime({ homeDir: w.homeDir, native: w.native, projectDir: w.project });
  assert.ok(rolled.preserved.some((entry) => entry.path === w.pathEntry), JSON.stringify(rolled));
  assert.equal(readFileSync(w.pathEntry, 'utf8'), '#!/bin/sh\necho user installed this\n');
});

test('a tampered journal cannot make a rollback write outside the harness home', async () => {
  const w = world();
  const result = await w.install();
  const journal = readJson(result.journal);
  const outside = join(scratch, `victim-${counter++}`, 'kairo');
  put(outside, 'precious');
  for (const [mutate, label] of [
    [(doc) => { doc.files.find((file) => file.step === 'pathkairo').path = outside; }, 'path outside the home'],
    [(doc) => { doc.files.find((file) => file.step === 'pathkairo').symlink = '/etc/passwd'; doc.files.find((file) => file.step === 'pathkairo').intent.preImage.target = '/etc/passwd'; }, 'link outside a Kairo install']
  ]) {
    const copy = structuredClone(journal);
    mutate(copy);
    writeFileSync(result.journal, `${JSON.stringify(copy, null, 2)}\n`);
    await assert.rejects(rollbackManagedRuntime({ homeDir: w.homeDir, native: w.native, projectDir: w.project }), (error) => error.manualRecovery === true && /outside the managed set|not into a Kairo runtime install/.test(error.message), label);
    assert.equal(readFileSync(outside, 'utf8'), 'precious', label);
    assert.equal(readlinkSync(w.pathEntry), w.launcher, `${label}: nothing was restored`);
  }
});

test('detect and status report the PATH kairo against the managed launcher', async () => {
  const w = world();
  const before = await w.cli('status', '--json');
  assert.equal(before.json.pathKairo.path, w.pathEntry);
  assert.equal(before.json.pathKairo.managed, false);
  assert.equal(before.json.pathKairo.target, realpathSync(join(w.homeDir, '.local/lib/node_modules/@kal-elsam/kairo-runtime/bin/kairo.js')));
  assert.ok(before.json.warnings.some((line) => line.includes('is not the managed launcher') && line.includes(w.launcher)), JSON.stringify(before.json.warnings));
  const statusText = await w.cli('status');
  assert.match(statusText.out, /Warning: The kairo on PATH .* is not the managed launcher/);
  const detect = await w.cli('detect', '--json');
  assert.equal(detect.json.pathKairo.managed, false);
  assert.equal(detect.json.pathKairo.path, w.pathEntry);
  assert.equal(detect.json.cli.onPath, w.pathEntry, 'the same lookup as the existing cli field');
  assert.match((await w.cli('detect')).out, /Warning: The kairo on PATH .* is not the managed launcher/);

  await w.install();
  for (const action of ['status', 'detect']) {
    const after = await w.cli(action, '--json');
    assert.equal(after.json.pathKairo.managed, true, action);
    assert.equal(after.json.pathKairo.path, w.pathEntry, action);
    assert.equal(after.json.pathKairo.target, realpathSync(w.launcher), action);
    assert.equal(after.json.warnings, undefined, `${action}: no warning when it is the launcher`);
  }
  assert.doesNotMatch((await w.cli('status')).out, /Warning/);
});

test('previous behavior: status and detect keep their existing fields and exit codes', async () => {
  const w = world({ pathKairo: 'none' });
  const status = await w.cli('status', '--json');
  assert.equal(status.code, 0);
  assert.equal(status.json.schema, 'kairo.runtime-status/v1');
  assert.equal(status.json.state, 'absent');
  assert.equal(status.json.installation, 'none');
  assert.deepEqual(status.json.pathKairo, { path: null, target: null, managed: false, launcher: w.launcher });
  assert.equal(status.json.warnings, undefined, 'no kairo on PATH is not a warning');
  const detect = await w.cli('detect', '--json');
  assert.equal(detect.code, 0);
  assert.equal(detect.json.schema, 'kairo.legacy-detect/v1');
  assert.deepEqual(detect.json.cli, { onPath: null, resolved: null, prefix: null });
  assert.equal(detect.json.legacyInstall, false);
});

// ---------------------------------------------------------------------------------------------------------------------
// The launcher itself: a plain shell script that works with no hook, no Claude session and no orchestration.
// ---------------------------------------------------------------------------------------------------------------------

/** A hand-made managed home whose runtime is a stub CLI that prints which runtime ran and its arguments. */
function launcherWorld(name) {
  const homeDir = join(scratch, `${name}-${counter++}`, 'home');
  const paths = managedPaths(homeDir);
  const addRuntime = (id, { activate = true } = {}) => {
    const runtimeRoot = join(paths.runtimesDir, id);
    put(join(runtimeRoot, 'bin/kairo.js'), `console.log(JSON.stringify({ runtime: ${JSON.stringify(id)}, argv: process.argv.slice(2), home: process.env.HOME ?? null }));\n`);
    put(join(runtimeRoot, 'kairo-managed.json'), `${JSON.stringify({ schema: MANAGED_IDENTITY_SCHEMA, compatibility: MANAGED_COMPATIBILITY, sourceCommit: `commit-${id}`, packageName: '@kal-elsam/kairo-runtime', packageVersion: '1.0.0', pluginName: ROUTER_PLUGIN, pluginVersion: '1.0.0' }, null, 2)}\n`);
    const state = { schema: MANAGED_STATE_SCHEMA, compatibility: MANAGED_COMPATIBILITY, packageName: '@kal-elsam/kairo-runtime', packageVersion: '1.0.0', pluginVersion: '1.0.0',
      sourceCommit: `commit-${id}`, archiveSha256: 'a'.repeat(64), receiptSha256: 'b'.repeat(64), runtimeRoot, nodePath: process.execPath, cliPath: join(runtimeRoot, 'bin/kairo.js'),
      claude: { projectDir: homeDir, marketplaceSource: runtimeRoot } };
    if (activate) put(paths.statePath, `${JSON.stringify(state, null, 2)}\n`);
    return { runtimeRoot, state };
  };
  put(paths.launcherPath, launcherText(homeDir), 0o755);
  // No PATH at all, and a decoy kairo that must never run: the launcher needs nothing from the environment.
  const run = (...args) => spawnSync(paths.launcherPath, args, { env: { HOME: homeDir }, encoding: 'utf8' });
  return { homeDir, paths, addRuntime, run };
}

test('the launcher runs the active runtime with the recorded node, in a bare shell, and follows runtime.json at every call', () => {
  const w = launcherWorld('exec');
  w.addRuntime('one');
  assert.equal(inspectManagedRuntime({ homeDir: w.homeDir }).state, 'valid', 'the hand-made state is a valid managed runtime');
  const first = w.run('team', 'status', '--json', 'with space');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { runtime: 'one', argv: ['team', 'status', '--json', 'with space'], home: w.homeDir });
  w.addRuntime('two');
  assert.equal(JSON.parse(w.run('x').stdout).runtime, 'two', 'a new active runtime is used with no re-pointing');
  // A state rewritten by hand (a rollback restores it) is read again: back to the first runtime.
  w.addRuntime('one');
  assert.equal(JSON.parse(w.run().stdout).runtime, 'one');
  const exit = spawnSync(w.paths.launcherPath, [], { env: {}, encoding: 'utf8' });
  assert.equal(exit.status, 0, 'works even with an empty environment');
});

test('the launcher passes the exit code of the runtime through', () => {
  const w = launcherWorld('exit-code');
  const { runtimeRoot } = w.addRuntime('code');
  put(join(runtimeRoot, 'bin/kairo.js'), 'process.exit(7);\n');
  assert.equal(w.run().status, 7);
});

test('the launcher fails closed with a message and a non-zero exit, and never tries another kairo', () => {
  const decoyDir = join(scratch, `decoy-${counter++}`);
  put(join(decoyDir, 'kairo'), '#!/bin/sh\necho DECOY\n', 0o755);
  const broken = [
    ['missing runtime.json', (w) => { w.addRuntime('x'); rmSync(w.paths.statePath); }, /managed state .* missing or unreadable/],
    ['corrupt runtime.json', (w) => { w.addRuntime('x'); put(w.paths.statePath, '{ not json'); }, /not valid JSON/],
    ['an empty runtime.json', (w) => { w.addRuntime('x'); put(w.paths.statePath, ''); }, /not valid JSON/],
    // B2: every required field is present and on its own line, but the document is cut short: it is not JSON, so nothing runs.
    ['a state truncated after its required fields', (w) => { w.addRuntime('x'); put(w.paths.statePath, readFileSync(w.paths.statePath, 'utf8').replace(/,\n  "claude"[\s\S]*$/, ',\n  "claude": {')); }, /not valid JSON/],
    ['a state of another schema', (w) => { const { state } = w.addRuntime('x'); put(w.paths.statePath, `${JSON.stringify({ ...state, schema: 'other/v1' }, null, 2)}\n`); }, /not a kairo\.managed-state\/v1 document/],
    ['an incompatible state', (w) => { const { state } = w.addRuntime('x'); put(w.paths.statePath, `${JSON.stringify({ ...state, compatibility: 'kairo.managed-runtime/v9' }, null, 2)}\n`); }, /incompatible/],
    ['a state missing its node', (w) => { const { state } = w.addRuntime('x'); const { nodePath: _n, ...rest } = state; put(w.paths.statePath, `${JSON.stringify(rest, null, 2)}\n`); }, /lacks .*nodePath/],
    ['a CLI outside its runtime', (w) => { const { state } = w.addRuntime('x'); put(w.paths.statePath, `${JSON.stringify({ ...state, cliPath: '/tmp/elsewhere/kairo.js' }, null, 2)}\n`); }, /outside its runtime/],
    ['a missing runtime CLI', (w) => { const { runtimeRoot } = w.addRuntime('x'); rmSync(join(runtimeRoot, 'bin/kairo.js')); }, /CLI .* missing or not a file/],
    ['a missing node', (w) => { const { state } = w.addRuntime('x'); put(w.paths.statePath, `${JSON.stringify({ ...state, nodePath: '/nonexistent/node' }, null, 2)}\n`); }, /node .* missing or not an executable/],
    ['a missing identity', (w) => { const { runtimeRoot } = w.addRuntime('x'); rmSync(join(runtimeRoot, 'kairo-managed.json')); }, /identity .* missing/],
    ['an identity of another commit', (w) => { const { runtimeRoot } = w.addRuntime('x'); put(join(runtimeRoot, 'kairo-managed.json'), '{"sourceCommit":"other"}\n'); }, /identity does not match/],
    // B2: arbitrary text that merely contains the commit is not an identity.
    ['an identity that is arbitrary text containing the commit', (w) => { const { runtimeRoot } = w.addRuntime('x'); put(join(runtimeRoot, 'kairo-managed.json'), 'rm -rf / # commit-x\n'); }, /identity is missing or unreadable/],
    ['an identity of the right commit but another package', (w) => { const { runtimeRoot } = w.addRuntime('x'); const path = join(runtimeRoot, 'kairo-managed.json'); put(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), packageName: 'other' })); }, /identity does not match/]
  ];
  for (const [label, arrange, message] of broken) {
    const w = launcherWorld('closed');
    arrange(w);
    const ran = spawnSync(w.paths.launcherPath, ['runtime', 'status'], { env: { HOME: w.homeDir, PATH: `${decoyDir}:${BASE_PATH}` }, encoding: 'utf8' });
    assert.notEqual(ran.status, 0, label);
    assert.equal(ran.stdout, '', `${label}: nothing ran`);
    assert.doesNotMatch(`${ran.stdout}${ran.stderr}`, /DECOY/, `${label}: no other kairo was tried`);
    assert.match(ran.stderr, /kairo \(managed launcher\):/, label);
    assert.match(ran.stderr, message, label);
    assert.match(ran.stderr, /No other kairo is tried/, label);
  }
});

test('the written launcher is a valid POSIX shell script that agrees with inspectManagedRuntime', () => {
  const w = launcherWorld('syntax');
  const syntax = spawnSync('/bin/sh', ['-n', w.paths.launcherPath], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.match(readFileSync(w.paths.launcherPath, 'utf8'), new RegExp(`^#!/bin/sh\\n# ${LAUNCHER_MARKER}\\n`));
});

test('B1 the launcher refuses a runtime outside the managed runtimes directory and runs nothing from it', () => {
  const marker = join(scratch, `ran-${counter++}`);
  const external = join(scratch, `external-${counter++}`);
  for (const [label, arrange] of [
    ['a runtime root outside the runtimes directory', (w) => {
      const { state } = w.addRuntime('x');
      put(join(external, 'bin/kairo.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`);
      put(join(external, 'kairo-managed.json'), readFileSync(join(state.runtimeRoot, 'kairo-managed.json'), 'utf8'));
      put(w.paths.statePath, `${JSON.stringify({ ...state, runtimeRoot: external, cliPath: join(external, 'bin/kairo.js') }, null, 2)}\n`);
    }],
    ['a runtime that is a symlink out of the runtimes directory', (w) => {
      const { state } = w.addRuntime('x');
      put(join(external, 'bin/kairo.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`);
      put(join(external, 'kairo-managed.json'), readFileSync(join(state.runtimeRoot, 'kairo-managed.json'), 'utf8'));
      const link = join(w.paths.runtimesDir, 'linked');
      symlinkSync(external, link);
      put(w.paths.statePath, `${JSON.stringify({ ...state, runtimeRoot: link, cliPath: join(link, 'bin/kairo.js') }, null, 2)}\n`);
    }],
    ['a runtime nested below a runtime', (w) => {
      const { state } = w.addRuntime('x');
      const nested = join(state.runtimeRoot, 'inner');
      put(join(nested, 'bin/kairo.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`);
      put(join(nested, 'kairo-managed.json'), readFileSync(join(state.runtimeRoot, 'kairo-managed.json'), 'utf8'));
      put(w.paths.statePath, `${JSON.stringify({ ...state, runtimeRoot: nested, cliPath: join(nested, 'bin/kairo.js') }, null, 2)}\n`);
    }],
    ['a CLI that is a symlink out of its runtime', (w) => {
      const { state } = w.addRuntime('x');
      put(join(external, 'out.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`);
      rmSync(state.cliPath);
      symlinkSync(join(external, 'out.js'), state.cliPath);
    }]
  ]) {
    const w = launcherWorld('contain');
    arrange(w);
    const ran = w.run('runtime', 'status');
    assert.equal(ran.status, 78, `${label}: ${ran.stderr}`);
    assert.equal(existsSync(marker), false, `${label}: no code outside the managed runtimes ran`);
    assert.match(ran.stderr, /not a direct child of the managed runtimes directory|resolves outside its runtime/, label);
  }
});

test('B3 a journal naming the PATH kairo or the launcher under a second entry is refused before any write', async () => {
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const [label, extra] of [
    ['a second entry for the PATH kairo under another step', (w) => ({ path: w.pathEntry, preImage: 'ATTACKER BYTES', step: 'wrappers',
      intent: { preImage: { kind: 'file', sha256: sha('ATTACKER BYTES') }, postImage: { kind: 'file', sha256: sha('foreign') }, started: true } })],
    ['a second pathkairo entry for the same path', (w, journal) => structuredClone(journal.files.find((file) => file.step === 'pathkairo'))],
    ['a second entry for the launcher under another step', (w) => ({ path: w.launcher, preImage: 'ATTACKER BYTES', step: 'wrappers',
      intent: { preImage: { kind: 'file', sha256: sha('ATTACKER BYTES') }, postImage: { kind: 'file', sha256: sha('foreign') }, started: true } })]
  ]) {
    const w = world();
    const result = await w.install();
    const journal = readJson(result.journal);
    // The foreign file now at the path matches the second entry's post-image, so an unchecked rollback would overwrite it.
    const target = label.includes('launcher') ? w.launcher : w.pathEntry;
    rmSync(target);
    put(target, 'foreign', 0o755);
    writeFileSync(result.journal, `${JSON.stringify({ ...journal, files: [...journal.files, extra(w, journal)] }, null, 2)}\n`);
    await assert.rejects(rollbackManagedRuntime({ homeDir: w.homeDir, native: w.native, projectDir: w.project }),
      (error) => error.manualRecovery === true && /governed by the|more than one/.test(error.message), label);
    assert.equal(readFileSync(target, 'utf8'), 'foreign', `${label}: the foreign file is unchanged`);
  }
});

test('B4 a home whose path contains a double quote installs and the launcher runs', async () => {
  const w = world({ suffix: '-q"uote' });
  assert.ok(w.homeDir.includes('"'));
  await w.install();
  const ran = spawnSync(w.pathEntry, ['runtime', 'status', '--json'], { env: { HOME: w.homeDir, PATH: BASE_PATH }, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const status = JSON.parse(ran.stdout);
  assert.equal(status.state, 'valid');
  assert.equal(status.statePath, managedPaths(w.homeDir).statePath);
});

test('the launcher passes arguments that look like node options through untouched', () => {
  const w = launcherWorld('argv');
  w.addRuntime('one');
  const ran = w.run('-e', '--version', '--', '-p', '$HOME', "it's");
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout).argv, ['-e', '--version', '--', '-p', '$HOME', "it's"]);
});
