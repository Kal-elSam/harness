import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildAdapterContext } from '../src/global/adapter-context.js';
import codex from '../src/global/adapters/codex.js';
import { applyRoleFiles, retireRoleFiles } from '../src/global/hosts/index.js';

const root = await mkdtemp(join(tmpdir(), 'kairo-u6-guards-'));
console.log(`U6 scratch: ${root}`);
const hook = resolve('src/global/hosts/codex-guard-hook.js');
const patch = '*** Begin Patch\n*** Add File: src/x.js\n+x\n*** End Patch';

test('Codex executable hook denies orchestrator write_stdin characters but allows empty polls', () => {
  for (const chars of ['!touch src/escaped.js\n', '', null, false, 0, [], {}]) {
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', agent_type: 'orchestrator', tool_name: 'write_stdin', tool_input: { session_id: 123, chars } }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const output = JSON.parse(result.stdout);
    if (chars === '') assert.deepEqual(output, {});
    else {
      assert.equal(output.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(output.hookSpecificOutput.permissionDecisionReason, /stdin|interactive/i);
    }
  }
});

// The executable hook must preserve delegation without issuing a host permission approval.
test('Codex orchestrator can spawn_agent through the executable hook', () => {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', agent_type: 'default', tool_name: 'spawn_agent', tool_input: { message: 'Inspect the bounded scope' } }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {});
});

// OpenCode primary sessions must delegate through the real core guard transport.
test('OpenCode primary orchestrator can execute task', async () => {
  const { createKairoGuardSetup } = await import('../src/global/hosts/opencode-guard-plugin.js');
  let callback;
  await createKairoGuardSetup()({
    location: { directory: root },
    session: { get: async ({ sessionID }) => ({ id: sessionID }) },
    tool: { hook: async (name, fn) => { assert.equal(name, 'execute.before'); callback = fn; } },
  });
  await callback({ sessionID: 'primary', tool: 'task', input: { prompt: 'Inspect the bounded scope' } });
});

for (const [shape, tool_input] of Object.entries({ string: patch, command: { command: patch }, patch: { patch }, input: { input: patch } })) {
  test(`Codex apply_patch ${shape} allows builders and denies orchestrators`, () => {
    for (const agent_type of ['builder', 'default']) {
      const result = spawnSync(process.execPath, [hook], {
        input: JSON.stringify({ hook_event_name: 'PreToolUse', agent_type, tool_name: 'apply_patch', tool_input }), encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      const output = JSON.parse(result.stdout);
      if (agent_type === 'builder') assert.deepEqual(output, {});
      else assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    }
  });
}

test('OpenCode apply_patch patchText allows child builders and denies orchestrators', async () => {
  const { createKairoGuardSetup } = await import('../src/global/hosts/opencode-guard-plugin.js');
  let callback;
  await createKairoGuardSetup()({
    location: { directory: root },
    session: { get: async ({ sessionID }) => ({ id: sessionID, parentID: sessionID === 'child' ? 'primary' : null }) },
    tool: { hook: async (name, fn) => { callback = fn; } },
  });
  const event = { agent: 'builder', tool: 'apply_patch', input: { patchText: patch } };
  await callback({ ...event, sessionID: 'child' });
  await assert.rejects(callback({ ...event, sessionID: 'primary' }), /denied/i);
  await assert.rejects(callback({ ...event, sessionID: 'child', agent: 'default' }), /denied/i);
});

test('apply_patch missing or empty text fails closed even with explicit paths', async () => {
  const { guardToolCall } = await import('../src/global/hosts/codex-guard-hook.js');
  for (const host of ['codex', 'opencode']) {
    for (const input of [undefined, '', {}, ...['command', 'patch', 'input', 'patchText'].flatMap(key =>
      ['', '   ', 123].map(value => ({ [key]: value, paths: ['src/x.js'] })))]) {
      assert.equal(guardToolCall({ host, role: 'Builder', tool: 'apply_patch', input }).allow, false, `${host}: ${JSON.stringify(input)}`);
    }
  }
});

// Runtime Convergence S3: the pacing plan and the PreToolUse guard registration are separate. A sync of routes or
// pacing never activates the guard incidentally; activation is an explicit, separate plan.
test('Codex pacing sync never adds the PreToolUse guard and preserves third-party hooks', async () => {
  const homeDir = join(root, 'home-pacing-only');
  await mkdir(join(homeDir, '.codex'), { recursive: true });
  const path = join(homeDir, '.codex/hooks.json');
  const user = { hooks: [{ type: 'command', command: 'echo user' }] };
  await writeFile(path, JSON.stringify({ hooks: { PreToolUse: [user], Stop: [user] } }));
  const context = buildAdapterContext({ homeDir, packageRoot: resolve('.'), components: [], timestamp: 'u6' });
  const plan = codex.plan(context);
  assert.equal(JSON.parse(await readFile(path)).hooks.PreToolUse.length, 1, 'planning is read-only');
  await codex.apply(context, plan);
  const installed = JSON.parse(await readFile(path));
  assert.deepEqual(installed.hooks.PreToolUse, [user], 'sync must not register the guard');
  assert.deepEqual(installed.hooks.Stop, [user]);
  assert.equal(installed.hooks.UserPromptSubmit.length, 1);
  assert.match(installed.hooks.UserPromptSubmit[0].hooks[0].command, /codex-pacing-hook\.js/);
  assert.equal(codex.needsSync(context), false);
  await codex.apply(context, codex.plan(context));
  assert.deepEqual(JSON.parse(await readFile(path)), installed, 'a second sync changes nothing');
  await codex.uninstall(context, {});
  const remaining = JSON.parse(await readFile(path));
  assert.deepEqual(remaining.hooks.PreToolUse, [user]);
  assert.deepEqual(remaining.hooks.Stop, [user]);
  assert.equal(remaining.hooks.UserPromptSubmit, undefined);
});

test('Codex guard registers only on explicit activation; sync keeps and repoints it without duplicates; uninstall removes it', async () => {
  const { planCodexGuard } = await import('../src/global/hosts/codex-guard-hook.js');
  const { applyCodexPacing } = await import('../src/global/hosts/codex-pacing-config.js');
  const homeDir = join(root, 'home-explicit-guard');
  await mkdir(join(homeDir, '.codex'), { recursive: true });
  const path = join(homeDir, '.codex/hooks.json');
  const user = { hooks: [{ type: 'command', command: 'echo user' }] };
  await writeFile(path, JSON.stringify({ hooks: { PreToolUse: [user] } }));
  const first = buildAdapterContext({ homeDir, packageRoot: join(root, 'runtime-a'), components: [], timestamp: 'u6a' });
  await applyCodexPacing(first, planCodexGuard(first, false, { activate: true }));
  const activated = JSON.parse(await readFile(path));
  assert.equal(activated.hooks.PreToolUse.length, 2);
  assert.deepEqual(activated.hooks.PreToolUse[0], user);
  assert.match(activated.hooks.PreToolUse[1].hooks[0].command, /runtime-a[/\\]src[/\\]global[/\\]hosts[/\\]codex-guard-hook\.js/);
  // A later sync from another runtime root keeps the already active guard, repoints it in place and adds nothing.
  const second = buildAdapterContext({ homeDir, packageRoot: join(root, 'runtime-b'), components: [], timestamp: 'u6b' });
  await codex.apply(second, codex.plan(second));
  const synced = JSON.parse(await readFile(path));
  assert.equal(synced.hooks.PreToolUse.length, 2);
  assert.deepEqual(synced.hooks.PreToolUse[0], user);
  assert.match(synced.hooks.PreToolUse[1].hooks[0].command, /runtime-b/);
  assert.doesNotMatch(JSON.stringify(synced), /runtime-a/);
  assert.equal(synced.hooks.UserPromptSubmit.length, 1);
  await codex.uninstall(second, {});
  assert.deepEqual(JSON.parse(await readFile(path)).hooks.PreToolUse, [user]);
});

test('Codex hook translates core denials and preserves read-only calls through its executable interface', () => {
  for (const agent_type of [undefined, 'default', 'execution-coordinator']) {
    for (const [tool_name, tool_input] of [['apply_patch', '*** Begin Patch\n*** Add File: src/x.js\n+x\n*** End Patch'], ['exec_command', { cmd: 'touch src/x.js' }]]) {
      const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ hook_event_name: 'PreToolUse', agent_type, tool_name, tool_input }), encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const output = JSON.parse(result.stdout).hookSpecificOutput;
      assert.equal(output.hookEventName, 'PreToolUse');
      assert.equal(output.permissionDecision, 'deny');
      assert.ok(output.permissionDecisionReason);
    }
  }
  const run = input => spawnSync(process.execPath, [hook], { input, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(run(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'git status --short' } })).stdout), {});
  assert.equal(JSON.parse(run('{bad').stdout).hookSpecificOutput.permissionDecision, 'deny');
  const builder = run(JSON.stringify({ hook_event_name: 'PreToolUse', agent_type: 'builder', tool_name: 'apply_patch', tool_input: '*** Begin Patch\n*** Add File: src/x.js\n+x\n*** End Patch' }));
  assert.deepEqual(JSON.parse(builder.stdout), {});
});

test('OpenCode host sync extends the existing plugin, preserving shell identity, foreign files and retirement', async () => {
  const projectRoot = join(root, 'project');
  const options = { projectRoot, host: 'opencode', catalog: { registry: {} }, env: {}, yes: true };
  await applyRoleFiles(options);
  const path = join(projectRoot, '.opencode/plugins/kairo-host.js');
  const content = await readFile(path, 'utf8');
  assert.match(content, /create\.before/);
  assert.match(content, /KAIRO_HOST = "opencode"/);
  assert.match(content, /createKairoGuardSetup/);
  assert.equal((await applyRoleFiles(options)).applied, false);
  await retireRoleFiles(options);
  await mkdir(join(projectRoot, '.opencode/plugins'), { recursive: true });
  await writeFile(path, '// user plugin\n');
  await applyRoleFiles(options);
  await retireRoleFiles(options);
  assert.equal(await readFile(path, 'utf8'), '// user plugin\n');
});

test('OpenCode tool.execute.before denies primary writes and coordinator writes through core, leaving child builders working', async () => {
  const { createKairoGuardSetup } = await import('../src/global/hosts/opencode-guard-plugin.js');
  let callback;
  const setup = createKairoGuardSetup({ nodePath: process.execPath });
  await setup({ location: { directory: root }, session: { get: async ({ sessionID }) => ({ id: sessionID, parentID: sessionID === 'primary' ? null : 'primary' }) },
    tool: { hook: async (name, fn) => { assert.equal(name, 'execute.before'); callback = fn; } } });
  await assert.rejects(callback({ sessionID: 'primary', agent: 'builder', tool: 'write', input: { filePath: 'src/x.js' } }), /denied|permission/i);
  await assert.rejects(callback({ sessionID: 'child', agent: 'execution-coordinator', tool: 'bash', input: { command: 'touch src/x.js' } }), /permission/i);
  await callback({ sessionID: 'primary', tool: 'read', input: { filePath: 'src/x.js' } });
  await callback({ sessionID: 'child', agent: 'builder', tool: 'write', input: { filePath: 'src/x.js' } });
});

test('guard transports fail closed on malformed/unavailable core responses without trusting role claims', async () => {
  const { guardToolCall, runCodexGuardHook } = await import('../src/global/hosts/codex-guard-hook.js');
  for (const run of [() => { throw new Error('unavailable'); }, () => ({ status: 0, stdout: '{bad' }), () => ({ status: 1, stdout: '{"allow":true,"reason":"bad status"}' })]) {
    assert.equal(guardToolCall({ host: 'codex', tool: 'read', input: {} }, { run }).allow, false);
  }
  assert.equal(runCodexGuardHook({ hook_event_name: 'PreToolUse', tool_name: 123 }).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(runCodexGuardHook({ hook_event_name: 'PreToolUse', tool_name: 'write', tool_input: { role: 'Builder', filePath: 'src/x.js' } }).hookSpecificOutput.permissionDecision, 'deny');
});

test('host guard preserves existing workflow and wrapper role aliases without widening unknown agents', async () => {
  const { guardRole, guardToolCall } = await import('../src/global/hosts/codex-guard-hook.js');
  assert.equal(guardRole('odd-worker'), 'Builder');
  assert.equal(guardRole('team-builder-codex'), 'Builder');
  assert.equal(guardRole('odd-verify'), 'Quality Lead');
  assert.equal(guardRole('unknown-agent'), 'unknown-agent');
  assert.equal(guardToolCall({ host: 'codex', role: guardRole('odd-worker'), tool: 'write', input: { file_path: 'src/a.js' } }).allow, true);
});
