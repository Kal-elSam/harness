// Runtime Convergence S2 and S7: managed components resolve the bound runtime from installed managed state, never from
// PATH or a working tree, and the states valid, absent, corrupt and incompatible stay distinct. Isolated temp HOME only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MANAGED_COMPATIBILITY, ManagedRuntimeError, classifyInstallation, inspectManagedRuntime, managedAdapterContext,
  installManagedRuntime, managedPaths, previewManagedInstall, recoverManagedRuntime, resolveBoundRuntime, rollbackManagedRuntime
} from '../src/global/runtime/managed-runtime.js';
import { planOwnedWrappers, applyOwnedWrappers } from '../src/global/hosts/claude-managed-router.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { planCodexGuard } from '../src/global/hosts/codex-guard-hook.js';
import { parseRuntimeArgs, runRuntimeCli } from '../src/global/runtime/runtime-cli.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const scratch = await mkdtemp(join(tmpdir(), 'kairo-managed-binding-'));
console.log(`managed binding scratch: ${scratch}`);
let count = 0;
const home = async () => { const dir = join(scratch, `home-${++count}`); await mkdir(dir, { recursive: true }); return dir; };

async function fakeRuntime(homeDir, { compatibility = MANAGED_COMPATIBILITY, writeState = true, cli = true } = {}) {
  const paths = managedPaths(homeDir);
  const runtimeRoot = join(paths.runtimesDir, '1.0.0-abc');
  await mkdir(join(runtimeRoot, 'bin'), { recursive: true });
  const identity = { schema: 'kairo.managed-identity/v1', compatibility, packageName: '@kal-elsam/kairo-runtime', packageVersion: '1.0.0', pluginName: 'kairo-router', pluginVersion: '0.9.1', sourceCommit: 'a'.repeat(40) };
  await writeFile(join(runtimeRoot, 'kairo-managed.json'), JSON.stringify(identity));
  if (cli) await writeFile(join(runtimeRoot, 'bin/kairo.js'), '// bound cli\n');
  const state = { schema: 'kairo.managed-state/v1', compatibility, packageName: identity.packageName, packageVersion: '1.0.0', pluginVersion: '0.9.1',
    sourceCommit: identity.sourceCommit, archiveSha256: 'b'.repeat(64), receiptSha256: 'c'.repeat(64), runtimeRoot,
    nodePath: process.execPath, cliPath: join(runtimeRoot, 'bin/kairo.js') };
  if (writeState) await writeFile(paths.statePath, JSON.stringify(state));
  return { paths, runtimeRoot, state };
}

test('absent managed state with no managed evidence is absent; it never proves a legacy installation by itself', async () => {
  const homeDir = await home();
  assert.equal(inspectManagedRuntime({ homeDir }).state, 'absent');
  assert.equal(classifyInstallation({ homeDir }).kind, 'none');
  await mkdir(join(homeDir, '.harness'), { recursive: true });
  await writeFile(join(homeDir, '.harness/state.json'), '{}');
  assert.equal(classifyInstallation({ homeDir }).kind, 'legacy', 'legacy needs positive legacy evidence');
});

test('managed identity binds the package, plugin, and identity schema', async () => {
  const homeDir = await home();
  const { runtimeRoot } = await fakeRuntime(homeDir);
  const path = join(runtimeRoot, 'kairo-managed.json');
  const valid = JSON.parse(await readFile(path, 'utf8'));
  for (const key of ['schema', 'packageName', 'pluginName', 'pluginVersion']) {
    await writeFile(path, JSON.stringify({ ...valid, [key]: 'wrong' }));
    assert.equal(inspectManagedRuntime({ homeDir }).state, 'corrupt', key);
  }
});

test('managed preview shows an explicitly opted-in home wrapper but never a foreign file', async () => {
  const homeDir = await home();
  const projectDir = await home();
  const wrapper = renderWrapperAgent('codex');
  const homeWrapper = join(homeDir, wrapper.path);
  const projectWrapper = join(projectDir, wrapper.path);
  for (const dir of [homeDir, projectDir]) await mkdir(join(dir, '.claude/agents'), { recursive: true });
  await writeFile(homeWrapper, wrapper.content);
  await writeFile(projectWrapper, wrapper.content);
  const foreign = join(homeDir, renderWrapperAgent('claude').path);
  await writeFile(foreign, 'foreign agent');
  const args = { homeDir, projectDir, receipt: { compatibility: MANAGED_COMPATIBILITY, packageName: '@kal-elsam/kairo-runtime',
    packageVersion: '1.0.0', sourceCommit: 'a'.repeat(40), archive: { sha256: 'b'.repeat(64) }, plugin: { version: '0.9.1' } },
    receiptSha256: 'c'.repeat(64) };
  const wrappers = plan => plan.changes.filter(change => change.kind === 'wrapper').map(change => change.path);
  assert.deepEqual(wrappers(await previewManagedInstall(args)), [projectWrapper]);
  assert.deepEqual(wrappers(await previewManagedInstall({ ...args, rebindUserWrappers: true })), [projectWrapper, homeWrapper]);
  assert.equal(await readFile(homeWrapper, 'utf8'), wrapper.content);
  assert.equal(await readFile(foreign, 'utf8'), 'foreign agent');
  await unlink(homeWrapper);
  await symlink(projectWrapper, homeWrapper);
  await assert.rejects(previewManagedInstall({ ...args, rebindUserWrappers: true }), /symbolic link/);
  assert.equal(await readFile(projectWrapper, 'utf8'), wrapper.content);
});

test('only managed install and migrate accept explicit guard activation', async () => {
  for (const action of ['install', 'migrate']) {
    assert.equal(parseRuntimeArgs([action, '--activate-codex-guard'], {}).runtimeActivateCodexGuard, true);
    assert.equal(parseRuntimeArgs([action, '--rebind-user-wrappers'], {}).runtimeRebindUserWrappers, true);
    assert.equal(parseRuntimeArgs([action], {}).runtimeActivateCodexGuard, undefined);
  }
  for (const action of ['status', 'detect', 'deactivate', 'rollback']) {
    assert.throws(() => parseRuntimeArgs([action, '--activate-codex-guard'], {}), /Unsupported option/);
  }
});

test('opt-in runtime install is previewable, idempotent, and rolls back owned home changes', async () => {
  const homeDir = await home(), projectDir = await home(), fixture = await home();
  const root = 'runtime-fixture';
  const distro = join(fixture, root);
  await mkdir(join(distro, 'bin'), { recursive: true });
  const identity = { schema: 'kairo.managed-identity/v1', compatibility: MANAGED_COMPATIBILITY,
    packageName: '@kal-elsam/kairo-runtime', packageVersion: '1.0.0', pluginName: 'kairo-router', pluginVersion: '0.9.1',
    sourceCommit: 'a'.repeat(40) };
  const bytes = value => ({ bytes: Buffer.byteLength(value), sha256: createHash('sha256').update(value).digest('hex') });
  const files = Object.entries({ 'bin/kairo.js': '// never executed\n', 'kairo-managed.json': JSON.stringify(identity) });
  for (const [path, body] of files) await writeFile(join(distro, path), body);
  const archive = join(fixture, 'fixture.tar.gz'), receipt = join(fixture, 'fixture.receipt.json');
  execFileSync('tar', ['-czf', archive, '-C', fixture, root]);
  await writeFile(receipt, JSON.stringify({ ...identity, schema: 'kairo.managed-receipt/v1', root,
    archive: bytes(await readFile(archive)), plugin: { version: identity.pluginVersion },
    files: files.map(([path, body]) => ({ path, ...bytes(body) })) }));
  const wrapper = renderWrapperAgent('codex');
  const wrapperPath = join(homeDir, wrapper.path), hooksPath = join(homeDir, '.codex/hooks.json');
  const foreign = { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'foreign command' }] }] } };
  await mkdir(join(homeDir, '.claude/agents'), { recursive: true });
  await mkdir(join(homeDir, '.codex'));
  await writeFile(wrapperPath, wrapper.content);
  await writeFile(hooksPath, JSON.stringify(foreign));
  const nativeCalls = [], output = [], errors = [];
  const native = async argv => { nativeCalls.push(argv); return { code: 0 }; };
  const deps = { homeDir, native, stdout: text => output.push(JSON.parse(text)), stderr: text => errors.push(text) };
  const args = ['install', '--archive', archive, '--receipt', receipt, '--rebind-user-wrappers', '--activate-codex-guard', '--json'];
  const run = (...extra) => runRuntimeCli(parseRuntimeArgs([...args, ...extra], { cwd: projectDir }), deps);
  assert.equal(await run(), 0, errors.join('\n'));
  assert.equal(output.at(-1).applied, false);
  for (const path of [wrapperPath, hooksPath]) assert.ok(output.at(-1).changes.some(change => change.path === path));
  assert.deepEqual(nativeCalls, []);
  assert.equal(await readFile(wrapperPath, 'utf8'), wrapper.content);
  assert.equal(await readFile(hooksPath, 'utf8'), JSON.stringify(foreign));
  assert.equal(await run('--yes'), 0, JSON.stringify(output.at(-1)));
  assert.match(await readFile(wrapperPath, 'utf8'), /managed\/runtimes\//);
  const changedHooks = JSON.parse(await readFile(hooksPath, 'utf8')).hooks.PreToolUse;
  assert.deepEqual(changedHooks[0], foreign.hooks.PreToolUse[0]);
  assert.match(changedHooks[1].hooks[0].command, /codex-guard-hook\.js/);
  const callsAfter = nativeCalls.length;
  assert.equal(await run('--yes'), 0);
  assert.equal(output.at(-1).action, 'unchanged');
  assert.equal(nativeCalls.length, callsAfter);
  await rollbackManagedRuntime({ homeDir, projectDir, native });
  assert.equal(await readFile(wrapperPath, 'utf8'), wrapper.content);
  assert.equal(await readFile(hooksPath, 'utf8'), JSON.stringify(foreign));

  await assert.rejects(installManagedRuntime({ homeDir, projectDir, native, archivePath: archive, receiptPath: receipt,
    rebindUserWrappers: true, activateCodexGuard: true, faultInjection: { crashDuringNative: 1 } }), /simulated crash/);
  assert.notEqual(await readFile(wrapperPath, 'utf8'), wrapper.content);
  assert.notEqual(await readFile(hooksPath, 'utf8'), JSON.stringify(foreign));
  assert.equal((await recoverManagedRuntime({ homeDir, projectDir, native })).length, 1);
  assert.equal(await readFile(wrapperPath, 'utf8'), wrapper.content);
  assert.equal(await readFile(hooksPath, 'utf8'), JSON.stringify(foreign));
});

test('blocker (b): missing state with an existing managed manifest is corrupt, never legacy', async () => {
  const homeDir = await home();
  await mkdir(join(homeDir, '.harness'), { recursive: true });
  await writeFile(join(homeDir, '.harness/state.json'), '{}');
  await fakeRuntime(homeDir, { writeState: false });
  const inspected = inspectManagedRuntime({ homeDir });
  assert.equal(inspected.state, 'corrupt');
  assert.match(inspected.reason, /missing/);
  const classified = classifyInstallation({ homeDir });
  assert.notEqual(classified.kind, 'legacy');
  assert.equal(classified.kind, 'inconsistent');
});

test('corrupt and incompatible states are told apart', async () => {
  const corrupt = await home();
  const { paths } = await fakeRuntime(corrupt);
  for (const text of ['{bad', '[]', JSON.stringify({ schema: 'kairo.managed-state/v1' })]) {
    await writeFile(paths.statePath, text);
    assert.equal(inspectManagedRuntime({ homeDir: corrupt }).state, 'corrupt', text);
  }
  const noCli = await home();
  await fakeRuntime(noCli, { cli: false });
  assert.equal(inspectManagedRuntime({ homeDir: noCli }).state, 'corrupt');
  const incompatible = await home();
  await fakeRuntime(incompatible, { compatibility: 'kairo.managed-runtime/v0' });
  const result = inspectManagedRuntime({ homeDir: incompatible });
  assert.equal(result.state, 'incompatible');
  assert.equal(classifyInstallation({ homeDir: incompatible }).kind, 'inconsistent');
});

test('a valid state resolves the bound runtime and never a PATH kairo', async () => {
  const homeDir = await home();
  const pathDir = join(scratch, 'path-bin');
  await mkdir(pathDir, { recursive: true });
  await writeFile(join(pathDir, 'kairo'), '#!/bin/sh\necho path kairo\n');
  await chmod(join(pathDir, 'kairo'), 0o755);
  const env = { ...process.env, PATH: `${pathDir}:${process.env.PATH}` };
  assert.throws(() => resolveBoundRuntime({ homeDir, env }), error => error instanceof ManagedRuntimeError && error.state === 'absent'
    && !error.message.includes(pathDir));
  const { runtimeRoot } = await fakeRuntime(homeDir);
  const bound = resolveBoundRuntime({ homeDir, env });
  assert.equal(bound.cliPath, join(runtimeRoot, 'bin/kairo.js'));
  assert.deepEqual(bound.command, [process.execPath, join(runtimeRoot, 'bin/kairo.js')]);
  assert.ok(!bound.command.includes('kairo'));
  await writeFile(managedPaths(homeDir).statePath, '{bad');
  assert.throws(() => resolveBoundRuntime({ homeDir, env }), error => error.state === 'corrupt');
});

test('managed Codex hooks point to the bound runtime, never a working tree, and never add the guard', async () => {
  const homeDir = await home();
  await mkdir(join(homeDir, '.codex'), { recursive: true });
  const { runtimeRoot } = await fakeRuntime(homeDir);
  const context = managedAdapterContext({ homeDir, runtime: resolveBoundRuntime({ homeDir }) });
  const plan = planCodexGuard(context);
  const document = JSON.parse(plan.next);
  const command = document.hooks.UserPromptSubmit[0].hooks[0].command;
  assert.ok(command.includes(join(runtimeRoot, 'src/global/hosts/codex-pacing-hook.js')));
  assert.ok(!command.includes(repoRoot));
  assert.equal(document.hooks.PreToolUse, undefined);
});

test('owned Claude wrappers are pinned to the bound runtime; other agent files stay untouched', async () => {
  const homeDir = await home();
  const project = join(scratch, 'project-wrappers');
  await mkdir(join(project, '.claude/agents'), { recursive: true });
  const owned = renderWrapperAgent('codex');
  await writeFile(join(project, owned.path), owned.content);
  const mine = '---\nname: kairo-gemini\n---\nmy own agent that runs kairo team exec\n';
  await writeFile(join(project, '.claude/agents/kairo-gemini.md'), mine);
  await fakeRuntime(homeDir);
  const runtime = resolveBoundRuntime({ homeDir });
  const plans = planOwnedWrappers({ projectDir: project, runtime });
  assert.deepEqual(plans.map(plan => plan.path), [join(project, owned.path)]);
  await applyOwnedWrappers(plans);
  const bound = await readFile(join(project, owned.path), 'utf8');
  assert.ok(bound.includes(`"${runtime.nodePath}" "${runtime.cliPath}" team exec --provider codex`));
  assert.doesNotMatch(bound, /(^|[\s'(])kairo team /m, 'no PATH kairo remains');
  assert.equal(await readFile(join(project, '.claude/agents/kairo-gemini.md'), 'utf8'), mine);
  assert.equal(planOwnedWrappers({ projectDir: project, runtime }).filter(plan => plan.changed).length, 0, 'idempotent');
});
