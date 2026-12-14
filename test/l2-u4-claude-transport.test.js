// L2 U4 (spec S4): `kairo-claude` is an execution TRANSPORT, registered beside kairo-codex and the other wrappers, never a responsibility. The Claude kit
// installs it through the one wrapper generator, bound to the managed runtime through resolveKairoCli; a Claude-routed responsibility with no
// role-named agent is reported launchable through it only when it is installed; and it opens no path around the delivery control.
// Isolated temp HOME, PATH and project only; nothing here touches the real HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MANAGED_COMPATIBILITY, ManagedRuntimeError, managedPaths } from '../src/global/runtime/managed-runtime.js';
import { TRANSPORT_DELIVERY_REFUSAL, TRANSPORT_PROVIDERS, fallbackTransportFor, isTransportAgentName, transportAgentName } from '../src/global/hosts/transport-agents.js';
import claudeCode, { WRAPPER_COMMANDS, renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { applyClaudeKit, planClaudeKit } from '../src/global/hosts/claude-kit.js';
import { planOwnedWrappers, renderBoundWrapper } from '../src/global/hosts/claude-managed-router.js';
import { listResponsibilities, responsibilityOfAgent } from '../src/global/intelligence/responsibility-registry.js';
import { loadProjectRoleCatalog, resolveAgentRole, roleAgentName } from '../src/global/intelligence/role-catalog.js';
import { evaluateAgentLaunch } from '../src/global/team/claude-hooks.js';
import { responsibilityLaunchState } from '../src/global/team/responsibility-launch.js';
import { parseAgentFile, resolveSeatLaunch } from '../src/global/team/native-agent-map.js';
import { checkToolCall } from '../src/global/team/write-guard.js';
import { guardRole } from '../src/global/hosts/codex-guard-hook.js';

const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-u4-'));
console.log(`l2 u4 scratch: ${scratch}`);
test.after(() => rm(scratch, { recursive: true, force: true }));
let count = 0;
const fresh = async () => { const dir = join(scratch, `w${++count}`); await mkdir(dir, { recursive: true }); return dir; };

// A world: a HOME, a PATH directory that holds the named executables, and the project. The executables are never run.
async function world(commands = []) {
  const root = await fresh();
  const homeDir = join(root, 'home');
  const bin = join(root, 'bin');
  await mkdir(join(homeDir, '.claude'), { recursive: true });
  await mkdir(bin);
  for (const command of commands) await writeFile(join(bin, command), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  return { root, homeDir, env: { PATH: bin }, projectDir: join(root, 'project') };
}

// A managed runtime bound by runtime.json (same shape the installer writes; see l2-u1-kairo-cli-resolution.test.js).
async function bindRuntime(homeDir) {
  const paths = managedPaths(homeDir);
  const runtimeRoot = join(paths.runtimesDir, '1.0.0-abc');
  await mkdir(join(runtimeRoot, 'bin'), { recursive: true });
  const identity = { schema: 'kairo.managed-identity/v1', compatibility: MANAGED_COMPATIBILITY, packageName: '@kal-elsam/kairo-runtime',
    packageVersion: '1.0.0', pluginName: 'kairo-router', pluginVersion: '0.9.1', sourceCommit: 'a'.repeat(40) };
  await writeFile(join(runtimeRoot, 'kairo-managed.json'), JSON.stringify(identity));
  await writeFile(join(runtimeRoot, 'bin/kairo.js'), '// bound cli\n');
  const state = { schema: 'kairo.managed-state/v1', compatibility: MANAGED_COMPATIBILITY, packageName: identity.packageName, packageVersion: '1.0.0',
    pluginVersion: '0.9.1', sourceCommit: identity.sourceCommit, archiveSha256: 'b'.repeat(64), receiptSha256: 'c'.repeat(64), runtimeRoot,
    nodePath: process.execPath, cliPath: join(runtimeRoot, 'bin/kairo.js') };
  await mkdir(paths.root, { recursive: true });
  await writeFile(paths.statePath, JSON.stringify(state));
  return state;
}
const wrapperOf = plan => plan.files.find(file => file.name === 'kairo-claude');
const catalog = loadProjectRoleCatalog({ projectRoot: null });

// ---- rule 1: kairo-claude is in the transport registry, and never a responsibility ----------------------------------------------------------------

test('U4 rule 1: kairo-claude sits in the transport registry beside the other wrappers and is never a responsibility', () => {
  assert.ok(TRANSPORT_PROVIDERS.includes('claude'));
  assert.equal(transportAgentName('claude'), 'kairo-claude');
  assert.equal(isTransportAgentName('kairo-claude'), true);
  for (const provider of ['codex', 'cursor', 'gemini', 'opencode']) assert.ok(TRANSPORT_PROVIDERS.includes(provider), provider);
  // The two registries stay apart: no responsibility is named like a transport and no transport name resolves to a role.
  for (const entry of listResponsibilities(catalog)) assert.equal(isTransportAgentName(entry.agent), false, entry.role);
  assert.equal(responsibilityOfAgent(catalog, 'kairo-claude'), null);
  assert.equal(resolveAgentRole(catalog, 'kairo-claude'), null);
  assert.equal(roleAgentName('Claude'), null, 'a role whose derived name is the transport name has no agent name');
  // The transport a launch may fall back to when no role-named agent exists is Claude's contained path only; no other provider gains one.
  assert.equal(fallbackTransportFor('claude'), 'kairo-claude');
  for (const provider of ['codex', 'cursor', 'gemini', 'opencode', 'opencode-go', 'opencode-zen', 'pi', undefined, null, '']) assert.equal(fallbackTransportFor(provider), null, String(provider));
});

// ---- rule 2: the generated wrapper runs the CLI resolveKairoCli yields; a lost or corrupt runtime refuses --------------------------------------------

test('U4 rule 2a: a Claude CLI on PATH makes the kit install kairo-claude, generated by the one wrapper generator', async () => {
  const w = await world(['claude']);
  const plan = await planClaudeKit({ homeDir: w.homeDir, env: w.env });
  const wrapper = wrapperOf(plan);
  assert.equal(wrapper.kind, 'wrapper');
  assert.equal(wrapper.action, 'create');
  assert.equal(wrapper.path, join(w.homeDir, '.claude/agents/kairo-claude.md'));
  // Legacy home (no managed evidence): byte-identical to the generator's own output, the `kairo` on PATH.
  assert.equal(wrapper.content, renderWrapperAgent('claude').content);
  assert.match(wrapper.content, /kairo team exec --provider claude --model "\$model" --no-record/);
  assert.match(wrapper.content, /^name: kairo-claude$/m);
  assert.match(wrapper.content, /<!-- kairo-role: v1 host=claude-code role=kairo-claude -->/);
});

test('U4 rule 2b: with a managed runtime the wrapper runs the bound node and CLI, never a PATH kairo', async () => {
  const w = await world(['claude']);
  const bound = await bindRuntime(w.homeDir);
  const wrapper = wrapperOf(await planClaudeKit({ homeDir: w.homeDir, env: w.env }));
  assert.ok(wrapper.content.includes(`"${bound.nodePath}" "${bound.cliPath}" team exec --provider claude --model "$model" --no-record`));
  assert.doesNotMatch(wrapper.content, /(^|[\s'"`(])kairo team /m, 'no bare kairo command is left in the wrapper');
  const written = await applyClaudeKit({ yes: true, homeDir: w.homeDir, env: w.env });
  assert.equal(written.applied, true);
  assert.ok((await readdir(join(w.homeDir, '.claude/agents'))).includes('kairo-claude.md'));
});

test('U4 rule 2c: a lost or a corrupt runtime refuses and writes no wrapper', async () => {
  const lost = await world(['claude']);
  await bindRuntime(lost.homeDir);
  await rm(managedPaths(lost.homeDir).statePath);
  const corrupt = await world(['claude']);
  await mkdir(managedPaths(corrupt.homeDir).root, { recursive: true });
  await writeFile(managedPaths(corrupt.homeDir).statePath, '{not json');
  for (const [state, w] of [['lost', lost], ['corrupt', corrupt]]) {
    await assert.rejects(planClaudeKit({ homeDir: w.homeDir, env: w.env }), error => error instanceof ManagedRuntimeError && error.state === state, state);
    await assert.rejects(applyClaudeKit({ yes: true, homeDir: w.homeDir, env: w.env }), ManagedRuntimeError, state);
    assert.equal((await readdir(join(w.homeDir, '.claude'))).includes('agents'), false, `${state}: nothing was written`);
  }
});

test('managed setup leaves an existing home wrapper for explicit journaled rebinding', async () => {
  const w = await world(['claude']);
  await bindRuntime(w.homeDir);
  const wrapper = renderWrapperAgent('claude');
  const path = join(w.homeDir, wrapper.path);
  await mkdir(join(w.homeDir, '.claude/agents'));
  await writeFile(path, wrapper.content);
  const options = { homeDir: w.homeDir, env: w.env, preserveManagedWrappers: true };
  const preview = await planClaudeKit(options);
  assert.equal(preview.files.find(file => file.path === path).action, 'skip-managed-rebind');
  const result = await applyClaudeKit({ ...options, yes: true });
  assert.equal(result.files.find(file => file.path === path).action, 'skip-managed-rebind');
  assert.equal(await readFile(path, 'utf8'), wrapper.content);
});

test('U4 rule 2d: an installed kairo-claude is re-pinned to the bound runtime like every owned wrapper, and a foreign file is left alone', async () => {
  const w = await world();
  const runtime = { nodePath: '/opt/kairo/bin/node', cliPath: '/opt/kairo/runtime/bin/kairo.js' };
  const agents = join(w.projectDir, '.claude/agents');
  await mkdir(agents, { recursive: true });
  await writeFile(join(agents, 'kairo-claude.md'), renderWrapperAgent('claude').content);
  const [plan] = planOwnedWrappers({ projectDir: w.projectDir, runtime });
  assert.equal(plan.path, join(agents, 'kairo-claude.md'));
  assert.equal(plan.changed, true);
  assert.equal(plan.next, renderBoundWrapper('claude', runtime).content);
  assert.ok(plan.next.includes('"/opt/kairo/bin/node" "/opt/kairo/runtime/bin/kairo.js" team exec --provider claude'));
  await writeFile(join(agents, 'kairo-claude.md'), '---\nname: kairo-claude\n---\nmy own agent\n');
  assert.deepEqual(planOwnedWrappers({ projectDir: w.projectDir, runtime }), [], 'a file without the ownership marker is never planned');
});

// ---- rule 3: delivery control cannot be skipped through the transport ------------------------------------------------------------------------------

const DELIVERY = ['git push', 'git push origin main', 'git -C . push --force', 'git --no-pager push', 'env git push', 'rtk git push', "sh -c 'git push'", 'cd . && git push',
  'gh pr create --fill', 'gh pr edit 1 --title x', 'gh pr merge 1', 'gh pr ready 1', 'gh pr comment 1 -b x', 'gh release create v1', 'gh -R o/r pr merge 1'];
const guard = (agent, command) => checkToolCall({ host: 'claude-code', role: guardRole(agent), tool: 'Bash', command }, { homeDir: '/nonexistent-kairo-home' });

test('U4 rule 3a: every delivery command is denied for kairo-claude, with the same decision kairo-codex gets', () => {
  for (const command of DELIVERY) {
    const decision = guard('kairo-claude', command);
    assert.equal(decision.allow, false, command);
    assert.deepEqual(decision, guard('kairo-codex', command), `${command}: the transport adds no path the other transports lack`);
  }
});

test('U4 rule 3b: the transport name carries no delivery permission: it resolves to no role and the launch evaluation treats it as a wrapper only', () => {
  assert.equal(guardRole('kairo-claude'), 'kairo-claude', 'the guard sees the transport name, which no role registry entry carries');
  assert.equal(checkToolCall({ host: 'claude-code', role: 'kairo-claude', tool: 'Bash', command: 'git status' }, {}).allow, false, 'an unknown role is denied even a read');
  assert.equal(evaluateAgentLaunch('kairo-claude', catalog, new Set(['kairo-claude'])).allowed, true, 'launching the wrapper is allowed (it is how a contained role runs)');
  assert.equal(responsibilityOfAgent(catalog, 'kairo-claude'), null, 'so launching it never stands for the Deliverer');
});

// ---- rule 4: a Claude-routed responsibility is launchable through kairo-claude only when the wrapper is installed ---------------------------------

const wrapperInfo = () => parseAgentFile(renderWrapperAgent('claude').content, 'kairo-claude.md');
const EXPLORER = { role: 'Explorer', provider: 'claude', modelId: 'claude-haiku-5-5' };
const resolve = (seat, installed) => resolveSeatLaunch({ seat, strictAgent: roleAgentName(seat.role), installedAgents: new Map(installed.map(info => [info.name, info])),
  userAgents: new Set(installed.map(info => info.name)), roleCatalog: catalog });

test('U4 rule 4a: a Claude seat with no role-named agent launches through kairo-claude only when kairo-claude is installed', () => {
  const without = resolve(EXPLORER, []);
  assert.equal(without.launchable, false, 'not installed: the report stays what it was');
  assert.equal(without.reasonCode, 'no_native_agent');
  const through = resolve(EXPLORER, [wrapperInfo()]);
  assert.deepEqual({ agent: through.agent, source: through.source, launchable: through.launchable, modelPinned: through.modelPinned, reason: through.reason },
    { agent: 'kairo-claude', source: 'governed-transport', launchable: true, modelPinned: false, reason: null });
});

test('U4 rule 4b: the role-named agent keeps priority, and no other provider gains a transport launch', () => {
  const own = resolve(EXPLORER, [wrapperInfo(), parseAgentFile('---\nname: kairo-explorer\ndescription: x\n---\nbody\n', 'kairo-explorer.md')]);
  assert.deepEqual({ agent: own.agent, source: own.source, launchable: own.launchable }, { agent: 'kairo-explorer', source: 'kairo-role', launchable: true });
  const codex = resolve({ ...EXPLORER, provider: 'codex', modelId: 'gpt-6.1-sol' }, [wrapperInfo()]);
  assert.equal(codex.launchable, false, 'a Codex seat never launches through the Claude transport');
  assert.equal(codex.agent, 'kairo-explorer');
});

test('U4 rule 4c: the responsibility row reports the transport as the launch agent, and never as the responsibility', () => {
  const known = new Set(['kairo-claude']);
  const through = responsibilityLaunchState({ role: 'Explorer', catalog, known, provider: 'claude' });
  assert.deepEqual({ agent: through.agent, state: through.state, launchable: through.launchable, launchAgent: through.launchAgent, transport: through.transport },
    { agent: 'kairo-explorer', state: 'launchable', launchable: true, launchAgent: 'kairo-claude', transport: 'kairo-claude' });
  for (const [label, args] of [['wrapper not installed', { known: new Set(), provider: 'claude' }], ['Codex seat', { known, provider: 'codex' }], ['no seat', { known }]]) {
    const state = responsibilityLaunchState({ role: 'Explorer', catalog, ...args });
    assert.equal(state.launchable, false, label);
    assert.equal(state.launchAgent, null, label);
    assert.equal(Object.hasOwn(state, 'transport'), false, `${label}: no transport field unless the transport launches it`);
  }
  // A name that is not a responsibility stays one: the transport launches no such thing.
  const legacy = responsibilityLaunchState({ role: 'Architect', catalog, known, provider: 'claude' });
  assert.equal(legacy.state, 'not-a-responsibility');
  assert.equal(legacy.launchable, false);
});

// ---- rule 5 (follow-up): a delivering role never launches through the transport until T6 binds delivery authorization ------------------------------

const DELIVERER = { role: 'Deliverer', provider: 'claude', modelId: 'claude-sonnet-5-5' };

test('U4 rule 5a: a Claude Deliverer seat stays unlaunchable even with kairo-claude installed, with a reason that names T6 and MA55', () => {
  const without = resolve(DELIVERER, []);
  const through = resolve(DELIVERER, [wrapperInfo()]);
  assert.equal(through.launchable, false);
  assert.equal(through.agent, 'kairo-deliverer');
  assert.equal(through.source, null);
  assert.equal(through.reasonCode, 'no_native_agent');
  assert.match(through.reason, /T6/);
  assert.match(through.reason, /MA55/);
  assert.match(through.reason, /kairo-claude/);
  assert.equal(without.reason.includes('T6'), false, 'not installed: the reason is the previous one');
  assert.equal(without.reasonCode, 'no_native_agent');
  // The seat of a role that does not deliver keeps launching through the transport.
  assert.equal(resolve(EXPLORER, [wrapperInfo()]).launchable, true);
  // An installed role agent still launches the Deliverer as before.
  const own = resolve(DELIVERER, [wrapperInfo(), parseAgentFile('---\nname: kairo-deliverer\ndescription: x\n---\nbody\n', 'kairo-deliverer.md')]);
  assert.deepEqual({ agent: own.agent, source: own.source, launchable: own.launchable }, { agent: 'kairo-deliverer', source: 'kairo-role', launchable: true });
});

test('U4 rule 5b: the Deliverer row is unlaunchable through the transport and the rule is the one fallbackTransportFor states', () => {
  const state = responsibilityLaunchState({ role: 'Deliverer', catalog, known: new Set(['kairo-claude']), provider: 'claude' });
  assert.equal(state.launchable, false);
  assert.equal(state.launchAgent, null);
  assert.equal(Object.hasOwn(state, 'transport'), false);
  assert.match(state.reason, /T6/);
  assert.match(state.reason, /MA55/);
  assert.equal(fallbackTransportFor('claude', 'authorized-delivery'), null);
  assert.ok(TRANSPORT_DELIVERY_REFUSAL('kairo-claude').indexOf('MA55)') < 40, 'the router plan table cuts a reason at 60 characters: T6 and MA55 must come first');
  for (const permission of ['scoped-write', 'read-only', 'scratch-only', 'docs-only', null, undefined]) assert.equal(fallbackTransportFor('claude', permission), 'kairo-claude', String(permission));
  // The delivery commands stay denied for the transport, as rule 3 proved.
  assert.equal(guard('kairo-claude', 'git push').allow, false);
});

// ---- previous behavior: the existing wrappers are unchanged ----------------------------------------------------------------------------------------

test('U4 previous behavior: the six provider wrappers, their installed set and their bytes are unchanged', async () => {
  assert.deepEqual(Object.keys(WRAPPER_COMMANDS), ['codex', 'opencode', 'opencode-go', 'opencode-zen', 'cursor', 'gemini']);
  const all = ['codex', 'opencode', 'cursor-agent', 'gemini'];
  const w = await world(all);
  assert.deepEqual(claudeCode.renderWrapperAgents({ env: w.env }).map(entry => entry.role), ['kairo-codex', 'kairo-opencode', 'kairo-opencode-go', 'kairo-opencode-zen', 'kairo-cursor', 'kairo-gemini'],
    'without a Claude CLI on PATH the installed set is exactly what it was');
  const plan = await planClaudeKit({ homeDir: w.homeDir, env: w.env });
  assert.equal(wrapperOf(plan), undefined);
  for (const provider of ['codex', 'opencode', 'cursor', 'gemini']) {
    assert.equal(plan.files.find(file => file.name === `kairo-${provider}`).content, renderWrapperAgent(provider).content, provider);
  }
  // With a Claude CLI too, the six are the same and kairo-claude is added after them.
  const both = await world([...all, 'claude']);
  assert.deepEqual(claudeCode.renderWrapperAgents({ env: both.env }).map(entry => entry.role).slice(0, 6), ['kairo-codex', 'kairo-opencode', 'kairo-opencode-go', 'kairo-opencode-zen', 'kairo-cursor', 'kairo-gemini']);
  assert.equal(claudeCode.renderWrapperAgents({ env: both.env }).at(-1).role, 'kairo-claude');
});
