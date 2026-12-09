// L2 U1 (single runtime authority): every host entry point that names the Kairo CLI resolves it from the managed state
// (runtime.json) through one resolver. Isolated temp HOME only; nothing here touches the real HOME, PATH or a checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as managedRuntime from '../src/global/runtime/managed-runtime.js';
import { MANAGED_COMPATIBILITY, ManagedRuntimeError, managedAdapterContext, managedPaths, resolveBoundRuntime } from '../src/global/runtime/managed-runtime.js';
import { buildAdapterContext } from '../src/global/adapter-context.js';
import { buildKairoMcpServerEntry, buildMcpInstallPlan } from '../src/global/mcp-install.js';
import { planClaudeKit, renderKitCommand } from '../src/global/hosts/claude-kit.js';
import { planCodexGuard } from '../src/global/hosts/codex-guard-hook.js';

const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-u1-'));
console.log(`l2 u1 scratch: ${scratch}`);
let count = 0;
const home = async () => { const dir = join(scratch, `home-${++count}`); await mkdir(dir, { recursive: true }); return dir; };

// A managed runtime bound by runtime.json. `project: true` adds the project-scope claude block the installer writes.
async function fakeRuntime(homeDir, { name = '1.0.0-abc', project = false } = {}) {
  const paths = managedPaths(homeDir);
  const runtimeRoot = join(paths.runtimesDir, name);
  await mkdir(join(runtimeRoot, 'bin'), { recursive: true });
  const identity = { schema: 'kairo.managed-identity/v1', compatibility: MANAGED_COMPATIBILITY, packageName: '@kal-elsam/kairo-runtime',
    packageVersion: '1.0.0', pluginName: 'kairo-router', pluginVersion: '0.9.1', sourceCommit: 'a'.repeat(40) };
  await writeFile(join(runtimeRoot, 'kairo-managed.json'), JSON.stringify(identity));
  await writeFile(join(runtimeRoot, 'bin/kairo.js'), '// bound cli\n');
  const state = { schema: 'kairo.managed-state/v1', compatibility: MANAGED_COMPATIBILITY, packageName: identity.packageName, packageVersion: '1.0.0',
    pluginVersion: '0.9.1', sourceCommit: identity.sourceCommit, archiveSha256: 'b'.repeat(64), receiptSha256: 'c'.repeat(64), runtimeRoot,
    nodePath: process.execPath, cliPath: join(runtimeRoot, 'bin/kairo.js'),
    ...(project ? { claude: { projectDir: join(scratch, 'project'), marketplaceSource: runtimeRoot } } : {}) };
  await mkdir(paths.root, { recursive: true });
  await writeFile(paths.statePath, JSON.stringify(state));
  return { runtimeRoot, cliPath: state.cliPath, nodePath: state.nodePath };
}

test('L2 U1 rule 1: a user-scope managed state without projectDir resolves to its bound node and CLI', async () => {
  const homeDir = await home();
  const bound = await fakeRuntime(homeDir);
  const cli = managedRuntime.resolveKairoCli({ homeDir });
  assert.equal(cli.state, 'valid');
  assert.deepEqual(cli.command, [bound.nodePath, bound.cliPath]);
  assert.equal(cli.runtimeRoot, bound.runtimeRoot);
});

test('L2 U1 rule 2: project-scope resolution is unchanged and matches resolveBoundRuntime', async () => {
  const homeDir = await home();
  await fakeRuntime(homeDir, { project: true });
  assert.deepEqual(managedRuntime.resolveKairoCli({ homeDir }).command, resolveBoundRuntime({ homeDir }).command);
});

test('L2 U1 rule 3: no managed state fails closed unless the caller allows the pre-managed PATH entry', async () => {
  const homeDir = await home();
  assert.throws(() => managedRuntime.resolveKairoCli({ homeDir }), error => error instanceof ManagedRuntimeError && error.state === 'absent');
  assert.deepEqual(managedRuntime.resolveKairoCli({ homeDir, allowAbsent: true }).command, ['kairo']);
  assert.equal(managedRuntime.resolveKairoCli({ homeDir, allowAbsent: true }).state, 'legacy-unmigrated');
});

test('L2 U1 rule 4: a corrupt runtime.json fails closed even when absence is allowed', async () => {
  const homeDir = await home();
  await mkdir(managedPaths(homeDir).root, { recursive: true });
  await writeFile(managedPaths(homeDir).statePath, '{not json');
  assert.throws(() => managedRuntime.resolveKairoCli({ homeDir, allowAbsent: true }), error => error instanceof ManagedRuntimeError && error.state === 'corrupt');
});

test('L2 U1 rule 5: MCP entry runs the bound runtime; absent managed state keeps the previous PATH entry', async () => {
  const homeDir = await home();
  assert.deepEqual(buildKairoMcpServerEntry({ homeDir }), { command: 'kairo', args: ['mcp'], cwd: '.' }, 'previous behaviour without a managed runtime');
  const bound = await fakeRuntime(homeDir);
  assert.deepEqual(buildKairoMcpServerEntry({ homeDir }), { command: bound.nodePath, args: [bound.cliPath, 'mcp'], cwd: '.' });
});

test('L2 U1 rule 6: a corrupt runtime.json stops the MCP install plan instead of writing a PATH entry', async () => {
  const homeDir = await home();
  await mkdir(managedPaths(homeDir).root, { recursive: true });
  await writeFile(managedPaths(homeDir).statePath, '{not json');
  assert.throws(() => buildMcpInstallPlan({ client: 'cursor', homeDir }), error => error instanceof ManagedRuntimeError && error.state === 'corrupt');
});

test('L2 U1 rule 7: the user kit command names the bound CLI; without a managed runtime it keeps `kairo continue`', async () => {
  const homeDir = await home();
  const previous = await planClaudeKit({ homeDir, env: {} });
  const command = previous.files.find(file => file.name === 'kairo-continue');
  assert.equal(command.content, renderKitCommand().content, 'previous behaviour without a managed runtime');
  const bound = await fakeRuntime(homeDir);
  const kit = await planClaudeKit({ homeDir, env: {} });
  const bound_command = kit.files.find(file => file.name === 'kairo-continue').content;
  assert.ok(bound_command.includes(`"${bound.nodePath}" "${bound.cliPath}" continue --print`));
  assert.doesNotMatch(bound_command, /`kairo continue/, 'no PATH kairo remains in the kit command');
});

test('L2 U1 rule 8: Codex pacing and guard hooks point to the bound runtime, not the calling checkout', async () => {
  const homeDir = await home();
  await mkdir(join(homeDir, '.codex'), { recursive: true });
  const bound = await fakeRuntime(homeDir);
  const checkout = buildAdapterContext({ homeDir, packageRoot: join(scratch, 'checkout'), components: [], timestamp: 'l2u1' });
  const document = JSON.parse(planCodexGuard(checkout).next);
  const pacing = document.hooks.UserPromptSubmit[0].hooks[0].command;
  assert.ok(pacing.includes(join(bound.runtimeRoot, 'src/global/hosts/codex-pacing-hook.js')), pacing);
  assert.ok(!pacing.includes(join(scratch, 'checkout')));
});

test('L2 U1 rule 9: an explicit managed context wins over a stale runtime.json during an update', async () => {
  const homeDir = await home();
  await mkdir(join(homeDir, '.codex'), { recursive: true });
  await fakeRuntime(homeDir, { name: '1.0.0-old' });
  const next = await fakeRuntime(homeDir, { name: '1.0.0-new' });
  const runtime = { ...resolveBoundRuntime({ homeDir }), runtimeRoot: next.runtimeRoot, nodePath: next.nodePath, cliPath: next.cliPath };
  const document = JSON.parse(planCodexGuard(managedAdapterContext({ homeDir, runtime })).next);
  const command = document.hooks.UserPromptSubmit[0].hooks[0].command;
  assert.ok(command.includes(next.runtimeRoot), command);
});

test('L2 U1 rule 10: without a managed runtime Codex hooks keep the calling checkout as before', async () => {
  const homeDir = await home();
  await mkdir(join(homeDir, '.codex'), { recursive: true });
  const checkout = join(scratch, 'checkout-absent');
  const document = JSON.parse(planCodexGuard(buildAdapterContext({ homeDir, packageRoot: checkout, components: [], timestamp: 'absent' })).next);
  assert.ok(document.hooks.UserPromptSubmit[0].hooks[0].command.includes(join(checkout, 'src/global/hosts/codex-pacing-hook.js')));
});

// Owner decision (L5): the PATH fallback exists only for a legacy install that was never migrated. Any managed evidence,
// or a bound runtime that cannot run, fails closed. U7 removes the legacy fallback after validated migration (existing journal).
const legacy = (homeDir, options = {}) => managedRuntime.resolveKairoCli({ homeDir, allowAbsent: true, ...options });
const refuses = (state) => (error) => error instanceof ManagedRuntimeError && error.state === state;
async function lostHome() { const homeDir = await home(); const bound = await fakeRuntime(homeDir); await rm(managedPaths(homeDir).statePath); return { homeDir, bound }; }
async function unavailableHome(what) {
  const homeDir = await home();
  const bound = await fakeRuntime(homeDir);
  if (what === 'cli') await rm(bound.cliPath);
  if (what === 'cli-dir') { await rm(bound.cliPath); await mkdir(bound.cliPath); }
  if (what === 'node') {
    const statePath = managedPaths(homeDir).statePath;
    await writeFile(statePath, JSON.stringify({ ...JSON.parse(await readFile(statePath, 'utf8')), nodePath: join(scratch, 'no-such-node') }));
  }
  return homeDir;
}

test('L5 rule 1: a legacy home with no managed evidence falls back to PATH kairo, labeled legacy-unmigrated', async () => {
  const homeDir = await home();
  assert.deepEqual(legacy(homeDir), { state: 'legacy-unmigrated', command: ['kairo'] });
});

test('L5 rule 2: managed evidence without runtime.json is lost and never falls back to PATH', async () => {
  const { homeDir } = await lostHome();
  assert.throws(() => legacy(homeDir), refuses('lost'));
  assert.throws(() => managedRuntime.resolveKairoCli({ homeDir }), refuses('lost'));
  const journalOnly = await home();
  await mkdir(managedPaths(journalOnly).journalDir, { recursive: true });
  await writeFile(join(managedPaths(journalOnly).journalDir, '1.json'), JSON.stringify({ status: 'committed' }));
  assert.throws(() => legacy(journalOnly), refuses('lost'), 'a committed journal is managed evidence too');
});

test('L5 rule 3: runtime.json whose cliPath is missing or not a file is unavailable, no fallback', async () => {
  for (const what of ['cli', 'cli-dir']) { const homeDir = await unavailableHome(what); assert.throws(() => legacy(homeDir), refuses('unavailable'), what); }
});

test('L5 rule 4: runtime.json whose nodePath is missing is unavailable, no fallback', async () => {
  const homeDir = await unavailableHome('node');
  assert.throws(() => legacy(homeDir), refuses('unavailable'));
});

test('L5 rule 5: corrupt and incompatible runtime.json still throw with their own state', async () => {
  const corrupt = await home();
  await mkdir(managedPaths(corrupt).root, { recursive: true });
  await writeFile(managedPaths(corrupt).statePath, '{not json');
  assert.throws(() => legacy(corrupt), refuses('corrupt'));
  const incompatible = await home();
  await mkdir(managedPaths(incompatible).root, { recursive: true });
  await writeFile(managedPaths(incompatible).statePath, JSON.stringify({ compatibility: 'kairo.managed-runtime/v0' }));
  assert.throws(() => legacy(incompatible), refuses('incompatible'));
});

test('L5 rule 6: MCP entry, Claude kit and Codex hooks refuse on lost and unavailable instead of naming PATH kairo', async () => {
  const lost = (await lostHome()).homeDir;
  const unavailable = await unavailableHome('cli');
  for (const [state, homeDir] of [['lost', lost], ['unavailable', unavailable]]) {
    await mkdir(join(homeDir, '.codex'), { recursive: true });
    assert.throws(() => buildKairoMcpServerEntry({ homeDir }), refuses(state), `mcp ${state}`);
    assert.throws(() => buildMcpInstallPlan({ client: 'cursor', homeDir }), refuses(state), `mcp plan ${state}`);
    await assert.rejects(() => planClaudeKit({ homeDir, env: {} }), refuses(state), `kit ${state}`);
    const context = buildAdapterContext({ homeDir, packageRoot: join(scratch, 'checkout'), components: [], timestamp: state });
    assert.throws(() => planCodexGuard(context), refuses(state), `codex hook ${state}`);
  }
});
