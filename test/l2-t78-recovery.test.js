// L2 T7/T8 correction batch (odd/tasks/l2-global-install.md, L32; independent verifier findings F1-F6 on the migration, recovery and
// rollback of the managed runtime). One RED test per finding through the public interfaces: installManagedRuntime with its fault-injection
// seams and the migration option, recoverManagedRuntime, deactivateManagedProject and the `kairo runtime` CLI. Isolated temp homes only, a
// real packed archive of HEAD and a fake claude CLI: the real HOME, ~/.harness, ~/.claude and ~/.codex are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import { deactivateManagedProject, installManagedRuntime, managedPaths, recoverManagedRuntime, resolveKairoCli } from '../src/global/runtime/managed-runtime.js';
import { detectLegacyInstall, ownsLegacyAgent } from '../src/global/runtime/legacy-migration.js';
import { renderKitAgent, KIT_AGENTS } from '../src/global/hosts/claude-kit.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { markerText } from '../src/global/hosts/render.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-t78-'));
console.log(`l2 t78 scratch: ${scratch}`);
test.after(() => rm(scratch, { recursive: true, force: true }));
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
  const recovered = await recoverManagedRuntime({ homeDir: w.home, native: native.run });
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
  const recovered = await recoverManagedRuntime({ homeDir: w.home, native: native.run });
  assert.equal(recovered.length, 1, 'the undo of a call that never ran may fail; the recovery still completes');
  assert.equal(w.journals()[0].status, 'recovered');
  assert.equal(w.journals()[0].undoErrors, undefined);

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
  const recovered = await recoverManagedRuntime({ homeDir: w.home, native: native.run });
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
test('F6 rollback with a failed native undo exits 1 with the errors, keeps the journal undo-incomplete and the retry completes only the missing undo', () => {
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
  const text = w.kairo('runtime', 'rollback', '--yes');
  assert.equal(text.status, 1);
  assert.match(output(text), /marketplace remove kairo-managed/);
  assert.equal(w.journals().at(-1).status, 'undo-incomplete', 'not a terminal status while an undo is missing');
  assert.equal(w.journals().at(-1).undoErrors.length, 1);
  // The cause is fixed: the retry runs only the undo that did not succeed.
  writeJson(known, registry);
  const callsBefore = w.calls().length;
  const retried = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(retried.status, 0, retried.stderr + retried.stdout);
  assert.equal(w.calls().length - callsBefore, 1, 'only the failed undo ran again');
  assert.equal(w.journals().at(-1).status, 'rolled-back-by-request');
  assert.equal(resolution(w.home), 'legacy-unmigrated');
  assert.equal(w.kairo('runtime', 'rollback', '--yes', '--json').json.action, 'nothing-to-roll-back');
});

test('F6 recovery with a failed native undo stops, reports the errors and retries the undo before any new migration is planned', async () => {
  const w = world();
  const native = mockNative();
  await assert.rejects(w.migrateApi({ crashAt: 'revalidate' }, native.run), error => error.crash === true);
  native.failOn = line => line.startsWith('plugin marketplace remove');
  await assert.rejects(w.migrateApi({}, native.run), error => error.name === 'ManagedUndoIncompleteError' && error.undoErrors.length === 1 && /marketplace remove/.test(error.message));
  assert.equal(w.journals().length, 1, 'no new transaction was planned');
  assert.equal(w.journals()[0].status, 'undo-incomplete');
  for (const path of w.files.removable) assert.equal(existsSync(path), true, 'the files are back; the legacy agents were not removed again');
  native.failOn = null;
  const retried = await w.migrateApi({}, native.run);
  assert.equal(retried.action, 'migrate');
  assert.equal(retried.recovered.length, 1, 'the undo was retried first');
  assert.equal(w.journals()[0].status, 'recovered');
  for (const path of w.files.removable) assert.equal(existsSync(path), false, 'then the migration ran');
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
