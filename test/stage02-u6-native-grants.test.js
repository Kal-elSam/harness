// Stage 02 Unit 6 open issue 1 (S6): a native Claude Code Agent launch carries a launch grant instead of being refused while the authority is
// active. The kairo-router hook passes its execution id to the verdict (`kairo team check-agent --execution-id`), takes the grant at the launch
// boundary (`kairo team grant-agent`) and settles it when the subagent stops (`kairo team settle-agent`). The real CLI in child processes
// against a scratch world (the core-hook matrix world); the authority is activated only inside that scratch HOME. No model is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { matrixWorld, ACTIVE, V1, SONNET, KAIRO_BIN, coreEnv, registerAgents } from './core-hook/helpers.js';
import { appendObservedWindows } from '../src/global/observability/usage-samples.js';
import { accountLedgerPath, readAuthorityState } from '../src/global/team/launch-authority.js';
import { LAUNCH_AUTHORITY_PROTOCOL, reconcileLaunchAuthority } from '../src/global/team/launch-gate.js';

const MIN = 60000, HOUR = 3600000;
const AUTHORITY = { ...ACTIVE, activation: { ...ACTIVE.activation, protocolVersions: [V1, LAUNCH_AUTHORITY_PROTOCOL] } };
const CLAUDE_BUILDER = [['Builder', SONNET]];

/** A project whose Builder seat runs on Claude, with admission and (by default) the launch authority active and trusted observed Claude quota. */
async function governed(label, { authority = true, quota = true } = {}) {
  const w = await matrixWorld(label, { team: CLAUDE_BUILDER });
  await w.setContract(authority ? AUTHORITY : ACTIVE);
  await registerAgents(w.dirs, ['kairo-builder']);
  if (quota) {
    const now = Date.now();
    await appendObservedWindows(w.dirs.harness, 'claude', [{ window: '5h', remainingPercent: 100, resetsAt: now + 2 * HOUR }, { window: 'weekly', remainingPercent: 100, resetsAt: now + 100 * HOUR }],
      { now: () => now, source: 'claude-usage' });
  }
  return w;
}

const core = (w, args) => {
  const ran = spawnSync(process.execPath, [KAIRO_BIN, 'team', ...args, '--cwd', w.dirs.project, '--json'], { cwd: w.dirs.project, env: coreEnv(w.dirs), encoding: 'utf8', timeout: 60000 });
  let json = null;
  try { json = JSON.parse(ran.stdout.trim().split('\n').at(-1)); } catch { /* not JSON */ }
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, json };
};
const coreAsync = (w, args) => new Promise(resolve => {
  const child = spawn(process.execPath, [KAIRO_BIN, 'team', ...args, '--cwd', w.dirs.project, '--json'], { cwd: w.dirs.project, env: coreEnv(w.dirs), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.on('close', status => { let json = null; try { json = JSON.parse(out.trim().split('\n').at(-1)); } catch { /* not JSON */ } resolve({ status, json }); });
});
const check = (w, executionId, agent = 'kairo-builder') => core(w, ['check-agent', '--agent', agent, '--model', 'claude-sonnet-5-5', ...(executionId ? ['--execution-id', executionId] : [])]);
const grant = (w, executionId, { agent = 'kairo-builder', adapter = 'claude', model = 'sonnet', extra = [] } = {}) =>
  core(w, ['grant-agent', '--agent', agent, '--adapter', adapter, '--model', model, '--execution-id', executionId, ...extra]);
const settle = (w, executionId, status = 'completed') => core(w, ['settle-agent', '--execution-id', executionId, '--status', status]);
const bytes = async path => { try { return await readFile(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const account = w => bytes(accountLedgerPath(w.dirs.harness));
const state = (w, now) => readAuthorityState({ homeDir: w.dirs.harness, ...(now ? { now } : {}) });
const ID = 'exec-native-000001';

test('U6 native rule 1: with the execution id the verdict lets a native role agent carry a grant (required, nothing issued); without it the launch is refused as before', async () => {
  const w = await governed('u6-native-verdict');
  const carried = check(w, ID);
  assert.equal(carried.status, 0, carried.stderr);
  assert.deepEqual(carried.json, { allowed: true, authority: { state: 'required', executionId: ID } });
  const refused = check(w);
  assert.equal(refused.json.allowed, false);
  assert.equal(refused.json.code, 'launch_authority_unavailable');
  assert.equal(await account(w), null, 'a verdict issues, consumes and reserves nothing');
});

test('U6 native rule 2: grant-agent issues and consumes the grant of the native launch under its execution id; settle-agent settles it once', async () => {
  const w = await governed('u6-native-grant');
  const granted = grant(w, ID);
  assert.equal(granted.status, 0, granted.stderr);
  assert.equal(granted.json.allowed, true);
  assert.equal(granted.json.authority.state, 'granted');
  assert.equal(granted.json.authority.executionId, ID);
  const [held] = (await state(w)).grants;
  assert.equal(held.state, 'consumed');
  assert.deepEqual([held.role, held.agent, held.provider, held.model, held.scope, held.workspace, held.executionId], ['Builder', 'kairo-builder', 'claude', 'sonnet', 'launch', w.dirs.project, ID]);
  const settled = settle(w, ID, 'completed');
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(settled.json.settled, true);
  const [done] = (await state(w)).grants;
  assert.equal(done.state, 'settled');
  assert.equal(done.settle.outcome.status, 'completed');
  const before = await account(w);
  assert.equal(settle(w, ID, 'failed').json.settled, true, 'a repeated settle answers the first one');
  assert.deepEqual(await account(w), before, 'and writes nothing');
});

test('U6 native rule 3: a grant is consumed exactly once (a second grant for the same execution id is refused and writes nothing)', async () => {
  const w = await governed('u6-native-once');
  assert.equal(grant(w, ID).json.allowed, true);
  const before = await account(w);
  const again = grant(w, ID);
  assert.equal(again.json.allowed, false);
  assert.equal(again.json.code, 'launch_authority_refused');
  assert.match(again.json.reason, /execution_id_in_use/);
  assert.deepEqual(await account(w), before);
});

test('U6 native rule 4: a native launch the authority refuses leaves the grants byte-identical', async () => {
  const w = await governed('u6-native-refused', { quota: false });
  const refused = grant(w, ID);
  assert.equal(refused.status, 0);
  assert.equal(refused.json.allowed, false);
  assert.equal(refused.json.code, 'launch_authority_refused');
  assert.match(refused.json.reason, /Launch refused \(launch authority: quota_unknown\)/);
  assert.equal(await account(w), null);
  // Not governable: no role, no model, or a pair the core does not admit for this launch. Each is refused before any authority row.
  const v = await governed('u6-native-ungovernable');
  for (const [options, why] of [[{ agent: 'my-helper' }, /without a role/], [{ model: '' }, /model/], [{ adapter: 'codex', model: 'sol' }, /Launch (refused|denied)/]]) {
    const answer = grant(v, ID, options);
    assert.equal(answer.json.allowed, false, JSON.stringify(options));
    assert.match(answer.json.reason, why, JSON.stringify(options));
  }
  assert.equal(await account(v), null);
});

test('U6 native rule 5: a provider bridge takes its grant in kairo team exec, so grant-agent issues none for it', async () => {
  const w = await governed('u6-native-bridge');
  const bridge = grant(w, ID, { agent: 'kairo-codex', adapter: 'codex', model: 'sol' });
  assert.deepEqual(bridge.json, { allowed: true, authority: { state: 'not_required', reason: 'provider_bridge' } });
  assert.equal(await account(w), null);
});

test('U6 native rule 6: concurrent native launches in separate processes share one authority (one unknown-amount reservation: exactly one is granted)', async () => {
  const w = await governed('u6-native-concurrent');
  const results = await Promise.all(Array.from({ length: 4 }, (_, n) => coreAsync(w, ['grant-agent', '--agent', 'kairo-builder', '--adapter', 'claude', '--model', 'sonnet', '--execution-id', `exec-native-00000${n}`])));
  assert.equal(results.filter(r => r.json?.allowed).length, 1, JSON.stringify(results));
  assert.ok(results.filter(r => !r.json?.allowed).every(r => /unknown_amount_open/.test(r.json?.reason)), JSON.stringify(results));
  const { grants, invalidRows } = await state(w);
  assert.equal(invalidRows, 0);
  assert.equal(grants.filter(entry => entry.executionId).length, 1);
});

test('U6 native rule 7: recovery after a crash: without the launch row the reservation is released; with the hook launch row it keeps holding', async () => {
  const w = await governed('u6-native-crash');
  assert.equal(grant(w, ID).json.allowed, true);
  const [orphan] = (await state(w)).grants;
  const late = orphan.activeUntil + MIN;
  assert.deepEqual((await reconcileLaunchAuthority({ homeDir: w.dirs.harness, now: late })).released, [{ grantId: orphan.grantId, reason: 'no-launch' }]);

  const v = await governed('u6-native-crash-launched');
  assert.equal(grant(v, ID).json.allowed, true);
  // The launch row the kairo-router hook writes for this launch (record-launch with the same execution id).
  const recorded = core(v, ['record-launch', '--agent', 'kairo-builder', '--adapter', 'claude', '--model', 'sonnet', '--track-identity', '--execution-id', ID]);
  assert.equal(recorded.status, 0, recorded.stderr);
  const [running] = (await state(v)).grants;
  assert.deepEqual((await reconcileLaunchAuthority({ homeDir: v.dirs.harness, now: running.activeUntil + MIN })).released, []);
});

test('U6 native previous behavior: while the authority is not activated the verdict is unchanged with or without the execution id, and grant-agent issues nothing', async () => {
  const w = await governed('u6-native-inactive', { authority: false });
  const plain = check(w);
  const carried = check(w, ID);
  assert.deepEqual([carried.status, carried.stdout, carried.stderr], [plain.status, plain.stdout, plain.stderr]);
  assert.equal(plain.json.allowed, true);
  assert.deepEqual(grant(w, ID).json, { allowed: true, authority: { state: 'not_required', reason: 'authority_not_activated' } });
  assert.deepEqual(settle(w, ID).json, { settled: false, reason: 'no_grant' });
  assert.equal(await account(w), null);
});
