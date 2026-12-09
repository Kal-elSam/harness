// Runtime Convergence S2 and S7: managed components resolve the bound runtime from installed managed state, never from
// PATH or a working tree, and the states valid, absent, corrupt and incompatible stay distinct. Isolated temp HOME only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MANAGED_COMPATIBILITY, ManagedRuntimeError, classifyInstallation, inspectManagedRuntime, managedAdapterContext,
  managedPaths, resolveBoundRuntime
} from '../src/global/runtime/managed-runtime.js';
import { planOwnedWrappers, applyOwnedWrappers } from '../src/global/hosts/claude-managed-router.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { planCodexGuard } from '../src/global/hosts/codex-guard-hook.js';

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
