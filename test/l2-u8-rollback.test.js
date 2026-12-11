// L2 U8 (odd/tasks/l2-global-install.md T8, S1, S6, S8): rollback and per-project deactivation of the managed runtime.
// Everything reuses the managed journal (managed-runtime.js): `runtime rollback` restores the last committed transaction (a migration
// included) from its journaled pre-images, an interrupted transaction is recovered by the next install or rollback, and historical
// journals are never pruned. Isolated temp homes only, real packed archives and a fake claude CLI: the real HOME, ~/.harness, ~/.claude
// and ~/.codex are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import { deactivateManagedProject, inspectManagedRuntime, installManagedRuntime, managedPaths, resolveKairoCli } from '../src/global/runtime/managed-runtime.js';
import { detectLegacyInstall, ownsLegacyAgent } from '../src/global/runtime/legacy-migration.js';
import { renderKitAgent, KIT_AGENTS } from '../src/global/hosts/claude-kit.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { markerText } from '../src/global/hosts/render.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-u8-'));
console.log(`l2 u8 scratch: ${scratch}`);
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
  const home = join(base, 'home'), project = join(base, 'project'), other = join(base, 'other'), bin = join(base, 'bin'), prefixBin = join(home, '.local', 'bin');
  for (const dir of [home, project, other, bin]) mkdirSync(dir, { recursive: true });
  put(join(bin, 'claude'), FAKE_CLAUDE); chmodSync(join(bin, 'claude'), 0o755);
  const env = { ...process.env, HOME: home, PATH: `${prefixBin}:${bin}:${process.env.PATH}` };
  for (const key of ['HARNESS_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KAIRO_HOST', 'CLAUDECODE', 'CODEX_THREAD_ID']) delete env[key];
  const files = { removable: [], builder: join(home, '.claude/agents/kairo-builder.md'), userAgent: join(home, '.claude/agents/my-own-agent.md'),
    foreignAlias: join(home, '.claude/agents/kairo-test-runner.md'), claudeMd: join(home, '.claude/CLAUDE.md'), settings: join(home, '.claude/settings.json'),
    wrapper: join(project, '.claude/agents/kairo-codex.md'), cli: join(prefixBin, 'kairo'), otherSettings: join(other, '.claude/settings.local.json') };
  put(files.cli, '#!/bin/sh\necho legacy kairo\n'); chmodSync(files.cli, 0o755);
  writeJson(join(home, '.claude/plugins/installed_plugins.json'), { version: 2, plugins: { 'kairo-router@kairo': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/kairo/kairo-router/0.9.3'), version: '0.9.3' }] } });
  for (const name of ['kairo-architect', NON_BASELINE]) { const path = join(home, `.claude/agents/${name}.md`); put(path, markedLegacy(name)); files.removable.push(path); }
  put(files.builder, renderKitAgent('kairo-builder').content);
  put(files.userAgent, '---\nname: my-own-agent\n---\nuser agent\n');
  put(files.foreignAlias, '---\nname: kairo-test-runner\n---\nmine, no Kairo marker\n');
  put(files.claudeMd, `# My rules\n\n${GENTLE}`);
  put(files.settings, '{\n  "theme": "dark"\n}\n');
  put(files.wrapper, renderWrapperAgent('codex').content);
  put(files.otherSettings, '{\n  "enabledPlugins": { "kairo-router@kairo": true }\n}\n');
  const kairo = (...args) => {
    const ran = spawnSync(process.execPath, [resolve(repoRoot, 'bin/kairo.js'), ...args], { cwd: project, env, encoding: 'utf8' });
    let json = null;
    if (args.includes('--json') && ran.stdout.trim()) { try { json = JSON.parse(ran.stdout); } catch { json = null; } }
    return { ...ran, json };
  };
  // Every file under the home and the projects; the journals are history, not part of "the home as before".
  const snapshot = ({ journals = false } = {}) => {
    const out = {};
    const walk = dir => { for (const name of existsSync(dir) ? readdirSync(dir) : []) { const p = join(dir, name); if (statSync(p).isDirectory()) walk(p); else if (journals || !p.startsWith(managedPaths(home).journalDir)) out[p] = readFileSync(p, 'utf8'); } };
    walk(home); walk(project); walk(other);
    return out;
  };
  const calls = () => existsSync(join(home, 'claude-calls.log')) ? readFileSync(join(home, 'claude-calls.log'), 'utf8').trim().split('\n') : [];
  const migrate = (...extra) => kairo('runtime', 'migrate', '--archive', dist.archivePath, '--receipt', dist.receiptPath, ...extra);
  const migrateApi = async (faultInjection, native = async () => {}) => {
    const detected = await detectLegacyInstall({ homeDir: home, projectDir: project, env, packageVersion });
    return installManagedRuntime({ homeDir: home, archivePath: dist.archivePath, receiptPath: dist.receiptPath, projectDir: project, native, faultInjection,
      migration: { removals: detected.agents.remove, owned: ownsLegacyAgent } });
  };
  // The fake claude CLI itself as the in-process runner: a crash in the API is then recovered through the CLI against the same registry (a no-op
  // runner would leave an undo the fake cannot perform, which the recovery now reports instead of swallowing).
  const fakeNative = (argv, { cwd }) => {
    const ran = spawnSync(join(bin, 'claude'), argv, { cwd, env, encoding: 'utf8' });
    if (ran.status !== 0) throw new Error(ran.stderr.trim() || `claude exited ${ran.status}`);
  };
  return { home, project, other, env, files, kairo, snapshot, calls, migrate, migrateApi, fakeNative };
}
const resolution = home => { try { return resolveKairoCli({ homeDir: home, allowAbsent: true }).state; } catch (error) { return `throws:${error.state}`; } };
const journalFiles = home => readdirSync(managedPaths(home).journalDir).sort();


// An earlier commit with the same locked dependencies as HEAD, packed as the "previous runtime" of an update (same helper as managed-install.test.js).
function earlierCommitWithSameDependencies() {
  const git = args => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const shape = rev => {
    const lock = git(['rev-parse', `${rev}:pnpm-lock.yaml`]);
    const pkg = git(['show', `${rev}:package.json`]);
    if (lock.status !== 0 || pkg.status !== 0) return null;
    const { dependencies, optionalDependencies } = JSON.parse(pkg.stdout);
    return `${lock.stdout.trim()}|${JSON.stringify({ dependencies, optionalDependencies })}`;
  };
  const head = shape('HEAD');
  const found = git(['rev-list', '--skip=1', '-n', '500', 'HEAD']).stdout.split('\n').filter(Boolean).find(rev => shape(rev) === head);
  assert.ok(found, 'an earlier commit with the same locked dependencies as HEAD is needed (fetch full history)');
  return found;
}
const v1 = await packManagedDistribution({ repoRoot, ref: earlierCommitWithSameDependencies(), outDir: join(scratch, 'dist-v1') });
// What the fake claude CLI and the rolled-back transaction legitimately leave behind besides the user's files.
const FAKE_ARTIFACTS = home => new Set([join(home, 'claude-calls.log'), join(home, '.claude/plugins/known_marketplaces.json')]);
const assertHomeAsBefore = (w, before, label) => {
  const after = w.snapshot();
  for (const [path, bytes] of Object.entries(before)) assert.equal(after[path], bytes, `${label}: ${path} restored byte for byte`);
  for (const path of Object.keys(after).filter(path => !(path in before))) {
    assert.ok(FAKE_ARTIFACTS(w.home).has(path), `${label}: unexpected new file ${path}`);
  }
};

test('R1 rollback after a committed migration restores the pre-migration home byte for byte and the home resolves as before (pins runtime-cli.js rollback, managed-runtime.js:354)', () => {
  const w = world();
  const before = w.snapshot();
  assert.equal(resolution(w.home), 'legacy-unmigrated');
  assert.equal(w.migrate('--yes').status, 0);
  assert.equal(resolution(w.home), 'valid');
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(rolled.json.action, 'rolled-back');
  assert.equal(rolled.json.restoredRuntimeRoot, null, 'there was no previous managed runtime');
  assertHomeAsBefore(w, before, 'rollback');
  for (const path of w.files.removable) assert.equal(existsSync(path), true, `${path} is back`);
  assert.equal(resolution(w.home), 'legacy-unmigrated', 'the legacy-unmigrated fallback applies again');
  assert.equal(inspectManagedRuntime({ homeDir: w.home }).state, 'absent');
  assert.equal(readFileSync(w.files.otherSettings, 'utf8'), before[w.files.otherSettings], 'another project is untouched');
  // A second rollback has nothing left to undo and changes nothing.
  const again = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(again.json.action, 'nothing-to-roll-back');
  assertHomeAsBefore(w, before, 'second rollback');
});

test('R1 a migration over an existing managed install rolls back to that install: previous state, wrappers and agents exactly, previous runtime kept', () => {
  const w = world();
  const install = w.kairo('runtime', 'install', '--archive', v1.archivePath, '--receipt', v1.receiptPath, '--yes', '--json');
  assert.equal(install.status, 0, install.stderr);
  const afterInstall = w.snapshot();
  const state = readFileSync(managedPaths(w.home).statePath, 'utf8');
  const migrated = w.kairo('runtime', 'migrate', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json');
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.equal(migrated.json.action, 'migrate');
  assert.notEqual(readFileSync(managedPaths(w.home).statePath, 'utf8'), state);
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(rolled.json.restoredRuntimeRoot, install.json.runtimeRoot);
  assert.equal(readFileSync(managedPaths(w.home).statePath, 'utf8'), state, 'the managed state is the one before the migration');
  const after = w.snapshot();
  for (const [path, bytes] of Object.entries(afterInstall)) {
    if (path === join(w.home, '.claude/plugins/known_marketplaces.json') || path === join(w.home, '.claude/plugins/installed_plugins.json') || path === join(w.home, 'claude-calls.log')) continue;
    assert.equal(after[path], bytes, `${path} restored byte for byte`);
  }
  assert.equal(resolveKairoCli({ homeDir: w.home }).runtimeRoot, install.json.runtimeRoot, 'the home resolves to the previous runtime');
  assert.equal(existsSync(install.json.runtimeRoot), true, 'the previous runtime is kept');
  assert.equal(existsSync(migrated.json.runtimeRoot), false, 'only the runtime the migration created is removed');
});

test('R5 rollback previews by default: nothing is written, no claude command runs, the journals stay (pins runtime-cli.js:211-217)', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const before = w.snapshot({ journals: true });
  const calls = w.calls().length;
  for (const args of [['runtime', 'rollback'], ['runtime', 'rollback', '--json']]) {
    const preview = w.kairo(...args);
    assert.equal(preview.status, 0, preview.stderr);
    if (args.includes('--json')) { assert.equal(preview.json.action, 'preview'); assert.equal(preview.json.applied, false); }
    else assert.match(preview.stdout, /Nothing was changed\. Run again with --yes/);
  }
  assert.deepEqual(w.snapshot({ journals: true }), before, 'the preview writes nothing');
  assert.equal(w.calls().length, calls, 'the preview runs no claude command');
  assert.equal(resolution(w.home), 'valid');
});

test('R2 nothing prunes the journals or the runtime while a migration is the latest committed action; they outlive a rollback as history', () => {
  const w = world();
  const migrated = w.migrate('--yes', '--json');
  assert.equal(migrated.status, 0, migrated.stderr);
  const journal = migrated.json.journal;
  const journalBytes = readFileSync(journal, 'utf8');
  const files = journalFiles(w.home);
  // Everything that can run afterwards without changing the committed migration must leave its journal and its runtime alone.
  for (const args of [['runtime', 'status'], ['runtime', 'detect'], ['status'], ['doctor'], ['sync'], ['sync', '--dry-run'], ['setup', '--yes']]) {
    w.kairo(...args);
    assert.deepEqual(journalFiles(w.home), files, `${args.join(' ')} keeps every journal`);
    assert.equal(readFileSync(journal, 'utf8'), journalBytes, `${args.join(' ')} keeps the migration journal as written`);
    assert.equal(existsSync(migrated.json.runtimeRoot), true, `${args.join(' ')} keeps the runtime`);
  }
  const again = w.migrate('--yes', '--json');
  assert.equal(again.json.action, 'unchanged');
  assert.deepEqual(journalFiles(w.home), files, 'a repeated migration writes no journal and removes none');
  // The rollback marks the journal, never deletes it: the pre-images stay as history.
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.deepEqual(journalFiles(w.home), files, 'a rollback keeps its journal');
  const kept = readJson(journal);
  assert.equal(kept.status, 'rolled-back-by-request');
  for (const path of w.files.removable) assert.ok(kept.files.some(file => file.path === path && typeof file.preImage === 'string'), `the pre-image of ${path} is kept`);
});

test('R3 a failed migration at any step leaves the home as before and resolving through the legacy-unmigrated fallback', async () => {
  for (const failAt of ['state', 'legacy', 'codex', 'wrappers', 'native', 'validate']) {
    const w = world();
    const before = w.snapshot();
    await assert.rejects(w.migrateApi({ failAt }), error => error.rolledBack === true && new RegExp(`simulated failure at ${failAt}`).test(error.message));
    assertHomeAsBefore(w, before, `failure at ${failAt}`);
    assert.equal(resolution(w.home), 'legacy-unmigrated', `failure at ${failAt}`);
    const kept = journalFiles(w.home);
    assert.equal(kept.length, 1, `failure at ${failAt}: the journal is kept`);
    assert.equal(readJson(join(managedPaths(w.home).journalDir, kept[0])).status, 'rolled-back');
  }
});

test('R3 a crash between steps is recovered by the existing recovery path (runtime rollback --yes, or the next migrate --yes); the retired fallback returns only until then', async () => {
  for (const crashAt of ['state', 'legacy', 'codex', 'wrappers', 'native', 'validate']) {
    const w = world();
    const before = w.snapshot();
    await assert.rejects(w.migrateApi({ crashAt }, w.fakeNative), error => error.crash === true);
    // Before the state is written the home has managed files and no state: it fails closed (L5), never falls back silently.
    assert.equal(resolution(w.home), crashAt === 'state' ? 'throws:lost' : 'valid', `crash at ${crashAt}`);
    const recovered = w.kairo('runtime', 'rollback', '--yes', '--json');
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(recovered.json.recovered.length, 1, `crash at ${crashAt}: one transaction recovered`);
    assertHomeAsBefore(w, before, `crash at ${crashAt}`);
    assert.equal(resolution(w.home), 'legacy-unmigrated', `crash at ${crashAt}`);
    assert.equal(readJson(recovered.json.recovered[0]).status, 'recovered', 'the journal is kept and marked');
  }
  for (const crashAt of ['state', 'legacy', 'codex', 'wrappers', 'native', 'validate']) {
    const w = world();
    await assert.rejects(w.migrateApi({ crashAt }, w.fakeNative), error => error.crash === true);
    const retried = w.migrate('--yes', '--json');
    assert.equal(retried.status, 0, retried.stderr);
    assert.equal(retried.json.recovered.length, 1, `retry after a crash at ${crashAt} recovers first`);
    assert.equal(retried.json.action, 'migrate');
    assert.equal(resolution(w.home), 'valid');
    for (const path of w.files.removable) assert.equal(existsSync(path), false, `retry after a crash at ${crashAt} removes ${path}`);
    assert.deepEqual(retried.json.removed.map(entry => entry.path).sort(), [...w.files.removable].sort(), `retry after a crash at ${crashAt} reports the removals`);
  }
});

test('R3 a tampered distribution is refused before any write: the legacy home keeps resolving', () => {
  const w = world();
  const before = w.snapshot({ journals: true });
  const tamperedReceipt = join(scratch, 'tampered.receipt.json');
  const receipt = readJson(dist.receiptPath);
  receipt.archive.sha256 = '0'.repeat(64);
  writeJson(tamperedReceipt, receipt);
  const ran = w.kairo('runtime', 'migrate', '--archive', dist.archivePath, '--receipt', tamperedReceipt, '--yes', '--json');
  assert.equal(ran.status, 1);
  assert.deepEqual(w.snapshot({ journals: true }), before);
  assert.equal(resolution(w.home), 'legacy-unmigrated');
});

test('R1 rollback never overwrites a file the user created after the migration at a removed path (a Kairo-marked one is restored)', () => {
  const w = world();
  const [architect, role] = w.files.removable;
  const before = w.snapshot();
  assert.equal(w.migrate('--yes').status, 0);
  put(architect, '---\nname: kairo-architect\n---\nmy own agent, written after the migration\n');
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  // Contract change (L2 batch B2, S11): a kept path exits 1; the other paths are still restored.
  assert.equal(rolled.status, 1, rolled.stderr);
  assert.equal(readFileSync(architect, 'utf8'), '---\nname: kairo-architect\n---\nmy own agent, written after the migration\n', 'the user file is kept');
  assert.deepEqual(rolled.json.preserved?.map(entry => entry.path), [architect], 'the kept file is reported');
  assert.equal(readFileSync(role, 'utf8'), before[role], 'the Kairo-marked legacy agent is restored byte for byte');
  assert.equal(resolution(w.home), 'legacy-unmigrated');
});

// ---------------------------------------------------------------------------------------------------------------------
// R4 / R5: per-project deactivation with the native mechanism that already exists (claude plugin disable --scope local, the one
// planNativePluginSteps uses for the legacy plugin), journaled like every other transaction. No registry of projects: the project's own
// .claude/settings.local.json says whether Kairo is active there.
// ---------------------------------------------------------------------------------------------------------------------
const MANAGED = 'kairo-router@kairo-managed';
const enabled = (project, id = MANAGED) => readJson(join(project, '.claude/settings.local.json'))?.enabledPlugins?.[id];
function twoProjects() {
  const w = world();
  for (const project of [w.project, w.other]) {
    const ran = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--project', project, '--yes', '--json');
    assert.equal(ran.status, 0, ran.stderr);
  }
  return w;
}

test('R4 R5 deactivate previews by default: nothing is written and no claude command runs', () => {
  const w = twoProjects();
  const before = w.snapshot({ journals: true });
  const calls = w.calls().length;
  const preview = w.kairo('runtime', 'deactivate', '--project', w.project, '--json');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.json.schema, 'kairo.runtime-deactivate/v1');
  assert.equal(preview.json.action, 'preview');
  assert.equal(preview.json.applied, false);
  assert.deepEqual(preview.json.nativeSteps, [`plugin disable ${MANAGED} --scope local`]);
  assert.equal(preview.json.projectDir, w.project);
  const text = w.kairo('runtime', 'deactivate', '--project', w.project);
  assert.match(text.stdout, /Preview: deactivate Kairo in /);
  assert.match(text.stdout, /Nothing was changed\. Run again with --yes/);
  assert.deepEqual(w.snapshot({ journals: true }), before);
  assert.equal(w.calls().length, calls);
  assert.equal(enabled(w.project), true);
});

test('R4 deactivating one project changes only that project: the other project and the global runtime stay byte for byte', () => {
  const w = twoProjects();
  const before = w.snapshot();
  const state = readFileSync(managedPaths(w.home).statePath, 'utf8');
  const done = w.kairo('runtime', 'deactivate', '--project', w.project, '--yes', '--json');
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.json.action, 'deactivate');
  assert.equal(done.json.applied, true);
  assert.equal(enabled(w.project), false, 'Kairo is disabled in the project, natively');
  assert.equal(enabled(w.other), true, 'the other project keeps Kairo');
  assert.equal(readJson(done.json.journal).status, 'committed');
  assert.equal(readJson(done.json.journal).action, 'deactivate');
  const after = w.snapshot();
  const changed = Object.keys(before).filter(path => after[path] !== before[path]);
  assert.deepEqual(changed.filter(path => path !== join(w.project, '.claude/settings.local.json') && path !== join(w.home, 'claude-calls.log')), [], 'only the project settings changed');
  assert.equal(readFileSync(managedPaths(w.home).statePath, 'utf8'), state, 'the global runtime state is unchanged');
  assert.equal(resolution(w.home), 'valid');
  // A repeat changes nothing and writes no journal.
  const journals = journalFiles(w.home);
  const again = w.kairo('runtime', 'deactivate', '--project', w.project, '--yes', '--json');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.json.action, 'unchanged');
  assert.deepEqual(journalFiles(w.home), journals);
  assert.deepEqual(w.snapshot(), after);
});

test('R4 the existing rollback reactivates the project exactly; an install for the project reactivates it after other changes', () => {
  const w = twoProjects();
  const before = w.snapshot();
  assert.equal(w.kairo('runtime', 'deactivate', '--project', w.project, '--yes').status, 0);
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(rolled.json.action, 'rolled-back');
  const back = w.snapshot();
  for (const [path, bytes] of Object.entries(before)) {
    if (path === join(w.home, 'claude-calls.log')) continue;
    assert.equal(back[path], bytes, `${path} back byte for byte`);
  }
  assert.equal(enabled(w.project), true);
  // Deactivate again, then reactivate through the install of the same runtime (the explicit activation command).
  assert.equal(w.kairo('runtime', 'deactivate', '--project', w.project, '--yes').status, 0);
  const reactivated = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--project', w.project, '--yes', '--json');
  assert.equal(reactivated.status, 0, reactivated.stderr);
  assert.equal(enabled(w.project), true, 'the install enables Kairo in the project again');
  assert.equal(enabled(w.other), true);
});

test('R4 deactivate is refused, writing nothing, without a valid managed runtime, in a project where Kairo is not active, and with another command\'s options', () => {
  const legacy = world();
  const legacyBefore = legacy.snapshot({ journals: true });
  const noRuntime = legacy.kairo('runtime', 'deactivate', '--project', legacy.project, '--yes', '--json');
  assert.equal(noRuntime.status, 1);
  assert.match(noRuntime.json.error, /managed runtime is absent/);
  assert.deepEqual(legacy.snapshot({ journals: true }), legacyBefore);
  const w = twoProjects();
  const stranger = join(scratch, 'stranger'); mkdirSync(stranger, { recursive: true });
  const before = w.snapshot({ journals: true });
  const notActive = w.kairo('runtime', 'deactivate', '--project', stranger, '--yes', '--json');
  assert.equal(notActive.status, 1);
  assert.match(notActive.json.error, /not active in/);
  assert.deepEqual(w.snapshot({ journals: true }), before);
  const foreign = w.kairo('runtime', 'deactivate', '--archive', 'x');
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /Unsupported option for runtime deactivate: --archive/);
});

test('R4 a failed native step during deactivation rolls the project back and keeps the journal', async () => {
  const w = twoProjects();
  const before = w.snapshot();
  await assert.rejects(deactivateManagedProject({ homeDir: w.home, projectDir: w.project, native: async () => { throw new Error('claude plugin disable failed'); } }),
    error => error.rolledBack === true && /claude plugin disable failed/.test(error.message));
  assert.deepEqual(w.snapshot(), before);
  assert.equal(enabled(w.project), true);
});

test('previous behavior: runtime install, status and the rollback preview keep their output; the help lists deactivate and the new rollback note', () => {
  const w = world();
  const status = w.kairo('runtime', 'status', '--json');
  assert.equal(status.status, 0);
  assert.equal(status.json.state, 'absent');
  const installed = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json');
  assert.equal(installed.json.action, 'install');
  assert.equal(installed.json.applied, true);
  assert.equal(enabled(w.project), true, 'a plain install still activates the project');
  assert.equal(w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json').json.action, 'unchanged');
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.json.action, 'rolled-back');
  assert.equal(rolled.json.preserved, undefined, 'no preserved field when nothing was kept');
  const help = w.kairo('help');
  assert.match(help.stdout, /runtime deactivate \[--project PATH\] \[--yes\] \[--json\]/);
  assert.match(help.stdout, /runtime rollback \[--yes\] \[--json\]/);
  const unknown = w.kairo('runtime', 'upgrade');
  assert.match(unknown.stderr, /deactivate \[--project PATH\] \[--yes\] \[--json\] \| rollback/);
});
