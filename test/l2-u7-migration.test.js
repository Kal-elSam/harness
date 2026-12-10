// L2 U7 (odd/tasks/l2-global-install.md T7, S1, S6, S8): migration of a legacy install to the managed runtime.
// `kairo runtime detect|migrate` reuse the managed journal (installManagedRuntime): detect is read-only, migrate previews by default and
// with --yes installs the managed runtime and removes the Kairo-marked legacy kit agents in ONE journaled transaction. Isolated temp
// homes only, a real packed archive of HEAD and a fake claude CLI: the real HOME, ~/.harness, ~/.claude and ~/.codex are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import { inspectManagedRuntime, installManagedRuntime, managedPaths, resolveKairoCli } from '../src/global/runtime/managed-runtime.js';
import { detectLegacyInstall } from '../src/global/runtime/legacy-migration.js';
import { renderKitAgent, KIT_AGENTS } from '../src/global/hosts/claude-kit.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { markerText } from '../src/global/hosts/render.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-u7-'));
console.log(`l2 u7 scratch: ${scratch}`);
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
appendFileSync(join(home, 'claude-calls.log'), argv.join(' ') + '\\n');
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
const kitAgentText = name => renderKitAgent(name).content;
// Pre-U3 blanket kit: every KIT_AGENTS role agent plus the legacy names kairo-architect and kairo-test-runner.
const markedLegacy = name => `---\nname: ${name}\ndescription: legacy kit agent\n---\n\nbody of ${name}\n\n<!-- ${markerText('claude-code', name)} -->\n`;
const NON_BASELINE = KIT_AGENTS.find(agent => !['Builder', 'Explorer', 'Reviewer', 'Technical Lead', 'Test Repro Runner', 'Deliverer'].includes(agent.role)).name;

let counter = 0;
function world({ legacy = true } = {}) {
  const base = join(scratch, `w${counter++}`);
  const home = join(base, 'home'), project = join(base, 'project'), bin = join(base, 'bin'), prefixBin = join(home, '.local', 'bin');
  for (const dir of [home, project, bin]) mkdirSync(dir, { recursive: true });
  put(join(bin, 'claude'), FAKE_CLAUDE); chmodSync(join(bin, 'claude'), 0o755);
  const env = { ...process.env, HOME: home, PATH: `${prefixBin}:${bin}:${process.env.PATH}` };
  for (const key of ['HARNESS_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KAIRO_HOST', 'CLAUDECODE', 'CODEX_THREAD_ID']) delete env[key];
  const files = { removable: [], builder: join(home, '.claude/agents/kairo-builder.md'), userAgent: join(home, '.claude/agents/my-own-agent.md'),
    foreignAlias: join(home, '.claude/agents/kairo-test-runner.md'), foreignRole: join(home, '.claude/agents/kairo-researcher.md'),
    claudeMd: join(home, '.claude/CLAUDE.md'), settings: join(home, '.claude/settings.json'), wrapper: join(project, '.claude/agents/kairo-codex.md'),
    cli: join(prefixBin, 'kairo') };
  if (legacy) {
    put(files.cli, '#!/bin/sh\necho legacy kairo\n'); chmodSync(files.cli, 0o755);
    writeJson(join(home, '.claude/plugins/installed_plugins.json'), { version: 2, plugins: { 'kairo-router@kairo': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/kairo/kairo-router/0.9.3'), version: '0.9.3' }] } });
    for (const name of ['kairo-architect', NON_BASELINE]) { const path = join(home, `.claude/agents/${name}.md`); put(path, markedLegacy(name)); files.removable.push(path); }
    put(files.builder, kitAgentText('kairo-builder'));
    put(files.userAgent, '---\nname: my-own-agent\n---\nuser agent\n');
    put(files.foreignAlias, '---\nname: kairo-test-runner\n---\nmine, no Kairo marker\n');
    put(files.foreignRole, '---\nname: kairo-researcher\n---\nmine too\n');
    put(files.claudeMd, `# My rules\n\n${GENTLE}`);
    put(files.settings, '{\n  "theme": "dark"\n}\n');
    put(files.wrapper, renderWrapperAgent('codex').content);
  }
  const kairo = (...args) => {
    const ran = spawnSync(process.execPath, [resolve(repoRoot, 'bin/kairo.js'), ...args], { cwd: project, env, encoding: 'utf8' });
    let json = null;
    if (args.includes('--json') && ran.stdout.trim()) { try { json = JSON.parse(ran.stdout); } catch { json = null; } }
    return { ...ran, json };
  };
  const snapshot = () => {
    const out = {};
    const walk = dir => { for (const name of existsSync(dir) ? readdirSync(dir) : []) { const p = join(dir, name); if (statSync(p).isDirectory()) walk(p); else out[p] = readFileSync(p, 'utf8'); } };
    walk(home); walk(project);
    return out;
  };
  const calls = () => existsSync(join(home, 'claude-calls.log')) ? readFileSync(join(home, 'claude-calls.log'), 'utf8').trim().split('\n') : [];
  const migrate = (...extra) => kairo('runtime', 'migrate', '--archive', dist.archivePath, '--receipt', dist.receiptPath, ...extra);
  return { home, project, env, files, kairo, snapshot, calls, migrate };
}

test('M1 detect reports the legacy install facts and writes nothing', () => {
  const w = world();
  const before = w.snapshot();
  const ran = w.kairo('runtime', 'detect', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  const d = ran.json;
  assert.equal(d.schema, 'kairo.legacy-detect/v1');
  assert.equal(d.cli.onPath, w.files.cli, 'the global CLI location found on PATH');
  assert.equal(d.plugin.installed, true);
  assert.equal(d.plugin.installedVersion, '0.9.3');
  assert.equal(d.plugin.loadedVersion, packageVersion);
  assert.equal(d.plugin.mismatch, true, 'installed plugin 0.9.3 against the loaded CLI version');
  assert.deepEqual(d.agents.remove.map(entry => entry.name).sort(), ['kairo-architect', NON_BASELINE].sort());
  assert.ok(d.agents.keep.some(entry => entry.name === 'kairo-builder'), 'a baseline kit agent stays');
  assert.deepEqual(d.agents.foreign.map(entry => entry.name).sort(), ['kairo-researcher', 'kairo-test-runner']);
  assert.equal(d.managed.state, 'absent');
  assert.equal(d.legacyUnmigrated, true);
  assert.equal(d.legacyInstall, true);
  assert.deepEqual(w.snapshot(), before, 'detect writes nothing');
  assert.deepEqual(w.calls(), [], 'detect runs no claude command');
  const text = w.kairo('runtime', 'detect');
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Legacy install: yes/);
  assert.match(text.stdout, /kairo-architect/);
});

test('M1 detect on a clean home reports no legacy install', async () => {
  const w = world({ legacy: false });
  const d = await detectLegacyInstall({ homeDir: w.home, projectDir: w.project, env: { PATH: '' }, packageVersion });
  assert.equal(d.legacyUnmigrated, true, 'absent managed state is an unmigrated home until a runtime is installed');
  assert.equal(d.cli.onPath, null);
  assert.equal(d.plugin.installed, false);
  assert.deepEqual(d.agents.remove, []);
  const view = w.kairo('runtime', 'detect', '--json');
  assert.equal(view.json.legacyInstall, false, 'no legacy trace on a clean home');
});

test('M2 migrate without --yes previews every add, rewrite and removal and writes nothing', () => {
  const w = world();
  const before = w.snapshot();
  const ran = w.migrate('--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.json.schema, 'kairo.runtime-migrate/v1');
  assert.equal(ran.json.action, 'preview');
  assert.equal(ran.json.applied, false);
  const change = (kind, path) => ran.json.changes.some(entry => entry.change === kind && entry.path === path);
  assert.ok(change('add', managedPaths(w.home).statePath), 'the managed state is added');
  assert.ok(change('rewrite', w.files.wrapper), 'the owned wrapper is re-pinned');
  for (const path of w.files.removable) assert.ok(change('remove', path), `${path} is removed`);
  assert.ok(!ran.json.changes.some(entry => [w.files.userAgent, w.files.foreignAlias, w.files.foreignRole, w.files.claudeMd, w.files.settings, w.files.builder].includes(entry.path)),
    'no file Kairo does not own, and no baseline kit agent, is in the change list');
  assert.deepEqual(ran.json.preserved.map(entry => entry.name).sort(), ['kairo-researcher', 'kairo-test-runner'], 'same-named files without the marker are reported');
  assert.deepEqual(w.snapshot(), before, 'the preview writes nothing');
  assert.deepEqual(w.calls(), [], 'the preview runs no claude command');
  assert.equal(resolveKairoCli({ homeDir: w.home, allowAbsent: true }).state, 'legacy-unmigrated');
  const text = w.migrate();
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Preview/);
  assert.match(text.stdout, /remove .*kairo-architect\.md/);
  assert.match(text.stdout, /--yes/);
});

test('M3 M4 migrate --yes installs through the journal, removes only Kairo-marked legacy agents and preserves everything else byte for byte', () => {
  const w = world();
  const before = w.snapshot();
  const ran = w.migrate('--yes', '--json');
  assert.equal(ran.status, 0, ran.stderr + ran.stdout);
  assert.equal(ran.json.action, 'migrate');
  assert.equal(ran.json.applied, true);
  assert.equal(inspectManagedRuntime({ homeDir: w.home }).state, 'valid');
  const after = w.snapshot();
  for (const path of w.files.removable) { assert.equal(existsSync(path), false, `${path} removed`); }
  for (const key of ['builder', 'userAgent', 'foreignAlias', 'foreignRole', 'claudeMd', 'settings', 'cli']) {
    assert.equal(readFileSync(w.files[key], 'utf8'), before[w.files[key]], `${key} is preserved byte for byte`);
  }
  assert.notEqual(after[w.files.wrapper], before[w.files.wrapper], 'the owned wrapper is re-pinned to the managed runtime');
  assert.deepEqual(ran.json.preserved.map(entry => entry.name).sort(), ['kairo-researcher', 'kairo-test-runner']);
  // The journal holds the exact pre-image of every removed file, so a rollback can restore it.
  const journal = readJson(ran.json.journal);
  assert.equal(journal.status, 'committed');
  assert.equal(journal.action, 'migrate');
  for (const path of w.files.removable) assert.equal(journal.files.find(file => file.path === path)?.preImage, before[path], `journal pre-image of ${path}`);
  assert.deepEqual(journal.migration.removed.map(entry => entry.path).sort(), [...w.files.removable].sort());
  // Nothing outside the declared change set differs.
  const changed = Object.keys(before).filter(path => after[path] !== before[path]);
  const allowed = new Set([...w.files.removable, w.files.wrapper]);
  assert.deepEqual(changed.filter(path => !allowed.has(path) && !path.startsWith(join(w.home, '.claude/plugins'))), [], 'no other pre-existing file changed');
});

test('M3 the migration rolls back exactly through the existing rollback: every removed agent returns byte for byte', () => {
  const w = world();
  const before = w.snapshot();
  assert.equal(w.migrate('--yes').status, 0);
  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(rolled.json.action, 'rolled-back');
  const after = w.snapshot();
  for (const [path, bytes] of Object.entries(before)) assert.equal(after[path], bytes, `${path} restored`);
  assert.equal(resolveKairoCli({ homeDir: w.home, allowAbsent: true }).state, 'legacy-unmigrated', 'a rolled-back migration is an unmigrated home again');
});

test('M5 after a validated migration the legacy PATH fallback is gone for that home; an unmigrated home keeps it', () => {
  const w = world();
  const other = world();
  assert.equal(resolveKairoCli({ homeDir: w.home, allowAbsent: true }).state, 'legacy-unmigrated');
  assert.equal(w.migrate('--yes').status, 0);
  const resolved = resolveKairoCli({ homeDir: w.home, allowAbsent: true });
  assert.equal(resolved.state, 'valid');
  assert.notDeepEqual(resolved.command, ['kairo']);
  assert.equal(resolved.runtimeRoot, inspectManagedRuntime({ homeDir: w.home }).runtime.runtimeRoot);
  // Losing the managed state afterwards never reopens the PATH fallback.
  writeFileSync(managedPaths(w.home).statePath, 'not json');
  assert.throws(() => resolveKairoCli({ homeDir: w.home, allowAbsent: true }), error => error.name === 'ManagedRuntimeError' && error.state === 'corrupt');
  assert.equal(resolveKairoCli({ homeDir: other.home, allowAbsent: true }).state, 'legacy-unmigrated', 'another, unmigrated home is unchanged');
});

test('M6 a second migrate is a no-op: no new journal, no claude command, no change', () => {
  const w = world();
  assert.equal(w.migrate('--yes').status, 0);
  const journals = readdirSync(managedPaths(w.home).journalDir);
  const calls = w.calls().length;
  const before = w.snapshot();
  const again = w.migrate('--yes', '--json');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.json.action, 'unchanged');
  assert.equal(again.json.applied, false);
  assert.deepEqual(readdirSync(managedPaths(w.home).journalDir), journals);
  assert.equal(w.calls().length, calls);
  assert.deepEqual(w.snapshot(), before);
});

test('M6 a failed apply leaves the home as before (journal rollback), at the removal step and at the final validation', async () => {
  for (const failAt of ['legacy', 'validate']) {
    const w = world();
    const before = w.snapshot();
    const native = async () => {};
    const detected = await detectLegacyInstall({ homeDir: w.home, projectDir: w.project, env: w.env, packageVersion });
    await assert.rejects(installManagedRuntime({ homeDir: w.home, archivePath: dist.archivePath, receiptPath: dist.receiptPath, projectDir: w.project, native,
      migration: { removals: detected.agents.remove, owned: () => true }, faultInjection: { failAt } }),
    error => error.rolledBack === true && new RegExp(`simulated failure at ${failAt}`).test(error.message));
    const after = w.snapshot();
    for (const [path, bytes] of Object.entries(before)) assert.equal(after[path], bytes, `${failAt}: ${path} restored`);
    assert.equal(existsSync(managedPaths(w.home).statePath), false, `${failAt}: no managed state remains`);
    assert.equal(resolveKairoCli({ homeDir: w.home, allowAbsent: true }).state, 'legacy-unmigrated', `${failAt}: still unmigrated`);
  }
});

test('M4 a legacy agent whose marker vanished after planning is refused, not removed', async () => {
  const w = world();
  const detected = await detectLegacyInstall({ homeDir: w.home, projectDir: w.project, env: w.env, packageVersion });
  const victim = detected.agents.remove[0];
  writeFileSync(victim.path, 'now it is mine, no marker\n');
  await assert.rejects(installManagedRuntime({ homeDir: w.home, archivePath: dist.archivePath, receiptPath: dist.receiptPath, projectDir: w.project, native: async () => {},
    migration: { removals: detected.agents.remove, owned: (name, text) => text.includes(markerText('claude-code', name)) } }), /changed after planning/);
  assert.equal(readFileSync(victim.path, 'utf8'), 'now it is mine, no marker\n');
  assert.equal(existsSync(managedPaths(w.home).statePath), false, 'the refused migration wrote nothing');
});

test('previous behavior: runtime install without migration, an unknown action and the help text are unchanged', () => {
  const w = world();
  const installed = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json');
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(installed.json.action, 'install', 'a plain install keeps its action');
  for (const path of w.files.removable) assert.equal(existsSync(path), true, 'a plain install removes no legacy agent');
  const unknown = w.kairo('runtime', 'upgrade');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Use kairo runtime status/);
  const foreign = w.kairo('runtime', 'status', '--archive', 'x');
  assert.match(foreign.stderr, /Unsupported option for runtime status: --archive/);
  const help = w.kairo('help');
  assert.match(help.stdout, /runtime status \[--json\]/);
  assert.match(help.stdout, /runtime detect \[--json\]/);
  assert.match(help.stdout, /runtime migrate --archive PATH --receipt PATH/);
});
