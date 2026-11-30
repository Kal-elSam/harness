// Stage 02 Unit 6 (S6): launch authority on the launch path, before dispatch. Real scratch state (the core-hook matrix world), the real core
// decision, a stub child process (no model is ever launched). Admission and the authority are activated only inside each scratch HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { matrixWorld, BUILDER_TEAM, ACTIVE, V1, KAIRO_BIN, coreEnv, registerAgents } from './core-hook/helpers.js';
import { appendObservedWindows } from '../src/global/observability/usage-samples.js';
import { accountLedgerPath, authorityKeyPath, consumeGrant, readAuthorityState } from '../src/global/team/launch-authority.js';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { admitRunLaunch, LAUNCH_AUTHORITY_PROTOCOL, reconcileLaunchAuthority } from '../src/global/team/launch-gate.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { runTeamCheckAgentCli } from '../src/global/team/claude-hooks.js';
import { loadLaunchGate, runCodexGuardHook } from '../src/global/hosts/codex-guard-hook.js';

const MIN = 60000, HOUR = 3600000;
const AUTHORITY = { ...ACTIVE, activation: { ...ACTIVE.activation, protocolVersions: [V1, LAUNCH_AUTHORITY_PROTOCOL] } };
const TEAM_EXEC_URL = pathToFileURL(join(process.cwd(), 'src/global/team/team-exec.js')).href;

/** A project with admission and the launch authority active (scratch only) and trusted observed Codex quota. */
async function governed(label, { authority = true, quota = true } = {}) {
  const w = await matrixWorld(label, { team: BUILDER_TEAM });
  await w.setContract(authority ? AUTHORITY : ACTIVE);
  if (quota) {
    const now = Date.now();
    await appendObservedWindows(w.dirs.harness, 'codex', [{ window: '5h', remainingPercent: 100, resetsAt: now + 2 * HOUR }, { window: 'weekly', remainingPercent: 100, resetsAt: now + 100 * HOUR }],
      { now: () => now, source: 'codex-app-server' });
  }
  return w;
}

const bytes = async path => { try { return await readFile(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
async function snapshot(w) {
  return { account: await bytes(accountLedgerPath(w.dirs.harness)), key: await bytes(authorityKeyPath(w.dirs.harness)), project: await bytes(launchLedgerPath(w.dirs.harness, w.dirs.project)) };
}
const ledgerRows = async w => ((await bytes(launchLedgerPath(w.dirs.harness, w.dirs.project)))?.toString() ?? '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const state = (w, now) => readAuthorityState({ homeDir: w.dirs.harness, ...(now ? { now } : {}) });

/** In-process team exec against the world; `onSpawn` sees the authority state at the moment of the spawn. */
async function exec(w, options = {}, { exitCode = 0, env = {}, onSpawn, task = 'do the work\n' } = {}) {
  const spawns = [], err = [];
  const code = await runTeamExecCli({ provider: 'codex', model: 'sol', role: 'Builder', cwd: w.dirs.project, ...options }, {
    homeDir: w.dirs.harness, env: { PATH: process.env.PATH, CODEX_HOME: w.dirs.tmp, ...env }, isModelExecutable: async () => true, requireSubscriptionSession: false,
    stdin: [Buffer.from(task)], stderr: { write: chunk => err.push(String(chunk)) }, stdout: { write: () => {} },
    spawn: (command, args) => {
      spawns.push({ command, args, during: onSpawn?.() });
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', exitCode, null); });
      return child;
    },
  });
  return { code, spawns, err: err.join('') };
}

// A child process running team exec (no preload: explicit scratch homes only). `crash` kills it at a launch boundary.
const WORKER = `
import { EventEmitter } from 'node:events';
const [url, raw] = process.argv.slice(2);
const a = JSON.parse(raw);
const { runTeamExecCli } = await import(url);
const err = []; let spawns = 0;
const deps = { homeDir: a.home, env: { PATH: process.env.PATH, CODEX_HOME: a.codexHome }, isModelExecutable: async () => true, requireSubscriptionSession: false,
  stdin: [Buffer.from('do the work\\n')], stderr: { write: c => err.push(String(c)) }, stdout: { write: () => {} },
  spawn: () => {
    spawns++;
    if (a.crash === 'spawn') process.kill(process.pid, 'SIGKILL');
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    setTimeout(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); }, a.holdMs ?? 0);
    return child;
  } };
if (a.crash === 'record') deps.appendLaunchRecord = async () => process.kill(process.pid, 'SIGKILL');
const code = await runTeamExecCli({ provider: 'codex', model: 'sol', role: 'Builder', cwd: a.project }, deps);
console.log(JSON.stringify({ code, spawns, err: err.join('') }));
`;
async function worker(w, args) {
  const path = join(w.dirs.tmp, 'u6-exec-worker.mjs');
  await writeFile(path, WORKER);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path, TEAM_EXEC_URL, JSON.stringify({ home: w.dirs.harness, project: w.dirs.project, codexHome: w.dirs.tmp, ...args })], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      try { resolve({ ...JSON.parse(out.trim().split('\n').at(-1)), signal }); } catch { resolve({ code, signal, crashed: true, stderr: err.slice(0, 300) }); }
    });
  });
}

// ---- Rules on the team exec path (the governed external adapter and the Claude Code provider bridge) ----

test('U6 rule 1: a governed team exec launch issues and consumes its grant before the spawn and settles it when the launch exits', async () => {
  const w = await governed('u6-issue-consume-settle');
  let during;
  const r = await exec(w, {}, { onSpawn: () => { during = state(w); } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.spawns.length, 1);
  const [atSpawn] = (await during).grants;
  assert.equal(atSpawn.state, 'consumed', 'the grant is consumed when the child is spawned');
  const { grants } = await state(w);
  assert.equal(grants.length, 1);
  const [grant] = grants;
  assert.equal(grant.state, 'settled');
  assert.equal(grant.settle.outcome.status, 'completed');
  assert.deepEqual([grant.role, grant.agent, grant.provider, grant.model, grant.scope, grant.workspace], ['Builder', 'kairo-codex', 'codex', 'sol', 'launch', w.dirs.project]);
  const launch = (await ledgerRows(w)).find(row => row.source === 'launch');
  assert.equal(launch.executionId, grant.executionId, 'the launch row carries the consume execution id');
  const outcome = (await ledgerRows(w)).find(row => row.source === 'outcome');
  assert.deepEqual(outcome.exec.authority, { state: 'granted', grantId: grant.grantId });
});

test('U6 rule 2: settlement follows the real exit (a failed child settles as failed with its exit code)', async () => {
  const w = await governed('u6-settle-failed');
  const r = await exec(w, {}, { exitCode: 3 });
  assert.equal(r.code, 3);
  const [grant] = (await state(w)).grants;
  assert.equal(grant.state, 'settled');
  assert.equal(grant.settle.outcome.status, 'failed');
  assert.equal(grant.settle.outcome.exitCode, 3);
});

test('U6 rule 3: a launch the authority refuses leaves the launch ledger and the grants unchanged, and nothing is spawned', async () => {
  const w = await governed('u6-refused-unchanged', { quota: false });
  const before = await snapshot(w);
  const r = await exec(w);
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0);
  assert.match(r.err, /Launch refused \(launch authority: quota_unknown\)/);
  const after = await snapshot(w);
  assert.deepEqual(after.account, before.account, 'no grant or reservation row');
  assert.deepEqual(after.project, before.project, 'no launch row');
});

test('U6 rule 3b: a launch the gate denies never reaches the authority', async () => {
  const w = await governed('u6-gate-denied');
  await w.exhaust('codex', 'sol'); await w.exhaust('claude', 'sonnet');
  const before = await snapshot(w);
  const r = await exec(w);
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0);
  assert.deepEqual((await snapshot(w)).account, before.account);
});

test('U6 rule 4: a grant is consumed exactly once', async () => {
  const w = await governed('u6-consumed-once');
  assert.equal((await exec(w)).code, 0);
  const [grant] = (await state(w)).grants;
  await assert.rejects(consumeGrant({ homeDir: w.dirs.harness, grantId: grant.grantId, request: { ...grant }, executionId: grant.executionId }), error => error.code === 'grant_consumed');
});

test('U6 rule 5: concurrent launches in separate processes share one authority (one unknown-amount reservation per provider: exactly one launches)', async () => {
  const w = await governed('u6-concurrent');
  const results = await Promise.all(Array.from({ length: 5 }, () => worker(w, { holdMs: 300 })));
  const launched = results.filter(r => r.code === 0);
  assert.equal(launched.length, 1, JSON.stringify(results));
  assert.equal(results.reduce((sum, r) => sum + (r.spawns ?? 0), 0), 1, 'only the granted launch spawned');
  assert.ok(results.filter(r => r.code !== 0).every(r => /launch authority: unknown_amount_open/.test(r.err)), JSON.stringify(results));
  assert.equal((await ledgerRows(w)).filter(row => row.source === 'launch').length, 1, 'refused launches wrote no launch row');
  const { grants, invalidRows } = await state(w);
  assert.equal(invalidRows, 0);
  assert.equal(grants.filter(grant => grant.executionId).length, 1);
});

test('U6 rule 6: recovery after a crash between the consume and the launch row releases the reservation; a crash after the launch row keeps holding it', async () => {
  const w = await governed('u6-crash-before-row');
  const crashed = await worker(w, { crash: 'record' });
  assert.equal(crashed.signal, 'SIGKILL');
  const [orphan] = (await state(w)).grants;
  assert.equal(orphan.state, 'consumed');
  assert.equal((await ledgerRows(w)).some(row => row.executionId === orphan.executionId), false);
  const late = orphan.activeUntil + MIN;
  const result = await reconcileLaunchAuthority({ homeDir: w.dirs.harness, now: late });
  assert.deepEqual(result.released, [{ grantId: orphan.grantId, reason: 'no-launch' }]);
  assert.equal((await state(w, late)).grants[0].state, 'released');

  const v = await governed('u6-crash-after-row');
  const killed = await worker(v, { crash: 'spawn' });
  assert.equal(killed.signal, 'SIGKILL');
  const [running] = (await state(v)).grants;
  assert.ok((await ledgerRows(v)).some(row => row.source === 'launch' && row.executionId === running.executionId));
  const after = running.activeUntil + MIN;
  assert.deepEqual((await reconcileLaunchAuthority({ homeDir: v.dirs.harness, now: after })).released, []);
  const held = (await state(v, after)).grants[0];
  assert.equal(held.state, 'orphaned');
  assert.equal(held.unknownAmountOpen, true, 'an orphan whose launch may be running keeps its reservation');
});

test('U6 rule 7: paths without a role and the --no-record option go through the same authority', async () => {
  const w = await governed('u6-no-role');
  const roleless = await exec(w, { role: undefined });
  assert.equal(roleless.code, 0, roleless.err);
  const [grant] = (await state(w)).grants;
  assert.equal(grant.role, 'task');
  assert.equal(grant.state, 'settled');
  const v = await governed('u6-no-record');
  const unrecorded = await exec(v, { noRecord: true });
  assert.equal(unrecorded.code, 0, unrecorded.err);
  assert.equal((await state(v)).grants[0].state, 'settled');
});

test('U6 rule 8: team exec refuses a provider the route refuses for the active host, before any ledger row or spawn', async () => {
  const w = await governed('u6-exec-host', { authority: false });
  for (const provider of ['opencode-go', 'cursor', 'gemini']) {
    const before = await snapshot(w);
    const r = await exec(w, { provider, model: 'any-model', role: undefined }, { env: { CODEX_THREAD_ID: 'u6-thread' } });
    assert.notEqual(r.code, 0, provider);
    assert.equal(r.spawns.length, 0, provider);
    assert.match(r.err, new RegExp(`Launch refused \\(host_provider_unavailable\\): .*${provider}`), provider);
    assert.deepEqual(await snapshot(w), before, provider);
  }
});

test('U6 previous behavior: without an active host, team exec of another provider is not refused by the host rule', async () => {
  const w = await governed('u6-exec-no-host', { authority: false });
  await w.setContract({ ...ACTIVE, enabled: false });
  const r = await exec(w, { provider: 'gemini', model: 'gemini-test', role: undefined });
  assert.doesNotMatch(r.err, /host_provider_unavailable/);
});

test('U6 previous behavior: without the authority protocol a governed launch issues no grant and runs unchanged', async () => {
  const w = await governed('u6-not-activated', { authority: false });
  const r = await exec(w);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.spawns.length, 1);
  assert.equal(await bytes(accountLedgerPath(w.dirs.harness)), null, 'no authority ledger');
  const outcome = (await ledgerRows(w)).find(row => row.source === 'outcome');
  assert.deepEqual(outcome.exec.authority, { state: 'not_required', reason: 'authority_not_activated' });
});

// ---- Effect-free queries ----

test('U6 rule 9: route queries, the launch decision preview and preflight leave the launch ledger and the grants byte-identical', async () => {
  const w = await governed('u6-effect-free');
  assert.equal((await exec(w)).code, 0); // a real grant and ledger exist before the queries
  const before = await snapshot(w);
  const core = args => spawnSync(process.execPath, [KAIRO_BIN, ...args], { cwd: w.dirs.project, env: coreEnv(w.dirs), encoding: 'utf8', timeout: 60000 });
  for (const args of [['team', 'route', '--role', 'Builder', '--cwd', w.dirs.project, '--json'],
    ['team', 'route', '--role', 'Builder', '--cwd', w.dirs.project, '--json', '--host', 'codex'],
    ['team', 'route', '--role', 'Builder', '--cwd', w.dirs.project, '--json', '--launch-protocol', V1, '--launch-facts', JSON.stringify({ role: 'Builder', originalProvider: 'codex', model: 'sol', attemptKind: 'initial', rows: [] })],
    ['team', 'preflight', '--cwd', w.dirs.project, '--json']]) {
    const ran = core(args);
    assert.ok(ran.status === 0 || ran.status === 1, `${args.join(' ')}: ${ran.stderr}`);
    assert.deepEqual(await snapshot(w), before, args.join(' '));
  }
});

// ---- Other launch directions: run-manager, the Claude hook verdict and the Codex guard ----

test('U6 rule 10: run-manager admission refuses a governed launch while the authority is active (it cannot settle a grant on exit), with the reason', async () => {
  const w = await governed('u6-run-manager');
  const before = await snapshot(w);
  await assert.rejects(admitRunLaunch({ homeDir: w.dirs.harness, cwd: w.dirs.project, agentId: 'codex', model: 'sol', role: 'Builder', task: 'do the work' }),
    error => error.code === 'LAUNCH_REFUSED' && error.reason === 'launch_authority_unavailable' && /cannot settle a grant/.test(error.message));
  assert.deepEqual((await snapshot(w)).account, before.account);
});

test('U6 previous behavior: run-manager admission is unchanged while the authority is not activated', async () => {
  const w = await governed('u6-run-manager-previous', { authority: false });
  const admitted = await admitRunLaunch({ homeDir: w.dirs.harness, cwd: w.dirs.project, agentId: 'codex', model: 'sol', role: 'Builder', task: 'do the work' });
  assert.equal(admitted.decided.kind, 'proceed');
  assert.equal(admitted.agentId, 'codex');
});

test('U6 rule 11: the Claude hook verdict refuses a native role agent while the authority is active and keeps the provider bridge', async () => {
  const w = await governed('u6-claude-verdict');
  await registerAgents(w.dirs, ['kairo-builder']);
  const deps = { homeDir: w.dirs.harness, userHome: w.dirs.home, env: { HOME: w.dirs.home }, log: () => {} };
  const native = await runTeamCheckAgentCli({ agent: 'kairo-builder', model: 'claude-sonnet-5-5', cwd: w.dirs.project, json: true }, deps);
  assert.equal(native.allowed, false);
  assert.equal(native.code, 'launch_authority_unavailable');
  assert.match(native.reason, /launch authority is active/);
  assert.match(native.reason, /kairo team exec/);
  const bridge = await runTeamCheckAgentCli({ agent: 'kairo-codex', cwd: w.dirs.project, json: true }, deps);
  assert.notEqual(bridge.code, 'launch_authority_unavailable');
  const v = await governed('u6-claude-verdict-previous', { authority: false });
  await registerAgents(v.dirs, ['kairo-builder']);
  const previous = await runTeamCheckAgentCli({ agent: 'kairo-builder', model: 'claude-sonnet-5-5', cwd: v.dirs.project, json: true }, { ...deps, homeDir: v.dirs.harness, userHome: v.dirs.home });
  assert.notEqual(previous.code, 'launch_authority_unavailable');
});

test('U6 rule 12: the Codex guard (isolated configuration) declines a native spawn_agent while the authority is active and says why', async () => {
  await loadLaunchGate(); // what the hook entry point does before deciding
  const w = await governed('u6-codex-guard');
  const call = toolInput => runCodexGuardHook({ hook_event_name: 'PreToolUse', agent_type: 'default', tool_name: 'spawn_agent', cwd: w.dirs.project, tool_input: toolInput },
    { homeDir: w.dirs.harness });
  for (const input of [{ message: 'x', agent_type: 'kairo-builder', model: 'gpt-any' }, { message: 'x' }]) {
    const verdict = call(input);
    assert.equal(verdict.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(input));
    assert.match(verdict.hookSpecificOutput.permissionDecisionReason, /launch authority is active/);
    assert.match(verdict.hookSpecificOutput.permissionDecisionReason, /unverified/);
    assert.match(verdict.hookSpecificOutput.permissionDecisionReason, /kairo team exec/);
  }
  // The governed external adapter stays reachable through the guard.
  assert.deepEqual(runCodexGuardHook({ hook_event_name: 'PreToolUse', agent_type: 'default', tool_name: 'exec_command', cwd: w.dirs.project,
    tool_input: { cmd: 'kairo team exec --provider codex --model sol --role Builder < task.md' } }, { homeDir: w.dirs.harness }), {});
  // Previous behavior: without the authority, spawn_agent is admitted as before.
  const v = await governed('u6-codex-guard-previous', { authority: false });
  assert.deepEqual(runCodexGuardHook({ hook_event_name: 'PreToolUse', agent_type: 'default', tool_name: 'spawn_agent', cwd: v.dirs.project, tool_input: { message: 'x' } },
    { homeDir: v.dirs.harness }), {});
});

test('U6 rule 13: the four directions share one authority ledger (exec from Codex CLI and from the Claude Code bridge land in the same account ledger)', async () => {
  const w = await governed('u6-shared');
  assert.equal((await exec(w, {}, { env: { CODEX_THREAD_ID: 'u6-thread' } })).code, 0);
  const first = (await state(w)).grants.length;
  await mkdir(join(w.dirs.home, '.claude'), { recursive: true });
  // The bridge from Claude Code (kairo-codex wrapper) runs the same team exec; a second unknown-amount launch waits on the first one's reservation.
  const second = await exec(w, {}, { env: { KAIRO_HOST: 'claude-code' } });
  assert.notEqual(second.code, 0);
  assert.match(second.err, /launch authority: unknown_amount_open/);
  assert.equal((await state(w)).grants.length, first);
});
