// Stage 02 Unit 6 open issue 3 (S6): the `kairo team guard` command routes its native agent launch decision through the same launch gate as
// the Codex guard hook, so every direction answers from one authority. The real CLI in a child process against a scratch world (the core-hook
// matrix world); the authority is activated only inside that scratch HOME. No hook is registered in any real configuration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { matrixWorld, BUILDER_TEAM, ACTIVE, V1, KAIRO_BIN, coreEnv } from './core-hook/helpers.js';
import { accountLedgerPath } from '../src/global/team/launch-authority.js';
import { LAUNCH_AUTHORITY_PROTOCOL } from '../src/global/team/launch-gate.js';
import { loadLaunchGate, runCodexGuardHook } from '../src/global/hosts/codex-guard-hook.js';

const AUTHORITY = { ...ACTIVE, activation: { ...ACTIVE.activation, protocolVersions: [V1, LAUNCH_AUTHORITY_PROTOCOL] } };

async function world(label, { authority = true } = {}) {
  const w = await matrixWorld(label, { team: BUILDER_TEAM });
  await w.setContract(authority ? AUTHORITY : ACTIVE);
  return w;
}

const guard = (w, call) => {
  const ran = spawnSync(process.execPath, [KAIRO_BIN, 'team', 'guard', '--json'], { cwd: w.dirs.project, env: coreEnv(w.dirs), input: JSON.stringify(call), encoding: 'utf8', timeout: 60000 });
  return { status: ran.status, stderr: ran.stderr, decision: JSON.parse(ran.stdout) };
};
const bytes = async path => { try { return await readFile(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

test('U6 guard rule 1: kairo team guard declines a native Codex spawn_agent while the authority is active, with the Codex guard hook reason', async () => {
  const w = await world('u6-guard-codex');
  const ran = guard(w, { host: 'codex', tool: 'spawn_agent', agent: 'kairo-builder' });
  assert.equal(ran.status, 1, ran.stderr);
  assert.equal(ran.decision.allow, false);
  assert.match(ran.decision.reason, /launch authority is active/);
  assert.match(ran.decision.reason, /kairo team exec --role "Builder"/);
  // One authority: the hook's own native check gives the same reason for the same spawned agent.
  await loadLaunchGate();
  const hook = runCodexGuardHook({ hook_event_name: 'PreToolUse', agent_type: 'default', tool_name: 'spawn_agent', cwd: w.dirs.project, tool_input: { message: 'x', agent_type: 'kairo-builder' } },
    { homeDir: w.dirs.harness });
  assert.equal(hook.hookSpecificOutput.permissionDecisionReason, ran.decision.reason);
  assert.equal(await bytes(accountLedgerPath(w.dirs.harness)), null, 'a guard decision issues and reserves nothing');
});

test('U6 guard rule 2: a native spawn without a role is declined while the authority is active', async () => {
  const w = await world('u6-guard-no-role');
  const ran = guard(w, { host: 'codex', tool: 'spawn_agent' });
  assert.equal(ran.status, 1);
  assert.match(ran.decision.reason, /without a role/);
});

test('U6 guard rule 3: an OpenCode native task launch goes through the same gate', async () => {
  const w = await world('u6-guard-opencode');
  const ran = guard(w, { host: 'opencode', tool: 'task', agent: 'kairo-builder' });
  assert.equal(ran.status, 1);
  assert.match(ran.decision.reason, /Native opencode agent launch of role "Builder" refused: launch authority is active/);
});

test('U6 guard previous behavior: tool calls that launch no agent, and every call while the authority is not activated, are decided as before', async () => {
  const w = await world('u6-guard-other-tools');
  assert.deepEqual(guard(w, { host: 'codex', tool: 'Bash', command: 'git status' }), { status: 0, stderr: '', decision: { allow: true, reason: 'Command permitted by role permission' } });
  assert.deepEqual(guard(w, { host: 'codex', tool: 'wait_agent' }), { status: 0, stderr: '', decision: { allow: true, reason: 'Host coordination tool' } });
  const v = await world('u6-guard-inactive', { authority: false });
  for (const call of [{ host: 'codex', tool: 'spawn_agent', agent: 'kairo-builder' }, { host: 'codex', tool: 'spawn_agent' }, { host: 'opencode', tool: 'task' }]) {
    assert.deepEqual(guard(v, call), { status: 0, stderr: '', decision: { allow: true, reason: 'Host coordination tool' } }, JSON.stringify(call));
  }
});
