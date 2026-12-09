// Seam between the kairo-router hook and the core (S100 C0). Hook tests mock kairo, so they cannot prove the real
// CLI accepts the exact argv the hook emits. Every form below is the literal argv of hook 0.7.5 or 0.8.0 (or the
// 0.9.0 route form); the core is spawned for real under a temporary HARNESS_HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture } from './team-route-fixture.test.js';
import { scoredModels } from './helpers/synthetic-evidence.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { appendLaunchRecord, appendOutcomeRecord, launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { appendRoutingTrace, routingTracePath } from '../src/global/team/routing-trace.js';

const CODEX = { adapterId: 'codex', modelId: 'gpt-a', accessMode: 'automatic', utility: 2 };
const CLAUDE = { adapterId: 'claude', modelId: 'claude-haiku-1-1', accessMode: 'automatic', utility: 1 };
const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.9.0' };
const E1 = '11111111-1111-4111-8111-111111111111';
// Sizes in bytes of the real launch ledger and routing trace of the live project when this test was written.
const REAL_LEDGER_BYTES = 92626, REAL_TRACE_BYTES = 36649;

async function world(t, { contract = null, taskId = 'task-1' } = {}) {
  const f = await fixture(t);
  const strategy = { ...f.strategy, projectTeam: [{ role: 'Builder', model: CODEX, assignmentSource: 'recommended' }, { role: 'Reviewer', model: CLAUDE, assignmentSource: 'recommended' }] };
  await writeProjectStrategy(f.home, f.cwd, strategy);
  // 03B: an approved seat is not a qualified model; the cached models carry benchmark evidence so the route reaches the independent-review decision.
  const [codex, claude] = scoredModels([CODEX, CLAUDE]);
  await f.cache({ approvedAt: strategy.approvedAt, models: [codex, claude], roles: { Builder: { pool: [codex, claude] }, Reviewer: { pool: [claude, codex] } } });
  const dir = join(f.cwd, '.ai', 'tasks', taskId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: await realpath(f.cwd), baseHead: 'a'.repeat(40),
    state: 'draft', createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
  const setContract = async value => {
    const path = admissionContractPath(f.home, f.cwd);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  if (contract !== null) await setContract(contract);
  const env = { ...process.env, HARNESS_HOME: f.home };
  for (const key of ['KAIRO_HOST', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'OPENCODE_CLIENT']) delete env[key];
  const kairo = (...argv) => spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', ...argv], { cwd: f.cwd, env, encoding: 'utf8' });
  // The literal route argv of the hook: 0.7.5 and 0.8.0 send the first form, 0.9.0 adds the task and the capability.
  const route = (agent, ...extra) => kairo('route', '--agent', agent, '--cwd', f.cwd, '--json', '--host', 'claude-code', ...extra);
  return { ...f, setContract, kairo, route, taskId };
}

test('seam: with the contract inactive the 0.9.0 route argv returns the same bytes as the 0.8.0 argv', async t => {
  for (const contract of [null, { ...CONTRACT, enabled: false }, '{broken']) {
    const w = await world(t, { contract });
    for (const agent of ['team-reviewer-codex', 'team-builder', 'review-risk', 'no-such-agent']) {
      const old = w.route(agent), next = w.route(agent, '--task-id=task-1', '--admission-contract', '1');
      assert.deepEqual([next.status, next.stdout], [old.status, old.stdout], `${agent} ${JSON.stringify(contract)}`);
    }
  }
});

test('seam: an active contract does not change a route whose hook does not declare the capability', async t => {
  const w = await world(t, { contract: CONTRACT });
  const old = w.route('team-reviewer-codex'), tasked = w.route('team-reviewer-codex', '--task-id=task-1');
  assert.deepEqual([tasked.status, tasked.stdout, tasked.stderr], [old.status, old.stdout, old.stderr]);
  assert.equal('excludedProviders' in JSON.parse(old.stdout), false);
});

test('seam: every accounting argv the hook emits is accepted, with and without a task', async t => {
  const w = await world(t);
  const launch = ['record-launch', '--agent', 'team-reviewer-codex', '--adapter', 'claude', '--model', 'claude-haiku-1-1'];
  const outcome = ['record-outcome', '--agent', 'team-reviewer-codex', '--adapter', 'claude', '--model', 'claude-haiku-1-1', '--status', 'completed'];
  const forms = {
    'record-launch 0.7.5': [...launch, '--cwd', w.cwd],
    'record-outcome 0.7.5': [...outcome, '--cwd', w.cwd],
    'record-launch 0.8.0': [...launch, '--track-identity', '--dispatched-alias', 'sonnet', '--execution-id', E1, '--cwd', w.cwd],
    'record-launch 0.8.0 task': [...launch, '--track-identity', '--task-id=task-1', '--execution-id', E1, '--cwd', w.cwd],
    'record-launch 0.8.0 invalid marker': [...launch, '--track-identity', '--task-id=invalid:multiple-task-markers', '--execution-id', E1, '--cwd', w.cwd],
    'record-outcome 0.8.0 task': [...outcome, '--track-identity', '--observed-model', 'a,b', '--task-id=task-1', '--execution-id', E1, '--cwd', w.cwd],
    'record-trace 0.8.0': ['record-trace', '--payload', JSON.stringify({ source: 'hook', agent: 'team-reviewer-codex', routingDecision: { kind: 'valid' }, effectiveLaunch: { evidence: 'unknown' }, taskId: 'task-1', executionId: E1 }), '--cwd', w.cwd],
  };
  for (const [name, argv] of Object.entries(forms)) {
    const ran = w.kairo(...argv);
    assert.equal(ran.status, 0, `${name}: ${ran.stdout}${ran.stderr}`);
  }
});

test('seam: an active contract route with the task stays far inside the 2000 ms hook limit at the real ledger and trace sizes', async t => {
  const w = await world(t, { contract: CONTRACT });
  let clock = Date.now() - 20 * 3600000, n = 0;
  const tick = () => ({ now: () => (clock += 1000) });
  const size = async path => (await stat(path).catch(() => ({ size: 0 }))).size;
  while (await size(launchLedgerPath(w.home, w.cwd)) < REAL_LEDGER_BYTES) {
    n++;
    const row = { role: 'Builder', agent: 'Builder', adapterId: n % 2 ? 'codex' : 'claude', modelId: 'm', taskId: n % 3 ? undefined : 'task-1', executionId: `exec-0000-${String(n).padStart(6, '0')}` };
    await appendLaunchRecord(w.home, w.cwd, row, tick());
    await appendOutcomeRecord(w.home, w.cwd, { ...row, status: 'completed' }, tick());
  }
  while (await size(routingTracePath(w.home, w.cwd)) < REAL_TRACE_BYTES) {
    n++;
    await appendRoutingTrace(w.home, w.cwd, { source: 'hook', role: 'Builder', agent: 'Builder', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'codex', model: 'm', evidence: 'requested' },
      taskId: 'task-1', executionId: `exec-0000-${String(n).padStart(6, '0')}`, selectionReason: 'x'.repeat(200) }, tick());
  }
  const started = Date.now();
  const ran = w.route('team-reviewer-codex', '--task-id=task-1', '--admission-contract', '1');
  const elapsed = Date.now() - started;
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const routed = JSON.parse(ran.stdout);
  // Both providers wrote for the task in the generated ledger, so the work of reading authorship really ran.
  assert.deepEqual([routed.decision, routed.excludedProviders], ['WAIT_FOR_INDEPENDENT_REVIEW', ['claude', 'codex']]);
  assert.ok(elapsed < 2000, `route took ${elapsed} ms`);
});
