// Stage 02 Unit 8 (odd/tasks/runtime-stage-02.md S8): `kairo runtime status|install|rollback` are thin wrappers over the managed runtime
// API (src/global/runtime/managed-runtime.js). Isolated temp homes only, with a real packed archive of HEAD and a fake claude CLI that
// models the Claude plugin registry: the real HOME, ~/.harness, ~/.claude and ~/.codex are never read or touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import { inspectManagedRuntime, managedPaths } from '../src/global/runtime/managed-runtime.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'kairo-u8-runtime-cli-'));
test.after(() => rm(scratch, { recursive: true, force: true }));
const dist = await packManagedDistribution({ repoRoot, ref: 'HEAD', outDir: join(scratch, 'dist') });
const readJson = path => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

// A fake claude CLI: a node script over a JSON plugin registry in $HOME/.claude/plugins, with local-scope install semantics. It is
// put on PATH inside the test scratch (the isolation preload keeps scratch binaries) and logs every call.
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

let counter = 0;
function world() {
  const base = join(scratch, `w${counter++}`);
  const home = join(base, 'home'), project = join(base, 'project'), bin = join(base, 'bin');
  mkdirSync(home, { recursive: true }); mkdirSync(project, { recursive: true }); mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE); chmodSync(join(bin, 'claude'), 0o755);
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  for (const key of ['HARNESS_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KAIRO_HOST', 'CLAUDECODE', 'CODEX_THREAD_ID']) delete env[key];
  const kairo = (...args) => {
    const ran = spawnSync(process.execPath, [resolve(repoRoot, 'bin/kairo.js'), ...args], { cwd: project, env, encoding: 'utf8' });
    let json = null;
    if (args.includes('--json') && ran.stdout.trim()) { try { json = JSON.parse(ran.stdout); } catch { json = null; } }
    return { ...ran, json };
  };
  /** Every file under the home and the project, with its bytes, to prove "nothing written". */
  const snapshot = () => {
    const out = {};
    const walk = dir => { for (const name of existsSync(dir) ? readdirSync(dir) : []) { const p = join(dir, name); if (statSync(p).isDirectory()) walk(p); else out[p] = readFileSync(p, 'utf8'); } };
    walk(home); walk(project);
    return out;
  };
  const calls = () => existsSync(join(home, 'claude-calls.log')) ? readFileSync(join(home, 'claude-calls.log'), 'utf8').trim().split('\n') : [];
  return { home, project, kairo, snapshot, calls };
}

test('RED runtime status on an empty home is absent, read-only, exit 0', () => {
  const w = world();
  const before = w.snapshot();
  const ran = w.kairo('runtime', 'status', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.json.schema, 'kairo.runtime-status/v1');
  assert.equal(ran.json.state, 'absent');
  assert.equal(ran.json.installation, 'none');
  assert.equal(ran.json.statePath, managedPaths(w.home).statePath);
  assert.deepEqual(w.snapshot(), before, 'status writes nothing');
  const text = w.kairo('runtime', 'status');
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Managed runtime: absent \(installation: none\)/);
});

test('RED runtime status reports a corrupt state with its reason and exit 1', () => {
  const w = world();
  writeJson(managedPaths(w.home).statePath, { schema: 'nope' });
  const ran = w.kairo('runtime', 'status', '--json');
  assert.equal(ran.status, 1);
  assert.equal(ran.json.state, 'corrupt');
  assert.match(ran.json.reason, /state schema/);
});

test('RED runtime install without --yes verifies the distribution and writes nothing; a tampered archive is refused', () => {
  const w = world();
  const before = w.snapshot();
  const ran = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.json.action, 'preview');
  assert.equal(ran.json.applied, false);
  assert.equal(ran.json.distribution.sourceCommit, dist.receipt.sourceCommit);
  assert.equal(ran.json.distribution.packageVersion, dist.receipt.packageVersion);
  assert.equal(ran.json.projectDir, w.project);
  assert.equal(ran.json.current.state, 'absent');
  assert.deepEqual(w.snapshot(), before, 'the preview writes nothing');
  assert.deepEqual(w.calls(), [], 'the preview runs no claude command');
  const bad = join(scratch, `tampered-${counter}.tgz`);
  writeFileSync(bad, Buffer.concat([readFileSync(dist.archivePath), Buffer.from('x')]));
  const refused = w.kairo('runtime', 'install', '--archive', bad, '--receipt', dist.receiptPath);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /does not match its receipt/);
});

test('RED runtime install --yes, repeat, status and rollback --yes through the CLI, all inside the isolated home', () => {
  const w = world();
  const before = w.snapshot();
  const installed = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json');
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  assert.equal(installed.json.action, 'install');
  assert.equal(installed.json.applied, true);
  assert.ok(installed.json.runtimeRoot.startsWith(w.home), 'the runtime lives inside the isolated home');
  assert.equal(inspectManagedRuntime({ homeDir: w.home }).state, 'valid');
  assert.ok(w.calls().some(call => call.startsWith('plugin marketplace add')), 'the router plugin is registered through the claude CLI');
  assert.equal(readJson(join(w.project, '.claude/settings.local.json')).enabledPlugins['kairo-router@kairo-managed'], true);

  const status = w.kairo('runtime', 'status', '--json');
  assert.equal(status.status, 0);
  assert.equal(status.json.state, 'valid');
  assert.equal(status.json.installation, 'managed');
  assert.equal(status.json.runtime.sourceCommit, dist.receipt.sourceCommit);
  assert.equal(status.json.runtime.projectDir, w.project);

  const repeat = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(repeat.json.action, 'unchanged');
  assert.equal(repeat.json.applied, false);

  const preview = w.kairo('runtime', 'rollback', '--json');
  assert.equal(preview.status, 0);
  assert.equal(preview.json.action, 'preview');
  assert.equal(inspectManagedRuntime({ homeDir: w.home }).state, 'valid', 'the rollback preview changes nothing');

  const rolled = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(rolled.json.action, 'rolled-back');
  assert.equal(rolled.json.applied, true);
  assert.equal(rolled.json.restoredRuntimeRoot, null);
  assert.equal(inspectManagedRuntime({ homeDir: w.home }).state, 'absent');
  assert.equal(readJson(join(w.home, '.claude/plugins/known_marketplaces.json'))['kairo-managed'], undefined, 'the native registration is undone');
  // Every file the install changed is back to its pre-image (only the managed store, the call log and the fake registry may remain).
  const after = w.snapshot();
  for (const [path, bytes] of Object.entries(before)) assert.equal(after[path], bytes, `${path} restored`);

  const again = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(again.status, 0);
  assert.equal(again.json.action, 'nothing-to-roll-back');
});

test('RED runtime rollback --yes is refused fail-closed when the managed state was changed after the install', () => {
  const w = world();
  const installed = w.kairo('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes', '--json');
  assert.equal(installed.status, 0, installed.stderr);
  writeFileSync(managedPaths(w.home).statePath, 'not json');
  const refused = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(refused.status, 1);
  assert.equal(refused.json.refused, true);
  assert.equal(refused.json.state, 'corrupt');
  assert.equal(refused.json.manualRecovery, true);
  assert.equal(readFileSync(managedPaths(w.home).statePath, 'utf8'), 'not json', 'a refused rollback changes nothing');
});

test('RED runtime rejects an unknown action, a missing value and options of other actions', () => {
  const w = world();
  const unknown = w.kairo('runtime', 'upgrade');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Use kairo runtime status/);
  const missing = w.kairo('runtime', 'install', '--archive');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--archive needs a value/);
  const foreign = w.kairo('runtime', 'status', '--archive', 'x');
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /Unsupported option for runtime status: --archive/);
  const noArchive = w.kairo('runtime', 'install', '--yes');
  assert.equal(noArchive.status, 1);
  assert.match(noArchive.stderr, /needs --archive and --receipt/);
});

test('RED kairo help lists the runtime commands', () => {
  const w = world();
  const ran = w.kairo('help');
  assert.equal(ran.status, 0);
  assert.match(ran.stdout, /runtime status \[--json\]/);
  assert.match(ran.stdout, /runtime install --archive PATH --receipt PATH/);
  assert.match(ran.stdout, /runtime rollback \[--yes\] \[--json\]/);
});

test('previous behavior: an unknown command and the decisions parser are unchanged', () => {
  const w = world();
  const unknown = w.kairo('nonexistent-command');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown command "nonexistent-command"/);
  const decisions = w.kairo('decisions', 'frobnicate');
  assert.equal(decisions.status, 1);
  assert.match(decisions.stderr, /Use kairo decisions list\|relevant\|check\|add\./);
});
