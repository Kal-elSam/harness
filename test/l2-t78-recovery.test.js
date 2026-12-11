// L2 T7/T8 correction batch (odd/tasks/l2-global-install.md, L32; independent verifier findings F1-F6 on the migration, recovery and
// rollback of the managed runtime). One RED test per finding through the public interfaces: installManagedRuntime with its fault-injection
// seams and the migration option, recoverManagedRuntime, deactivateManagedProject and the `kairo runtime` CLI. Isolated temp homes only, a
// real packed archive of HEAD and a fake claude CLI: the real HOME, ~/.harness, ~/.claude and ~/.codex are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import { deactivateManagedProject, installManagedRuntime, managedPaths, recoverManagedRuntime, resolveKairoCli, rollbackManagedRuntime } from '../src/global/runtime/managed-runtime.js';
import { detectLegacyInstall, ownsLegacyAgent } from '../src/global/runtime/legacy-migration.js';
import { renderKitAgent, KIT_AGENTS } from '../src/global/hosts/claude-kit.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { markerText } from '../src/global/hosts/render.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-t78-'));
console.log(`l2 t78 scratch: ${scratch}`);
if (process.env.KAIRO_TEST_ISOLATION_KEEP !== "1") test.after(() => rm(scratch, { recursive: true, force: true }));
const dist = await packManagedDistribution({ repoRoot, ref: 'HEAD', outDir: join(scratch, 'dist') });
const packageVersion = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version;
const readJson = path => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

const FAKE_CLAUDE = `#!/usr/bin/env node
const { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const home = process.env.HOME;
const read = p => existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
const write = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\\n'); };
const argv = process.argv.slice(2);
appendFileSync(join(home, 'claude-calls.log'), process.cwd() + ' ' + argv.join(' ') + '\\n');
const known = join(home, '.claude/plugins/known_marketplaces.json'), installed = join(home, '.claude/plugins/installed_plugins.json');
const k = read(known) ?? {}, i = read(installed) ?? { version: 2, plugins: {} };
const settingsPath = join(process.cwd(), '.claude/settings.local.json');
const settings = read(settingsPath) ?? {};
const [, verb, a, b] = argv;
const fail = m => { process.stderr.write(m + '\\n'); process.exit(1); };
if (verb === 'marketplace' && a === 'add') { const name = read(join(b, '.claude-plugin/marketplace.json')).name; if (k[name]) fail('exists'); k[name] = { source: { source: 'directory', path: b } }; write(known, k); }
else if (verb === 'marketplace' && a === 'remove') { if (!k[b]) fail('none'); delete k[b]; for (const id of Object.keys(i.plugins)) if (id.endsWith('@' + b)) delete i.plugins[id]; write(known, k); write(installed, i); }
else if (verb === 'install') { const rows = i.plugins[a] ?? []; i.plugins[a] = [...rows, { scope: 'local', projectPath: process.cwd() }]; write(installed, i); write(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [a]: true } }); }
else if (verb === 'uninstall') { i.plugins[a] = (i.plugins[a] ?? []).filter(r => r.projectPath !== process.cwd()); if (!i.plugins[a].length) delete i.plugins[a]; write(installed, i); const { [a]: _d, ...rest } = settings.enabledPlugins ?? {}; write(settingsPath, { ...settings, enabledPlugins: rest }); }
else if (verb === 'enable' || verb === 'disable') { write(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [a]: verb === 'enable' } }); }
else fail('unsupported ' + argv.join(' '));
`;

const GENTLE = '<!-- gentle-ai:persona -->\nGentle AI section, never touched by Kairo.\n<!-- /gentle-ai:persona -->\n';
const markedLegacy = name => `---\nname: ${name}\ndescription: legacy kit agent\n---\n\nbody of ${name}\n\n<!-- ${markerText('claude-code', name)} -->\n`;
const NON_BASELINE = KIT_AGENTS.find(agent => !['Builder', 'Explorer', 'Reviewer', 'Technical Lead', 'Test Repro Runner', 'Deliverer'].includes(agent.role)).name;

let counter = 0;
function world() {
  const base = join(scratch, `w${counter++}`);
  const home = join(base, 'home'), project = join(base, 'project'), bin = join(base, 'bin'), prefixBin = join(home, '.local', 'bin'), outside = join(base, 'outside');
  for (const dir of [home, project, bin, outside]) mkdirSync(dir, { recursive: true });
  put(join(bin, 'claude'), FAKE_CLAUDE); chmodSync(join(bin, 'claude'), 0o755);
  const env = { ...process.env, HOME: home, PATH: `${prefixBin}:${bin}:${process.env.PATH}` };
  for (const key of ['HARNESS_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KAIRO_HOST', 'CLAUDECODE', 'CODEX_THREAD_ID']) delete env[key];
  const files = { removable: [], builder: join(home, '.claude/agents/kairo-builder.md'), claudeMd: join(home, '.claude/CLAUDE.md'), settings: join(home, '.claude/settings.json'),
    wrapper: join(project, '.claude/agents/kairo-codex.md'), cli: join(prefixBin, 'kairo') };
  put(files.cli, '#!/bin/sh\necho legacy kairo\n'); chmodSync(files.cli, 0o755);
  writeJson(join(home, '.claude/plugins/installed_plugins.json'), { version: 2, plugins: { 'kairo-router@kairo': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/kairo/kairo-router/0.9.3'), version: '0.9.3' }] } });
  for (const name of ['kairo-architect', NON_BASELINE]) { const path = join(home, `.claude/agents/${name}.md`); put(path, markedLegacy(name)); files.removable.push(path); }
  put(files.builder, renderKitAgent('kairo-builder').content);
  put(files.claudeMd, `# My rules\n\n${GENTLE}`);
  put(files.settings, '{\n  "theme": "dark"\n}\n');
  put(files.wrapper, renderWrapperAgent('codex').content);
  const kairo = (...args) => {
    const ran = spawnSync(process.execPath, [resolve(repoRoot, 'bin/kairo.js'), ...args], { cwd: project, env, encoding: 'utf8' });
    let json = null;
    if (args.includes('--json') && ran.stdout.trim()) { try { json = JSON.parse(ran.stdout); } catch { json = null; } }
    return { ...ran, json };
  };
  const snapshot = () => {
    const out = {};
    const walk = dir => { for (const name of existsSync(dir) ? readdirSync(dir) : []) { const p = join(dir, name); if (statSync(p).isDirectory()) walk(p); else if (!p.startsWith(managedPaths(home).journalDir)) out[p] = readFileSync(p, 'utf8'); } };
    walk(home); walk(project);
    return out;
  };
  const calls = () => existsSync(join(home, 'claude-calls.log')) ? readFileSync(join(home, 'claude-calls.log'), 'utf8').trim().split('\n') : [];
  const migrate = (...extra) => kairo('runtime', 'migrate', '--archive', dist.archivePath, '--receipt', dist.receiptPath, ...extra);
  const migrateApi = async (faultInjection, native = async () => {}) => {
    const detected = await detectLegacyInstall({ homeDir: home, projectDir: project, env, packageVersion });
    return installManagedRuntime({ homeDir: home, archivePath: dist.archivePath, receiptPath: dist.receiptPath, projectDir: project, native, faultInjection,
      migration: { removals: detected.agents.remove, owned: ownsLegacyAgent } });
  };
  // The fake claude CLI itself as the in-process runner, so a crash in the API and the recovery through the CLI act on the same registry.
  const fakeNative = (argv, { cwd }) => {
    const ran = spawnSync(join(bin, 'claude'), argv, { cwd, env, encoding: 'utf8' });
    if (ran.status !== 0) throw new Error(ran.stderr.trim() || `claude exited ${ran.status}`);
  };
  const journals = () => (existsSync(managedPaths(home).journalDir) ? readdirSync(managedPaths(home).journalDir).sort() : []).map(name => ({ path: join(managedPaths(home).journalDir, name), ...readJson(join(managedPaths(home).journalDir, name)) }));
  return { base, home, project, outside, env, files, kairo, snapshot, calls, migrate, migrateApi, journals, fakeNative };
}
const resolution = home => { try { return resolveKairoCli({ homeDir: home, allowAbsent: true }).state; } catch (error) { return `throws:${error.state}`; } };
const FAKE_ARTIFACTS = home => new Set([join(home, 'claude-calls.log'), join(home, '.claude/plugins/known_marketplaces.json')]);
const assertHomeAsBefore = (w, before, label) => {
  const after = w.snapshot();
  for (const [path, bytes] of Object.entries(before)) assert.equal(after[path], bytes, `${label}: ${path} restored byte for byte`);
  for (const path of Object.keys(after).filter(path => !(path in before))) assert.ok(FAKE_ARTIFACTS(w.home).has(path), `${label}: unexpected new file ${path}`);
};
const output = ran => `${ran.stdout}\n${ran.stderr}`;

// A claude runner that records every call and models one registration, so an undo that runs without its call (or the reverse) is visible.
function mockNative() {
  const calls = [];
  let registered = false;
  const mock = { calls, failOn: null, crashOnCall: null, get registered() { return registered; } };
  mock.run = async argv => {
    const line = argv.join(' ');
    calls.push(line);
    if (mock.crashOnCall === calls.length) { const dead = new Error('the process died before the call ran'); dead.crash = true; throw dead; }
    if (mock.failOn?.(line)) throw new Error(`claude ${line} failed`);
    if (line.startsWith('plugin marketplace add')) registered = true;
    else if (line.startsWith('plugin marketplace remove')) { if (!registered) throw new Error('marketplace not found'); registered = false; }
  };
  return mock;
}

// ---------------------------------------------------------------------------------------------------------------------
// F1: ownership is re-checked immediately before each removal, against the journal pre-image.
// ---------------------------------------------------------------------------------------------------------------------
test('F1 a file swapped in after the ownership check is never deleted: the migration fails, rolls back and the swapped file survives byte for byte', async () => {
  const w = world();
  const before = w.snapshot();
  const [victim, other] = w.files.removable;
  const swapped = 'my own file, swapped in after the plan; no Kairo marker\n';
  await assert.rejects(w.migrateApi({ beforeLegacyRemoval: () => put(victim, swapped) }), error => error.rolledBack === true && /changed after planning/.test(error.message));
  assert.equal(readFileSync(victim, 'utf8'), swapped, 'the swapped file is not removed and the rollback does not overwrite it with the old pre-image');
  assert.equal(readFileSync(other, 'utf8'), before[other], 'the other legacy agent is back byte for byte');
  assert.equal(existsSync(managedPaths(w.home).statePath), false, 'no managed state remains');
  assert.equal(resolution(w.home), 'legacy-unmigrated');
  const [journal] = w.journals();
  assert.equal(journal.status, 'rolled-back');
  assert.deepEqual(journal.preserved?.map(entry => entry.path), [victim], 'the kept file is recorded in the journal');
});

// ---------------------------------------------------------------------------------------------------------------------
// F2: the legacy agents are retired only after the migration validated; a crash before that leaves them in place.
// ---------------------------------------------------------------------------------------------------------------------
test('F2 a crash at codex, wrappers, native or validate leaves every legacy agent in place; a crash after the removal is recovered', async () => {
  for (const crashAt of ['codex', 'wrappers', 'native', 'validate', 'legacy']) {
    const w = world();
    await assert.rejects(w.migrateApi({ crashAt }), error => error.crash === true);
    for (const path of w.files.removable) assert.equal(existsSync(path), true, `crash at ${crashAt}: ${path} is not removed before the validation`);
  }
  const w = world();
  const before = w.snapshot();
  await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, w.fakeNative), error => error.crash === true);
  for (const path of w.files.removable) assert.equal(existsSync(path), false, 'crash after the validated removal: removed');
  const recovered = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(recovered.status, 0, recovered.stderr);
  assertHomeAsBefore(w, before, 'crash at revalidate');
  const failed = world();
  const failedBefore = failed.snapshot();
  await assert.rejects(failed.migrateApi({ failAt: 'revalidate' }), error => error.rolledBack === true && /simulated failure at revalidate/.test(error.message));
  assertHomeAsBefore(failed, failedBefore, 'failure at revalidate');
});

// ---------------------------------------------------------------------------------------------------------------------
// F3: the pending journal exists before the runtime is published; an orphan runtime of Kairo's own layout is reconciled.
// ---------------------------------------------------------------------------------------------------------------------
test('F3 a crash right after the runtime is published leaves a pending journal that names it, and the recovery removes the orphan', async () => {
  const w = world();
  const before = w.snapshot();
  await assert.rejects(w.migrateApi({ crashAt: 'runtime' }), error => error.crash === true);
  const [journal] = w.journals();
  assert.equal(journal?.status, 'pending', 'the journal exists before the runtime is published');
  assert.ok(journal?.createdRuntime && existsSync(journal.createdRuntime), 'it names the created runtime, which is on disk');
  assert.equal(resolution(w.home), 'throws:lost', 'managed files without a state fail closed until the recovery');
  const recovered = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.json.recovered.length, 1);
  assert.equal(existsSync(journal.createdRuntime), false, 'the orphan runtime is removed');
  assertHomeAsBefore(w, before, 'crash after the runtime');
  assert.equal(resolution(w.home), 'legacy-unmigrated');
  assert.equal(w.journals()[0].status, 'recovered');
});

test('F3 a runtime with no journal and no state (the old crash window) is reconciled by the retry, only when it is exactly Kairo\'s own runtime', async () => {
  const w = world();
  await assert.rejects(w.migrateApi({ crashAt: 'runtime' }), error => error.crash === true);
  const { createdRuntime } = w.journals()[0];
  rmSync(w.journals()[0].path);
  assert.equal(resolution(w.home), 'throws:lost');
  const retried = w.migrate('--yes', '--json');
  assert.equal(retried.status, 0, retried.stderr + retried.stdout);
  assert.equal(retried.json.action, 'migrate');
  assert.equal(resolution(w.home), 'valid');
  assert.equal(retried.json.runtimeRoot, createdRuntime);
  for (const path of w.files.removable) assert.equal(existsSync(path), false);

  // Nothing else is reconciled: a runtime directory that differs from its receipt, or any other managed file, still fails closed.
  const tampered = world();
  await assert.rejects(tampered.migrateApi({ crashAt: 'runtime' }), error => error.crash === true);
  const orphan = tampered.journals()[0].createdRuntime;
  rmSync(tampered.journals()[0].path);
  put(join(orphan, 'planted.txt'), 'not part of the receipt\n');
  const refused = tampered.migrate('--yes', '--json');
  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /managed runtime is corrupt/);
  assert.equal(readFileSync(join(orphan, 'planted.txt'), 'utf8'), 'not part of the receipt\n', 'the unknown directory is left as it is');
  for (const path of tampered.files.removable) assert.equal(existsSync(path), true, 'nothing was removed');
  const stranger = world();
  put(join(managedPaths(stranger.home).runtimesDir, 'someone-elses-runtime', 'file.txt'), 'x\n');
  const strangerRun = stranger.migrate('--yes', '--json');
  assert.equal(strangerRun.status, 1);
  assert.match(strangerRun.json.error, /managed runtime is corrupt/);
  assert.equal(existsSync(join(managedPaths(stranger.home).runtimesDir, 'someone-elses-runtime', 'file.txt')), true);
});

// ---------------------------------------------------------------------------------------------------------------------
// F4: every native step is journaled (with its undo) BEFORE its call; a crash after the call is recovered.
// ---------------------------------------------------------------------------------------------------------------------
test('F4 a crash after the first native call (registration added, not yet recorded as done) is undone by the recovery', async () => {
  const w = world();
  const native = mockNative();
  await assert.rejects(w.migrateApi({ crashDuringNative: 1 }, native.run), error => error.crash === true);
  assert.equal(native.registered, true, 'the marketplace was added before the crash');
  const recovered = await recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project });
  assert.equal(recovered.length, 1);
  assert.equal(native.registered, false, 'the recovery removed the registration');
  assert.ok(native.calls.includes('plugin marketplace remove kairo-managed'));
  assert.equal(w.journals()[0].status, 'recovered');
});

test('F4 previous behavior: a crash before a native call ran is recovered without an error, and a failed call is not undone', async () => {
  const w = world();
  const native = mockNative();
  native.crashOnCall = 1;
  await assert.rejects(w.migrateApi({}, native.run), error => error.crash === true);
  assert.equal(native.registered, false, 'the call never ran');
  // Contract change (L2 batch B2, L40): the undo of an intent step has an unknown effect. When it fails the step is needs-reconcile and the
  // recovery is NOT reported as successful; the forward call is never replayed to make the undo succeed.
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project }), error => error.name === 'ManagedUndoIncompleteError' && /marketplace remove/.test(error.message));
  assert.equal(w.journals()[0].status, 'needs-reconcile');
  assert.equal(native.registered, false);

  const failing = world();
  const second = mockNative();
  second.failOn = line => line.startsWith('plugin install');
  await assert.rejects(failing.migrateApi({}, second.run), error => error.rolledBack === true && /plugin install/.test(error.message));
  assert.ok(second.calls.includes('plugin marketplace remove kairo-managed'), 'the completed add is undone');
  assert.ok(!second.calls.some(line => line.startsWith('plugin uninstall')), 'the failed install is not undone');
  assert.equal(second.registered, false);
});

test('F4 a crash after the native call of a deactivation is recovered: the project is re-enabled', async () => {
  const w = world();
  const installed = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json');
  assert.equal(installed.status, 0, installed.stderr);
  const native = mockNative();
  await assert.rejects(deactivateManagedProject({ homeDir: w.home, projectDir: w.project, native: native.run, faultInjection: { crashDuringNative: 1 } }), error => error.crash === true);
  assert.deepEqual(native.calls, ['plugin disable kairo-router@kairo-managed --scope local']);
  const recovered = await recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project });
  assert.equal(recovered.length, 1);
  assert.equal(native.calls.at(-1), 'plugin enable kairo-router@kairo-managed --scope local', 'the recovery replays the undo');
});

// ---------------------------------------------------------------------------------------------------------------------
// F5: restore, recovery and rollback write only inside the managed set, never through a symlink, and refuse the whole restore otherwise.
// ---------------------------------------------------------------------------------------------------------------------
test('F5 a replaced symlinked parent is refused: nothing is written through it, the exit code is 1, the journal stays committed and a repaired home rolls back', () => {
  const w = world();
  const before = w.snapshot();
  assert.equal(w.migrate('--yes').status, 0);
  const agents = join(w.home, '.claude/agents');
  renameSync(agents, `${agents}.real`);
  symlinkSync(w.outside, agents);
  const refused = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /symbolic link/);
  assert.deepEqual(readdirSync(w.outside), [], 'nothing was written through the symlink');
  assert.equal(w.journals().at(-1).status, 'committed', 'the journal is not marked terminal');
  rmSync(agents);
  renameSync(`${agents}.real`, agents);
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0, rolled.stderr);
  assertHomeAsBefore(w, before, 'rollback after the repair');
});

test('F5 a tampered journal is refused before anything is written, removed or run: files outside the managed set, a created runtime elsewhere, a native undo that is not a plugin command', () => {
  const tamper = (mutate, expectError) => {
    const w = world();
    assert.equal(w.migrate('--yes').status, 0);
    const journal = w.journals().at(-1);
    const victim = join(w.outside, 'victim.txt');
    put(victim, 'must survive\n');
    const { path, ...document } = journal;
    mutate(document, { victim, outside: w.outside });
    writeJson(path, document);
    const state = readFileSync(managedPaths(w.home).statePath, 'utf8');
    const callsBefore = w.calls().length;
    const refused = w.kairo('runtime', 'rollback', '--yes', '--json');
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.json.error, expectError);
    assert.equal(readFileSync(victim, 'utf8'), 'must survive\n', 'the file outside the home is untouched');
    assert.deepEqual(readdirSync(w.outside).sort(), ['victim.txt']);
    assert.equal(readFileSync(managedPaths(w.home).statePath, 'utf8'), state, 'the managed state is untouched');
    assert.equal(w.calls().length, callsBefore, 'no claude command ran');
    assert.equal(readJson(path).status, 'committed', 'the journal is not marked terminal');
    for (const file of w.files.removable) assert.equal(existsSync(file), false, 'no pre-image was restored');
  };
  tamper(({ files }, { victim }) => files.push({ path: victim, preImage: 'planted\n' }), /outside the managed set/);
  tamper(({ files }, { victim }) => files.push({ path: victim, preImage: null }), /outside the managed set/);
  tamper((document, { outside }) => { document.createdRuntime = outside; }, /outside the managed set/);
  tamper(document => { document.native.done.push({ argv: ['plugin', 'x'], undo: [['auth', 'logout']] }); }, /not a plugin command/);
});

test('F5 a tampered pending journal blocks the recovery that every install runs first', async () => {
  const w = world();
  await assert.rejects(w.migrateApi({ crashAt: 'native' }), error => error.crash === true);
  const journal = w.journals()[0];
  const victim = join(w.outside, 'victim.txt');
  put(victim, 'must survive\n');
  const { path, ...document } = journal;
  document.files.push({ path: victim, preImage: null });
  writeJson(path, document);
  const refused = w.migrate('--yes', '--json');
  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /outside the managed set/);
  assert.equal(readFileSync(victim, 'utf8'), 'must survive\n');
  assert.equal(readJson(path).status, 'pending', 'the journal is not marked terminal');
});

// ---------------------------------------------------------------------------------------------------------------------
// F6: a native undo failure never ends as a clean rollback or recovery.
// ---------------------------------------------------------------------------------------------------------------------
test('F6 rollback with a failed native undo exits 1 with the errors, keeps the journal undo-incomplete and the retry completes only the missing undo (R3-001)', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const known = join(w.home, '.claude/plugins/known_marketplaces.json');
  const registry = readJson(known);
  writeJson(known, {});
  const failed = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(failed.status, 1, failed.stdout);
  assert.equal(failed.json.applied, false);
  assert.equal(failed.json.action, 'undo-incomplete');
  assert.equal(failed.json.undoErrors.length, 1);
  assert.match(failed.json.undoErrors[0], /plugin marketplace remove kairo-managed/);
  assert.match(failed.json.error, /same command again/, 'the message says that running the command again retries the missing undo');
  const text = w.kairo('runtime', 'rollback', '--yes');
  assert.equal(text.status, 1);
  assert.match(output(text), /marketplace remove kairo-managed/);
  assert.match(text.stderr, /same command again/);
  assert.equal(w.journals().at(-1).status, 'undo-incomplete', 'not a terminal status while an undo is unresolved, and a status the next rollback selects');
  assert.equal(w.journals().at(-1).native.unresolved.length, 1);
  // The cause is fixed: the next rollback retries only the missing undo and completes the rollback.
  writeJson(known, registry);
  const callsBefore = w.calls().length;
  const retried = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(retried.status, 0, retried.stderr + retried.stdout);
  assert.equal(retried.json.action, 'rolled-back');
  assert.equal(retried.json.applied, true);
  assert.deepEqual(w.calls().slice(callsBefore).map(line => line.replace(/^\S+ /, '')).filter(line => /marketplace remove/.test(line)), ['plugin marketplace remove kairo-managed']);
  assert.equal(readJson(known)?.['kairo-managed'], undefined, 'the registration is gone');
  assert.equal(w.journals().at(-1).status, 'rolled-back-by-request');
  assert.equal(w.journals().at(-1).native.unresolved.length, 0);
  assert.equal(w.kairo('runtime', 'rollback', '--yes', '--json').json.action, 'nothing-to-roll-back');
});

test('F6 an undo that keeps failing keeps the journal undo-incomplete on every retry and never exits 0', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  writeJson(join(w.home, '.claude/plugins/known_marketplaces.json'), {});
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
    assert.equal(ran.status, 1, ran.stdout + ran.stderr);
    assert.equal(w.journals().at(-1).status, 'undo-incomplete');
  }
});

test('C3 an explicit project is compared through the canonical project identity: a trailing slash is accepted, another project is refused', async () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const other = join(w.base, 'other-project');
  mkdirSync(other, { recursive: true });
  await assert.rejects(rollbackManagedRuntime({ homeDir: w.home, native: w.fakeNative, projectDir: other }), error => /not bound to the project this command runs in/.test(error.message + (error.violations ?? []).join(' ')));
  assert.equal(w.journals().at(-1).status, 'committed');
  const ran = await rollbackManagedRuntime({ homeDir: w.home, native: w.fakeNative, projectDir: `${w.project}/` });
  assert.equal(ran.action, 'rolled-back');
});

test('F6 recovery with a failed native undo stops, reports the errors and retries the undo before any new migration is planned', async () => {
  const w = world();
  const native = mockNative();
  await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, native.run), error => error.crash === true);
  native.failOn = line => line.startsWith('plugin marketplace remove');
  await assert.rejects(w.migrateApi({}, native.run), error => error.name === 'ManagedUndoIncompleteError' && error.undoErrors.length === 1 && /marketplace remove/.test(error.message));
  assert.equal(w.journals().length, 1, 'no new transaction was planned');
  assert.equal(w.journals()[0].status, 'needs-reconcile', 'the undo of unknown effect is not retried');
  for (const path of w.files.removable) assert.equal(existsSync(path), true, 'the files are back; the legacy agents were not removed again');
  // Contract change (L2 batch B2, L40): the undo of unknown effect is not retried; the next install is refused until it is reconciled.
  native.failOn = null;
  const calls = native.calls.length;
  await assert.rejects(w.migrateApi({}, native.run), error => error.name === 'ManagedUndoIncompleteError');
  assert.equal(native.calls.length, calls, 'no claude command ran');
  assert.equal(w.journals()[0].status, 'needs-reconcile');
  for (const path of w.files.removable) assert.equal(existsSync(path), true, 'then no migration ran');
});

// ---------------------------------------------------------------------------------------------------------------------
// Correction batch B (odd/tasks/l2-global-install.md, L37; the F1-F6 review of b2e1c593e: F1, F5 and F6 failed, F2-F4 passed). One RED test per
// blocker; the F2-F4 tests above are the evidence that those three still hold.
// ---------------------------------------------------------------------------------------------------------------------
test('F1 a file swapped in BETWEEN the ownership comparison and the removal is never deleted: the migration fails, rolls back and the swapped file survives', async () => {
  const w = world();
  const before = w.snapshot();
  const [victim, other] = w.files.removable;
  const swapped = 'my own file, swapped in right after the comparison and before the removal\n';
  let seen = 0;
  await assert.rejects(w.migrateApi({ afterLegacyCompare: path => { seen += 1; if (path === victim) put(victim, swapped); } }),
    error => error.rolledBack === true && /changed after planning/.test(error.message));
  assert.ok(seen > 0, 'the seam between the comparison and the removal ran');
  assert.equal(readFileSync(victim, 'utf8'), swapped, 'the swapped file is back at its path byte for byte');
  assert.equal(readFileSync(other, 'utf8'), before[other], 'the other legacy agent is back byte for byte');
  assert.deepEqual(readdirSync(dirname(victim)).filter(name => name.includes('quarantine')), [], 'no quarantine file is left behind');
  assert.equal(w.journals()[0].status, 'rolled-back');
  assert.deepEqual(w.journals()[0].preserved?.map(entry => entry.path), [victim]);
});

test('F1 a changed file at a removed path is never overwritten by a rollback, even when it carries a Kairo marker: kept byte for byte and reported', () => {
  const w = world();
  const before = w.snapshot();
  const [architect, role] = w.files.removable;
  assert.equal(w.migrate('--yes').status, 0);
  const marked = `${markedLegacy('kairo-architect')}edited by the user after the migration, the marker is still there\n`;
  put(architect, marked);
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  // Contract change (L2 batch B2, S11): a kept path is reported with a non-zero exit; the rest of the transaction is still restored.
  assert.equal(rolled.status, 1, rolled.stderr);
  assert.equal(readFileSync(architect, 'utf8'), marked, 'the changed marked file is not overwritten with the old pre-image');
  assert.deepEqual(rolled.json.preserved?.map(entry => entry.path), [architect], 'it is reported');
  assert.match(rolled.json.preserved[0].reason, /changed/);
  assert.equal(readFileSync(role, 'utf8'), before[role], 'the other legacy agent is restored byte for byte');
  assert.equal(w.journals().at(-1).status, 'rolled-back-by-request');
});

test('F1 previous behavior: a file at a removed path that already holds the exact pre-image is not reported as kept, and every other file is restored', () => {
  const w = world();
  const before = w.snapshot();
  const [architect] = w.files.removable;
  assert.equal(w.migrate('--yes').status, 0);
  put(architect, before[architect]);
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(rolled.json.preserved, undefined);
  assertHomeAsBefore(w, before, 'rollback with the pre-image already in place');
});

test('F5 a symlinked managed state file is refused before anything is written, removed or run', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const state = managedPaths(w.home).statePath;
  const copy = join(w.outside, 'runtime.json');
  put(copy, readFileSync(state, 'utf8'));
  rmSync(state);
  symlinkSync(copy, state);
  const callsBefore = w.calls().length;
  const refused = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(refused.json.refused, true);
  assert.ok(refused.json.violations.some(item => /runtime\.json is a symbolic link/.test(item)), refused.stdout);
  assert.equal(w.calls().length, callsBefore, 'no claude command ran');
  assert.equal(lstatSync(state).isSymbolicLink(), true, 'the state link is untouched');
  assert.equal(readFileSync(copy, 'utf8'), readFileSync(state, 'utf8'));
  assert.equal(w.journals().at(-1).status, 'committed');
  for (const file of w.files.removable) assert.equal(existsSync(file), false, 'no pre-image was restored');
});

test('F5 a symlinked runtime-directory ancestor is refused: the runtime behind the link is not removed and nothing runs', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const { createdRuntime } = w.journals().at(-1);
  const { runtimesDir } = managedPaths(w.home);
  const real = join(w.outside, 'runtimes-real');
  renameSync(runtimesDir, real);
  symlinkSync(real, runtimesDir);
  const callsBefore = w.calls().length;
  const refused = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(refused.status, 1, refused.stdout);
  assert.ok(refused.json.violations.some(item => /symbolic link/.test(item)), refused.stdout);
  assert.equal(existsSync(join(real, basename(createdRuntime))), true, 'the runtime behind the symlinked directory is not removed');
  assert.equal(w.calls().length, callsBefore, 'no claude command ran');
  assert.equal(w.journals().at(-1).status, 'committed');
});

test('F5 a tampered projectDir does not widen the allowed set: a project that is neither the recorded one nor the caller\'s is refused before any write or command', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const { path } = w.journals().at(-1);
  const elsewhere = join(w.outside, 'other-project');
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(path, readFileSync(path, 'utf8').split(w.project).join(elsewhere));
  const callsBefore = w.calls().length;
  const refused = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(refused.json.refused, true);
  assert.ok(refused.json.violations.some(item => /project/.test(item) && /bound/.test(item)), refused.stdout);
  assert.deepEqual(readdirSync(elsewhere), [], 'nothing was written into the named project');
  assert.equal(w.calls().length, callsBefore, 'no claude command ran');
  assert.equal(readJson(path).status, 'committed');
});

test('F6 an intent undo that fails although its call ran is never recovered: the journal is needs-reconcile and no retry repeats the undo', async () => {
  const w = world();
  const native = mockNative();
  await assert.rejects(w.migrateApi({ crashDuringNative: 1 }, native.run), error => error.crash === true);
  assert.equal(native.registered, true, 'the call ran before the crash');
  native.failOn = line => line.startsWith('plugin marketplace remove');
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project }),
    error => error.name === 'ManagedUndoIncompleteError' && error.undoErrors.length === 1 && /marketplace remove/.test(error.undoErrors[0]));
  assert.equal(w.journals()[0].status, 'needs-reconcile', 'never a terminal status while the registration is still there');
  assert.equal(w.journals()[0].undoErrors.length, 1);
  assert.equal(native.registered, true, 'the registration is still there');
  // Contract change (L2 batch B2, L40): with the cause fixed the undo is still not repeated, because its effect is unknown.
  native.failOn = null;
  const calls = native.calls.length;
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project }), error => error.name === 'ManagedUndoIncompleteError');
  assert.equal(native.calls.length, calls, 'no claude command ran');
  assert.equal(native.registered, true, 'left for manual reconciliation');
  assert.equal(w.journals()[0].status, 'needs-reconcile');
});

test('F6 the same through the CLI: a rollback whose intent undo fails exits 1 with the errors and is not reported as recovered', async () => {
  const w = world();
  await assert.rejects(w.migrateApi({ crashDuringNative: 1 }, w.fakeNative), error => error.crash === true);
  const known = join(w.home, '.claude/plugins/known_marketplaces.json');
  const registry = readJson(known);
  assert.ok(registry?.['kairo-managed'], 'the call took effect before the crash');
  const calls = w.calls().length;
  // The marketplace cannot be removed: the registry is read-only for the fake CLI.
  chmodSync(known, 0o444);
  chmodSync(dirname(known), 0o555);
  try {
    const failed = w.kairo('runtime', 'rollback', '--yes', '--json');
    assert.equal(failed.status, 1, failed.stdout);
    assert.equal(failed.json.incomplete, true, failed.stdout);
    assert.equal(w.journals().at(-1).status, 'needs-reconcile');
    assert.ok(w.calls().length > calls, 'the undo was attempted');
  } finally { chmodSync(dirname(known), 0o755); chmodSync(known, 0o644); }
  // Contract change (L2 batch B2, L40): a retry after the cause is fixed does not repeat the undo of unknown effect; it is refused and runs no command.
  const callsBeforeRetry = w.calls().length;
  const retried = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(retried.status, 1, retried.stderr + retried.stdout);
  assert.equal(w.calls().length, callsBeforeRetry, 'no claude command ran');
  assert.equal(w.journals().at(-1).status, 'needs-reconcile');
  assert.ok(readJson(known)?.['kairo-managed'], 'the registration is left for manual reconciliation');
});

// ---------------------------------------------------------------------------------------------------------------------
// Previous behavior that must hold (verifier PASS items): detect writes nothing, preview by default, committed migration resolves, a user file
// at a removed path survives the rollback, the retry after a crash recovers first, nothing prunes journals or runtimes.
// ---------------------------------------------------------------------------------------------------------------------
test('previous behavior: detect and the previews write nothing, the committed migration resolves, the retry after a crash recovers first, and a clean rollback exits 0', async () => {
  const w = world();
  const before = w.snapshot();
  assert.equal(w.kairo('runtime', 'detect', '--json').status, 0);
  assert.equal(w.migrate('--json').json.action, 'preview');
  assert.equal(w.kairo('runtime', 'rollback', '--json').json.action, 'preview');
  assert.deepEqual(w.snapshot(), before);
  assert.deepEqual(w.calls(), []);
  await assert.rejects(w.migrateApi({ crashAt: 'wrappers' }), error => error.crash === true);
  const retried = w.migrate('--yes', '--json');
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(retried.json.recovered.length, 1);
  assert.equal(resolution(w.home), 'valid');
  const journals = w.journals().map(journal => journal.path);
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0);
  assert.equal(rolled.json.undoErrors?.length ?? 0, 0);
  assert.deepEqual(w.journals().map(journal => journal.path), journals, 'no journal is pruned');
});

// ---------------------------------------------------------------------------------------------------------------------
// Batch B2 (L2 S11, L40): binding to the recorded project, post-image conflicts, old journals, and undo without unknown-effect replay.
// One RED test per rule; the F2-F4 tests above pin their guarantees.
// ---------------------------------------------------------------------------------------------------------------------
const kairoIn = (w, cwd, ...args) => spawnSync(process.execPath, [resolve(repoRoot, 'bin/kairo.js'), ...args], { cwd, env: w.env, encoding: 'utf8' });

test('B2-1 a journal of project A recovered from project B is refused before any write: exit 1, nothing changes, the journal stays committed', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const other = join(w.base, 'other-project');
  mkdirSync(join(other, '.claude'), { recursive: true });
  const before = w.snapshot();
  const callsBefore = w.calls().length;
  const ran = kairoIn(w, other, 'runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  const json = JSON.parse(ran.stdout);
  assert.equal(json.refused, true);
  assert.equal(json.applied, false);
  assert.ok(json.violations.some(item => /bound/.test(item)), ran.stdout);
  assert.deepEqual(w.snapshot(), before, 'no file of either project was written');
  assert.deepEqual(readdirSync(other).sort(), ['.claude'], 'the other project was not touched');
  assert.equal(w.journals().at(-1).status, 'committed');
  assert.equal(w.calls().length, callsBefore, 'no claude command ran from project B');
});

test('B2-2 a journal whose projectDir names a project with a false plugin key is refused: that project is never written', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const victim = join(w.base, 'victim');
  put(join(victim, '.claude/settings.local.json'), `${JSON.stringify({ enabledPlugins: { 'kairo-router@kairo-managed': false } }, null, 2)}\n`);
  const victimBefore = readFileSync(join(victim, '.claude/settings.local.json'), 'utf8');
  const { path } = w.journals().at(-1);
  writeFileSync(path, readFileSync(path, 'utf8').split(w.project).join(victim));
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 1, ran.stdout);
  assert.equal(ran.json.refused, true);
  assert.equal(readFileSync(join(victim, '.claude/settings.local.json'), 'utf8'), victimBefore, 'the victim settings are untouched');
  assert.equal(readJson(path).status, 'committed');
});

test('B2-3 a forged path in the journal JSON is ignored: the journal is written only to its own directory entry', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const [journal] = w.journals();
  const forged = join(w.base, 'forged-journal.json');
  writeJson(journal.path, { ...journal, path: forged });
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(existsSync(forged), false, 'nothing was written to the forged path');
  assert.equal(w.journals().at(-1).status, 'rolled-back-by-request');
});

test('B2-4 a settings file edited after the migration is preserved byte for byte, reported, and the rollback exits 1', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const settings = join(w.project, '.claude/settings.local.json');
  const edited = `${JSON.stringify({ enabledPlugins: { 'user-owned@elsewhere': true }, mine: 1 }, null, 2)}\n`;
  put(settings, edited);
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.equal(readFileSync(settings, 'utf8'), edited, 'the later user edit is kept');
  assert.ok(ran.json.preserved?.some(entry => entry.path === settings), ran.stdout);
});

test('B2-5 a symlink placed at a journaled path is refused as a whole (F5 guard): nothing is written or followed, the symlink and its target are untouched', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const settings = join(w.project, '.claude/settings.local.json');
  const target = join(w.outside, 'user-file.json');
  put(target, '{"mine":true}\n');
  rmSync(settings);
  symlinkSync(target, settings);
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.equal(ran.json.refused, true);
  assert.ok(ran.json.violations.some(item => /symbolic link/.test(item)), ran.stdout);
  assert.equal(lstatSync(settings).isSymbolicLink(), true, 'the symlink is kept, not removed');
  assert.equal(readFileSync(target, 'utf8'), '{"mine":true}\n', 'its target is untouched');
  assert.equal(w.journals().at(-1).status, 'committed');
});

test('B2-6 previous behavior: a created path the user deleted after the migration is nothing to restore; the rollback exits 0 and leaves no settings file', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const settings = join(w.project, '.claude/settings.local.json');
  rmSync(settings);
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(existsSync(settings), false, 'the rollback leaves no settings file behind');
});

test('B3 a journal written before the binding and post-image evidence is refused by the rollback with needs-reconcile and names the journal', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const [journal] = w.journals();
  const legacy = { ...journal, path: undefined };
  for (const key of ['evidence', 'projectKey', 'scope']) delete legacy[key];
  writeJson(journal.path, legacy);
  const before = w.snapshot();
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.equal(ran.json.refused, true);
  assert.ok(ran.json.violations.some(item => /needs-reconcile/.test(item) && item.includes(journal.path)), ran.stdout);
  assert.deepEqual(w.snapshot(), before, 'nothing was restored, removed or run');
});

test('B4 a failed undo is never replayed as a forward call: the step is needs-reconcile, the forward call is not repeated and the retry does not repeat the undo', async () => {
  const w = world();
  const native = mockNative();
  await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, native.run), error => error.crash === true);
  native.failOn = line => line.startsWith('plugin marketplace remove');
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project }), error => error.name === 'ManagedUndoIncompleteError' && /marketplace remove/.test(error.message));
  const removesAfterFirst = native.calls.filter(line => line.startsWith('plugin marketplace remove')).length;
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project }), error => error.name === 'ManagedUndoIncompleteError');
  assert.equal(native.calls.filter(line => line.startsWith('plugin marketplace add')).length, 1, 'the forward call was never replayed');
  assert.equal(native.calls.filter(line => line.startsWith('plugin marketplace remove')).length, removesAfterFirst, 'the failed undo was not repeated');
  const [journal] = w.journals();
  assert.equal(journal.status, 'needs-reconcile');
  assert.equal(journal.native.unresolved.length, 1);
  assert.equal(journal.native.unresolved[0].argv.join(' '), 'plugin marketplace remove kairo-managed');
});

test('B4b (L52, F6) a failed undo keeps what its recovery needs: the registration remains, so the runtime and receipt the transaction created are kept, and a retry makes no native call and no cleanup', async () => {
  const w = world();
  const native = mockNative();
  await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, native.run), error => error.crash === true);
  assert.equal(native.registered, true, 'the marketplace is registered by the interrupted transaction');
  const [pending] = w.journals();
  assert.ok(pending.createdRuntime, 'the transaction created its runtime');
  const receipt = `${pending.createdRuntime}.receipt.json`;
  assert.ok(existsSync(pending.createdRuntime) && existsSync(receipt), 'the runtime and its receipt exist before the recovery');
  native.failOn = line => line.startsWith('plugin marketplace remove');
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project }), error => error.name === 'ManagedUndoIncompleteError');
  // The undo of the registration did not take effect: the registration still points at the runtime, so the runtime and its receipt must still be there.
  assert.equal(native.registered, true, 'the registration remains');
  assert.ok(existsSync(pending.createdRuntime), 'the runtime the registration points at is kept');
  assert.ok(existsSync(receipt), 'its receipt is kept');
  const [journal] = w.journals();
  assert.equal(journal.status, 'needs-reconcile');
  assert.equal(journal.createdRuntime, pending.createdRuntime, 'the journal still names the runtime a later reconcile must remove');
  const after = { calls: native.calls.length, files: w.snapshot() };
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project }), error => error.name === 'ManagedUndoIncompleteError');
  assert.equal(native.calls.length, after.calls, 'the retry made no native call');
  assert.deepEqual(w.snapshot(), after.files, 'the retry did no cleanup');
  assert.ok(existsSync(pending.createdRuntime) && existsSync(receipt));
});

test('B4c (L52, F6) previous behavior: when every undo succeeds the recovery still removes the runtime and receipt the transaction created', async () => {
  const w = world();
  const native = mockNative();
  await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, native.run), error => error.crash === true);
  const [pending] = w.journals();
  await recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project });
  assert.equal(native.registered, false);
  assert.equal(existsSync(pending.createdRuntime), false);
  assert.equal(existsSync(`${pending.createdRuntime}.receipt.json`), false);
  assert.equal(w.journals()[0].status, 'recovered');
});

test('B5 a crash inside an undo never repeats it: the next recovery marks the step needs-reconcile without calling claude for it', async () => {
  const w = world();
  const native = mockNative();
  await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, native.run), error => error.crash === true);
  const dying = async argv => {
    if (argv.join(' ') === 'plugin marketplace remove kairo-managed') { native.calls.push(argv.join(' ')); const dead = new Error('the process died inside the undo'); dead.crash = true; throw dead; }
    return native.run(argv);
  };
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: dying, projectDir: w.project }), error => error.crash === true);
  const callsAfterCrash = native.calls.length;
  await assert.rejects(recoverManagedRuntime({ homeDir: w.home, native: native.run, projectDir: w.project }), error => error.name === 'ManagedUndoIncompleteError');
  assert.equal(native.calls.length, callsAfterCrash, 'the undo whose effect is unknown was not repeated');
  assert.equal(w.journals()[0].status, 'needs-reconcile');
});

test('B6 integration: migrate, interrupted at revalidate, recovered by the rollback command, then nothing left to roll back; the home is as before', () => {
  const w = world();
  const before = w.snapshot();
  const native = mockNative();
  return (async () => {
    await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, w.fakeNative), error => error.crash === true);
    const recovered = w.kairo('runtime', 'rollback', '--yes', '--json');
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.equal(recovered.json.recovered.length, 1);
    assertHomeAsBefore(w, before, 'integration after recovery');
    assert.equal(w.kairo('runtime', 'rollback', '--yes', '--json').json.action, 'nothing-to-roll-back');
    assert.equal(native.calls.length, 0);
  })();
});

const crashInsideStep = () => Object.assign(new Error('simulated process death inside the step'), { crash: true });

test('C1 recovery restores a removal made before the legacy step settled', async () => {
  const w = world();
  const before = w.snapshot();
  let seen = 0;
  await assert.rejects(w.migrateApi({ afterLegacyCompare: () => { if (++seen === 2) throw crashInsideStep(); } }, w.fakeNative), /simulated process death/);
  const removed = w.files.removable.find(path => !existsSync(path));
  assert.ok(removed, 'first removal finished before the process died');
  const [pending] = w.journals();
  const entry = pending.files.find(file => file.path === removed);
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 0, output(ran));
  assert.equal(existsSync(removed), true, 'recovery recreated the removed file');
  assert.equal(readFileSync(removed, 'utf8'), before[removed]);
  assert.ok(entry.intent, "the journal carries file intent before settling");
  assert.match(entry.intent.preImage.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(entry.intent.postImage, { kind: 'absent' });
  assert.ok(entry.intent.quarantine.startsWith(removed + '.kairo-quarantine-'));
  assert.equal(entry.postImage, undefined, 'no sampled post-image was recorded');
  assert.deepEqual(ran.json.recovered, [pending.path]);
  assert.equal(w.journals()[0].status, 'recovered');
});

test('C1 recovery restores a known rewrite without a sampled post-image', async () => {
  const w = world();
  const before = readFileSync(w.files.wrapper, 'utf8');
  await assert.rejects(w.migrateApi({ crashAt: 'native' }), /simulated crash/);
  const [pending] = w.journals();
  const wrapper = pending.files.find(file => file.path === w.files.wrapper);
  delete wrapper.postImage;
  writeJson(pending.path, pending);
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 0, output(ran));
  assert.equal(readFileSync(w.files.wrapper, 'utf8'), before);
  assert.match(wrapper.intent.postImage.sha256, /^[a-f0-9]{64}$/);
  assert.equal(w.journals()[0].status, 'recovered');
});

test('C1 recovery releases a journaled quarantine but never overwrites an indeterminate path', async () => {
  const w = world();
  const before = w.snapshot();
  let held, victim;
  await assert.rejects(w.migrateApi({ afterLegacyCompare: path => {
    victim = path;
    held = w.journals()[0].files.find(file => file.path === path).intent?.quarantine;
    if (held) renameSync(path, held);
    throw crashInsideStep();
  } }, w.fakeNative), /simulated process death/);
  const changed = w.files.removable.find(path => path !== victim);
  const edited = 'not a journaled pre-image or intended post-image\n';
  put(changed, edited);
  const [pending] = w.journals();
  const ran = w.kairo('runtime', 'rollback', '--yes');
  assert.equal(ran.status, 1, output(ran));
  assert.match(ran.stderr, /needs-reconcile/);
  assert.ok(ran.stderr.includes(changed) && ran.stderr.includes(pending.path), ran.stderr);
  assert.equal(readFileSync(changed, 'utf8'), edited);
  assert.equal(readFileSync(victim, 'utf8'), before[victim]);
  assert.equal(existsSync(held), false);
  assert.equal(w.journals()[0].status, 'needs-reconcile');
  assert.deepEqual(w.journals()[0].preserved.map(entry => entry.path), [changed]);
});

test('C2 recovery reports every preserved path from a pre-intent journal, exits 1, and is terminal', async () => {
  const w = world();
  await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, w.fakeNative), /simulated crash/);
  const [pending] = w.journals();
  for (const file of pending.files) {
    // Before intents, a completed deterministic step sampled and stored its post-image.
    if (file.intent?.started && file.intent.postImage) file.postImage = file.intent.postImage;
    delete file.intent;
  }
  writeJson(pending.path, pending);
  for (const path of w.files.removable) put(path, 'a later edit\n');
  const ran = w.kairo('runtime', 'rollback', '--yes');
  assert.equal(ran.status, 1, output(ran));
  for (const path of w.files.removable) {
    assert.ok(output(ran).includes(path), output(ran));
    assert.equal(readFileSync(path, 'utf8'), 'a later edit\n');
  }
  assert.equal(w.journals()[0].status, 'recovered');
  assert.deepEqual(w.journals()[0].preserved.map(entry => entry.path).sort(), [...w.files.removable].sort());
  assert.equal(w.kairo('runtime', 'rollback', '--yes').status, 0);
});

test('C2 recovery refuses a historical undo-incomplete journal and explains manual reconciliation', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const [journal] = w.journals();
  writeJson(journal.path, { ...journal, status: 'undo-incomplete', undoErrors: ['interrupted native undo'] });
  const calls = w.calls();
  const ran = w.kairo('runtime', 'rollback', '--yes');
  assert.equal(ran.status, 1, output(ran));
  assert.ok(ran.stderr.includes(journal.path), ran.stderr);
  assert.match(ran.stderr, /interrupted native undo/);
  assert.match(ran.stderr, /archive the journal/i);
  assert.deepEqual(w.calls(), calls, 'no unverified undo was replayed');
  assert.equal(w.journals()[0].status, 'undo-incomplete');
});

test('C2 a later settings edit on rollback is terminal and does not block subsequent managed commands', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const settings = join(w.project, '.claude/settings.local.json');
  const edited = JSON.stringify({ ...readJson(settings), mine: 42 }) + '\n';
  put(settings, edited);
  const calls = w.calls();
  const ran = w.kairo('runtime', 'rollback', '--yes');
  assert.equal(ran.status, 1, output(ran));
  assert.ok(output(ran).includes(settings), output(ran));
  assert.equal(readFileSync(settings, 'utf8'), edited);
  assert.deepEqual(w.calls(), calls, 'native did not rewrite the edit');
  const [journal] = w.journals();
  assert.equal(journal.status, 'rolled-back-by-request');
  assert.ok(!journal.native.unresolved?.length);
  assert.ok(journal.preserved.some(entry => entry.path === settings));
  assert.equal(w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes').status, 0);
  assert.equal(w.migrate('--yes').status, 0);
  assert.equal(w.kairo('runtime', 'deactivate', '--yes').status, 0);
  assert.equal(w.kairo('runtime', 'rollback', '--yes').status, 0);
  assert.equal(readJson(settings).mine, 42);
});

test('C3 rollback accepts the canonical project identity of an install with a trailing slash', () => {
  const w = world();
  assert.equal(w.migrate('--yes', '--project', w.project + '/').status, 0);
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 0, output(ran));
  assert.equal(ran.json.applied, true);
  assert.equal(w.journals()[0].status, 'rolled-back-by-request');
});

test('C1 repairing an existing receipt is journaled before it is rewritten', async () => {
  const w = world();
  const install = () => w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json');
  const first = install();
  assert.equal(first.status, 0, output(first));
  const receipt = first.json.runtimeRoot + '.receipt.json';
  const before = '{"audit":"previous receipt bytes"}\n';
  put(receipt, before);
  await assert.rejects(w.migrateApi({ crashAt: 'state' }, w.fakeNative), /simulated crash/);
  const pending = w.journals().at(-1);
  assert.equal(pending.status, 'pending');
  const receiptEntry = pending.files.find(file => file.path === receipt);
  assert.ok(receiptEntry?.intent.started, 'the receipt rewrite has a durable intent');
  assert.notEqual(readFileSync(receipt, 'utf8'), before, 'the runtime step rewrote the receipt');
  const recovered = await recoverManagedRuntime({ homeDir: w.home, projectDir: w.project, native: w.fakeNative });
  assert.deepEqual(recovered, [pending.path]);
  assert.equal(readFileSync(receipt, 'utf8'), before);
  assert.equal(w.journals().at(-1).status, 'recovered');
});
