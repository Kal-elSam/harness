import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fixture as routeFixture } from './team-route-fixture.test.js';
import { scoredModels } from './helpers/synthetic-evidence.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { appendLaunchRecord, appendOutcomeRecord, runVerdictCli } from '../src/global/team/launch-ledger.js';
import { appendRoutingTrace } from '../src/global/team/routing-trace.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { openArchitectTask } from '../src/global/team/task-identity.js';
import { readTaskAuthorship } from '../src/global/team/task-authorship.js';
import {
  TASK_STATES, computeTaskState, evaluateReviewAdmission,
} from '../src/global/team/task-governance.js';

const EXEC = n => `exec-0000-${String(n).padStart(4, '0')}`;
const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0', activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };

// A task world with a fake clock: every row is appended one second after the previous one, so ordering is exact.
async function world(t, { contract = CONTRACT, taskId = 'task-1' } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-governance-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  const start = Date.now() - 3600000;
  let clock = start;
  const tick = () => ({ now: () => (clock += 1000) });
  const addTask = async (id, createdAt = new Date(start - 60000).toISOString()) => {
    const dir = join(root, '.ai', 'tasks', id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
    await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: id, projectRoot: root,
      baseHead: 'a'.repeat(40), state: 'draft', createdAt, artifacts: { task: `.ai/tasks/${id}/task.md`, plan: `.ai/tasks/${id}/plan.md` } }));
  };
  await addTask(taskId);
  const setContract = async value => {
    const path = admissionContractPath(home, root);
    await mkdir(join(path, '..'), { recursive: true });
    if (value === null) await rm(path, { force: true }); else await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  if (contract !== null) await setContract(contract);
  const provider = { codex: 'codex', claude: 'claude' };
  const w = {
    base, root, home, taskId, addTask, setContract, tick,
    state: (id = taskId, deps) => computeTaskState(home, root, id, deps),
    // A Builder (or other writing role) launch with an optional end.
    write: async ({ exec, by = 'codex', role = 'Builder', end = true, id = taskId } = {}) => {
      await appendLaunchRecord(home, root, { role, agent: role, adapterId: provider[by], modelId: 'm', taskId: id, executionId: exec }, tick());
      if (end) await appendOutcomeRecord(home, root, { role, agent: role, adapterId: provider[by], modelId: 'm', status: 'completed', taskId: id, executionId: exec }, tick());
    },
    // A Reviewer execution: launch, hook trace row, outcome, then an optional verdict bound to the execution.
    review: async ({ exec, by = 'claude', traceBy = by, role = 'Reviewer', agent = role, declared = true, outcome = 'completed', result = 'pass', bind = true, verdict = true, id = taskId, verdictDeps = {}, ledger = true, traceExtra = {} } = {}) => {
      if (ledger) await appendLaunchRecord(home, root, { role, agent, adapterId: provider[by], modelId: 'm', taskId: id, executionId: exec }, tick());
      await appendRoutingTrace(home, root, { source: 'hook', role, agent, routingDecision: { kind: 'valid' },
        effectiveLaunch: { provider: provider[traceBy], model: 'm' }, taskId: id, executionId: exec, ...(declared ? { admissionContract: 1 } : {}), ...traceExtra }, tick());
      await appendOutcomeRecord(home, root, { role, agent, adapterId: provider[by], modelId: 'm', status: outcome, taskId: id, executionId: exec }, tick());
      if (!verdict) return null;
      const logs = [];
      await runVerdictCli({ agent, result, ...(bind ? { executionId: exec } : {}), cwd: root, json: true },
        { homeDir: home, resolveRoot: async () => root, log: line => logs.push(line), ...tick(), ...verdictDeps });
      return logs;
    },
  };
  return w;
}
const stateOf = async (w, id) => (await w.state(id)).state;

test('the vocabulary is exactly three provisional states and never ACCEPTED', () => {
  assert.deepEqual([...TASK_STATES].sort(), ['REVIEWED_PENDING_PROVENANCE', 'WAIT_FOR_INDEPENDENT_REVIEW', 'WAIT_FOR_TASK_IDENTITY']);
  assert.ok(!TASK_STATES.includes('ACCEPTED'));
});

test('U4 WAIT_FOR_TASK_IDENTITY: not linked, no writers, unknown provider, coverage not window', async t => {
  const w = await world(t);
  const missing = await w.state('task-missing');
  assert.equal(missing.state, 'WAIT_FOR_TASK_IDENTITY'); assert.ok(missing.reasons.includes('task_not_linked'));
  const empty = await w.state();
  assert.equal(empty.state, 'WAIT_FOR_TASK_IDENTITY'); assert.ok(empty.reasons.includes('no_writers'));
  await w.write({ exec: EXEC(1) });
  await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Builder', agent: 'Builder', routingDecision: { kind: 'valid' },
    effectiveLaunch: { provider: null, model: null }, taskId: w.taskId, executionId: EXEC(2) }, w.tick());
  const unknown = await w.state();
  assert.equal(unknown.state, 'WAIT_FOR_TASK_IDENTITY'); assert.ok(unknown.reasons.includes('unknown_provider_writer'));
  const old = await world(t);
  await old.addTask('task-old', new Date(Date.now() - 9 * 86400000).toISOString());
  await old.write({ exec: EXEC(3), id: 'task-old' });
  const truncated = await old.state('task-old');
  assert.equal(truncated.state, 'WAIT_FOR_TASK_IDENTITY'); assert.ok(truncated.reasons.includes('coverage_truncated'));
});

test('a related anomaly by R1 holds the task and by R2 holds the task, while an unrelated anomaly holds nothing', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1) });
  await w.review({ exec: EXEC(2) });
  assert.equal(await stateOf(w), 'REVIEWED_PENDING_PROVENANCE');
  // R1: an unlinked retry whose parent execution is linked to this task.
  await appendRoutingTrace(w.home, w.root, { source: 'exec', agent: 'kairo-codex', role: 'Builder', executionId: EXEC(3), parentExecutionId: EXEC(1),
    routingDecision: { kind: 'caller_selected' }, effectiveLaunch: { provider: 'codex', model: 'm' } }, w.tick());
  const r1 = await w.state();
  assert.equal(r1.state, 'WAIT_FOR_TASK_IDENTITY'); assert.ok(r1.reasons.includes('related_anomaly'));
  // R2: a row that claimed another task id before that task existed holds it once registered.
  const other = await world(t);
  await other.write({ exec: EXEC(4) });
  await appendLaunchRecord(other.home, other.root, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'm', taskId: 'task-2', executionId: EXEC(5) }, other.tick());
  await other.addTask('task-2');
  await other.write({ exec: EXEC(6), id: 'task-2' });
  assert.equal(await stateOf(other, 'task-2'), 'WAIT_FOR_TASK_IDENTITY');
  // The same unrelated rows never hold the first task.
  assert.equal((await other.state()).reasons.includes('related_anomaly'), false);
  assert.notEqual(await stateOf(other), 'WAIT_FOR_TASK_IDENTITY');
});

test('an unrelated anomaly or UNLINKED launch does not hold another task', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1) });
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'm', taskId: 'ghost-task', executionId: EXEC(2) }, w.tick());
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'm', executionId: EXEC(3) }, w.tick());
  const result = await w.state();
  assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal(result.reasons.includes('related_anomaly'), false);
});

test('U4 WAIT_FOR_INDEPENDENT_REVIEW: writers known and no review', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1) });
  const result = await w.state();
  assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.deepEqual(result.reasons, ['no_review']);
});

test('U4 REVIEWED_PENDING_PROVENANCE: a Codex-written task is reviewed by Claude, and the reverse', async t => {
  for (const [writer, reviewer] of [['codex', 'claude'], ['claude', 'codex']]) {
    const w = await world(t);
    await w.write({ exec: EXEC(1), by: writer });
    await w.review({ exec: EXEC(2), by: reviewer });
    const result = await w.state();
    assert.equal(result.state, 'REVIEWED_PENDING_PROVENANCE', JSON.stringify(result));
    assert.ok(TASK_STATES.includes(result.state)); assert.notEqual(result.state, 'ACCEPTED');
  }
});

test('the two identical-provider cases fail S5', async t => {
  for (const same of ['codex', 'claude']) {
    const w = await world(t);
    await w.write({ exec: EXEC(1), by: same });
    await w.review({ exec: EXEC(2), by: same });
    const result = await w.state();
    assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.ok(result.reasons.includes('review_provider_excluded'));
  }
});

test('both providers writing gives WAIT_FOR_INDEPENDENT_REVIEW whichever provider reviews', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' }); await w.write({ exec: EXEC(2), by: 'claude' });
  await w.review({ exec: EXEC(3), by: 'claude' });
  assert.equal(await stateOf(w), 'WAIT_FOR_INDEPENDENT_REVIEW');
  await w.review({ exec: EXEC(4), by: 'codex' });
  assert.equal(await stateOf(w), 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('the latest review failing its verdict returns the task to WAIT_FOR_INDEPENDENT_REVIEW', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1) });
  await w.review({ exec: EXEC(2) });
  assert.equal(await stateOf(w), 'REVIEWED_PENDING_PROVENANCE');
  await w.review({ exec: EXEC(3), result: 'fail' });
  const result = await w.state();
  assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.ok(result.reasons.includes('verdict_failed'));
});

test('a pass verdict without --execution-id earns nothing and an uncompleted review is not effective', async t => {
  const unbound = await world(t);
  await unbound.write({ exec: EXEC(1) });
  await unbound.review({ exec: EXEC(2), bind: false });
  const noBinding = await unbound.state();
  assert.equal(noBinding.state, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.ok(noBinding.reasons.includes('no_bound_verdict'));
  const failedRun = await world(t);
  await failedRun.write({ exec: EXEC(1) });
  await failedRun.review({ exec: EXEC(2), outcome: 'failed' });
  assert.equal(await stateOf(failedRun), 'WAIT_FOR_INDEPENDENT_REVIEW');
  const pendingRun = await world(t);
  await pendingRun.write({ exec: EXEC(1) });
  await pendingRun.review({ exec: EXEC(2), verdict: false });
  assert.ok((await pendingRun.state()).reasons.includes('no_bound_verdict'));
});

test('a writer launched after the review started returns the task to WAIT_FOR_INDEPENDENT_REVIEW', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1) });
  await w.review({ exec: EXEC(2) });
  assert.equal(await stateOf(w), 'REVIEWED_PENDING_PROVENANCE');
  await w.write({ exec: EXEC(3) });
  const result = await w.state();
  assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.ok(result.reasons.includes('writer_after_review_start'));
});

test('a review launched before the latest writer ended is not current', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), end: false });
  await w.review({ exec: EXEC(2) });
  const open = await w.state();
  assert.equal(open.state, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.ok(open.reasons.includes('review_before_writer_end'));
});

test('a review under inactive or invalid admission earns nothing, with a fixed reason', async t => {
  const undeclared = await world(t);
  await undeclared.write({ exec: EXEC(1) });
  await undeclared.review({ exec: EXEC(2), declared: false });
  assert.ok((await undeclared.state()).reasons.includes('review_admission_inactive'));
  const invalid = await world(t, { contract: '{broken' });
  await invalid.write({ exec: EXEC(1) });
  await invalid.review({ exec: EXEC(2) });
  const result = await invalid.state();
  assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.ok(result.reasons.includes('review_admission_invalid'));
  assert.equal(result.admissionContract.state, 'invalid');
  const absent = await world(t, { contract: null });
  await absent.write({ exec: EXEC(1) });
  await absent.review({ exec: EXEC(2) });
  assert.ok((await absent.state()).reasons.includes('review_admission_inactive'));
});

test('admission is rechecked at verdict time: a writer of the reviewer provider appearing after launch denies the verdict', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  await appendLaunchRecord(w.home, w.root, { role: 'Reviewer', agent: 'Reviewer', adapterId: 'claude', modelId: 'm', taskId: w.taskId, executionId: EXEC(2) }, w.tick());
  await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Reviewer', agent: 'Reviewer', routingDecision: { kind: 'valid' },
    effectiveLaunch: { provider: 'claude', model: 'm' }, taskId: w.taskId, executionId: EXEC(2), admissionContract: 1 }, w.tick());
  await appendOutcomeRecord(w.home, w.root, { role: 'Reviewer', agent: 'Reviewer', adapterId: 'claude', modelId: 'm', status: 'completed', taskId: w.taskId, executionId: EXEC(2) }, w.tick());
  // The reviewer's provider writes after the review started and before the verdict.
  await w.write({ exec: EXEC(3), by: 'claude', role: 'Documenter' });
  const logs = [];
  await runVerdictCli({ agent: 'Reviewer', result: 'pass', executionId: EXEC(2), cwd: w.root, json: true },
    { homeDir: w.home, resolveRoot: async () => w.root, log: line => logs.push(line), ...w.tick() });
  const row = JSON.parse(logs.at(-1));
  assert.equal(row.result, 'pass'); assert.equal(row.executionId, EXEC(2)); assert.equal(row.taskId, w.taskId);
  assert.deepEqual([row.admission.state, row.admission.decision], ['active', 'WAIT_FOR_INDEPENDENT_REVIEW']);
  const result = await w.state();
  assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('a verdict recorded with an admitted reviewer stores executionId, taskId and an ADMITTED decision', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1) });
  const logs = await w.review({ exec: EXEC(2) });
  const row = JSON.parse(logs.at(-1));
  assert.deepEqual([row.executionId, row.taskId, row.admission.state, row.admission.decision], [EXEC(2), w.taskId, 'active', 'ADMITTED']);
});

test('overlap with an unattributed write is reported as ambiguity and does not hold the task', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), end: false });
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'm', executionId: EXEC(9) }, w.tick());
  await appendOutcomeRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', status: 'completed', taskId: w.taskId, executionId: EXEC(1) }, w.tick());
  await w.review({ exec: EXEC(2) });
  const result = await w.state();
  assert.deepEqual(result.overlappingUnattributed.map(row => [row.executionId, row.kind]), [[EXEC(9), 'UNLINKED']]);
  assert.equal(result.state, 'REVIEWED_PENDING_PROVENANCE');
  // A write that finished before the first writer started does not overlap.
  const clean = await world(t);
  await appendLaunchRecord(clean.home, clean.root, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'm', executionId: EXEC(8) }, clean.tick());
  await appendOutcomeRecord(clean.home, clean.root, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'm', status: 'completed', executionId: EXEC(8) }, clean.tick());
  await clean.write({ exec: EXEC(1) });
  await clean.review({ exec: EXEC(2) });
  assert.deepEqual((await clean.state()).overlappingUnattributed, []);
});

test('the state machine is read-only and never alters ledger or trace bytes', async t => {
  const { readFile } = await import('node:fs/promises');
  const { launchLedgerPath } = await import('../src/global/team/launch-ledger.js');
  const w = await world(t);
  await w.write({ exec: EXEC(1) });
  await w.review({ exec: EXEC(2) });
  const before = await readFile(launchLedgerPath(w.home, w.root));
  await w.state();
  assert.deepEqual(await readFile(launchLedgerPath(w.home, w.root)), before);
});

test('evaluateReviewAdmission: only an active contract, an independentReview role and a linked task apply', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  const gate = extra => evaluateReviewAdmission({ homeDir: w.home, projectRoot: w.root, taskId: w.taskId, role: 'Reviewer', declared: true, ...extra });
  const applied = await gate({});
  assert.equal(applied.applicable, true); assert.deepEqual(applied.excludedProviders, ['codex']); assert.equal(applied.decision, 'ADMITTED');
  assert.equal((await gate({ provider: 'codex' })).decision, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal((await gate({ provider: 'claude' })).decision, 'ADMITTED');
  assert.equal((await gate({ declared: false })).applicable, false);
  assert.equal((await gate({ role: 'Builder' })).applicable, false);
  assert.equal((await gate({ taskId: undefined })).applicable, false);
  assert.equal((await gate({ taskId: 'task-missing' })).applicable, false);
  assert.equal((await gate({ taskId: '../bad' })).applicable, false);
  await w.setContract(null);
  assert.deepEqual([(await gate({})).applicable, (await gate({})).contract.reason], [false, 'absent']);
  await w.setContract('{broken');
  const invalid = await gate({});
  assert.deepEqual([invalid.applicable, invalid.contract.state], [false, 'invalid']);
});

test('task open registers a record that resolves as linked, with no authorship', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-task-open-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
  const { readTaskRecord, listTaskRecords } = await import('../src/global/architect/architect-store.js');
  const { resolveTaskIdentity } = await import('../src/global/team/task-identity.js');
  const opened = await openArchitectTask(root, '  Fix   the login flow ');
  assert.match(opened.taskId, /^\d{14}-fix-the-login-flow-[0-9a-f]{8}$/);
  const record = await readTaskRecord(root, opened.taskId);
  assert.equal(record.status.state, 'draft'); assert.equal(record.planMarkdown, null);
  assert.equal(record.taskMarkdown, '# Task\n\nFix the login flow\n');
  assert.deepEqual(await resolveTaskIdentity(root, opened.taskId), { taskId: opened.taskId, taskIdStatus: 'linked' });
  assert.deepEqual((await listTaskRecords(root)).map(row => row.taskId), [opened.taskId]);
  const again = await openArchitectTask(root, 'Fix the login flow', { now: new Date(opened.status.createdAt) });
  assert.notEqual(again.taskId, opened.taskId);
  const authorship = await readTaskAuthorship(join(base, 'home'), root, opened.taskId);
  assert.deepEqual([authorship.writers, authorship.excludedProviders], [[], []]);
  await assert.rejects(openArchitectTask(root, '   '), /title/i);
  const home = join(base, 'home');
  const state = await computeTaskState(home, root, opened.taskId);
  assert.deepEqual([state.state, state.reasons], ['WAIT_FOR_TASK_IDENTITY', ['no_writers']]);
});

// ---- kairo team route: per-task admission behind the two-key gate (S98 slice B) ----
const CODEX = { adapterId: 'codex', modelId: 'gpt-a', accessMode: 'automatic', utility: 2 };
const CLAUDE = { adapterId: 'claude', modelId: 'claude-haiku-1-1', accessMode: 'automatic', utility: 1 };

// A team whose Builder uses `builder` and whose Reviewer uses the other provider, plus an Architect task on disk.
// `continuityBuilder`: the Builder seat is a standard seat (an existing continuity policy) whose model has no benchmark evidence, so it stays an unmeasured
// candidate of the Reviewer pool as the fixture always had it; every other model carries evidence the scorer qualifies.
// The unmeasured Builder model is stamped `evidenceStatus: 'unscored'`, as the real model catalog stamps a model without a confident benchmark match: the
// scorer then leaves it out of the evaluated pool. Without the stamp an evidence-less row stays in the pool and, as the only other row, leaves its scored
// peer with no comparable measurement (capability_unmeasured), which is not the scenario this fixture states. `peerEvidence` is the kind of benchmark evidence
// (synthetic-evidence.js) the scored peers carry: 'qualified' clears the role floor, 'negative' is measured below it.
async function routeWorld(t, { builder = CODEX, reviewer = CLAUDE, contract = CONTRACT, taskId = 'task-1', continuityBuilder = false, peerEvidence = 'qualified' } = {}) {
  const f = await routeFixture(t);
  const standard = { version: 'kairo.standard-team/v1', generatedAt: '2026-10-22T10:00:00Z' };
  const strategy = { ...f.strategy, projectTeam: [{ role: 'Builder', model: builder, assignmentSource: 'recommended', ...(continuityBuilder ? { standard } : {}) }, { role: 'Reviewer', model: reviewer, assignmentSource: 'recommended' }] };
  await writeProjectStrategy(f.home, f.cwd, strategy);
  // The cached models carry benchmark evidence the scorer qualifies: the subject is task governance, not qualification (03B: an approved seat is not a qualified model).
  await f.cache({ approvedAt: strategy.approvedAt, models: continuityBuilder ? [{ ...CODEX, evidenceStatus: 'unscored' }, ...scoredModels([CLAUDE, reviewer], peerEvidence)] : scoredModels([CODEX, CLAUDE, builder, reviewer]), roles: { Builder: { pool: [CODEX, CLAUDE] }, Reviewer: { pool: [reviewer, builder] } } });
  const dir = join(f.cwd, '.ai', 'tasks', taskId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: await realpath(f.cwd), baseHead: 'a'.repeat(40),
    state: 'draft', createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
  const setContract = async value => {
    const path = admissionContractPath(f.home, f.cwd);
    await mkdir(join(path, '..'), { recursive: true });
    if (value === null) await rm(path, { force: true }); else await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  if (contract !== null) await setContract(contract);
  let n = 0;
  const wrote = (by, extra = {}) => appendLaunchRecord(f.home, f.cwd, { role: 'Builder', agent: 'Builder', adapterId: by, modelId: 'm', taskId, executionId: EXEC(++n + 100), ...extra });
  const route = (...args) => { const ran = f.cli(...args); return { ...ran, json: ran.stdout.trim() ? JSON.parse(ran.stdout) : null }; };
  const gated = (role = 'Reviewer', ...more) => route('--role', role, '--task-id', taskId, '--admission-contract', '1', ...more);
  return { ...f, taskId, setContract, wrote, route, gated };
}

test('route: a Codex-written task routes Reviewers only to Claude and lists excludedProviders', async t => {
  const w = await routeWorld(t, { builder: CODEX, reviewer: CLAUDE });
  await w.wrote('codex');
  const ran = w.gated();
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.deepEqual([ran.json.decision, ran.json.provider, ran.json.excludedProviders, ran.json.taskId], ['ROUTED', 'claude', ['codex'], 'task-1']);
});

test('route: a Claude-written task routes Reviewers only to Codex', async t => {
  const w = await routeWorld(t, { builder: CLAUDE, reviewer: CODEX });
  await w.wrote('claude');
  const ran = w.gated();
  assert.deepEqual([ran.json.decision, ran.json.provider, ran.json.excludedProviders], ['ROUTED', 'codex', ['claude']]);
});

test('route: both providers writing gives WAIT_FOR_INDEPENDENT_REVIEW and lists both exclusions', async t => {
  const w = await routeWorld(t);
  await w.wrote('codex'); await w.wrote('claude');
  const ran = w.gated();
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.deepEqual([ran.json.decision, ran.json.provider, ran.json.model, ran.json.agentName], ['WAIT_FOR_INDEPENDENT_REVIEW', null, null, null]);
  assert.deepEqual(ran.json.excludedProviders, ['claude', 'codex']);
  assert.match(ran.json.why, /no eligible provider/);
});

test('route: a provider constraint on an excluded provider waits instead of erroring', async t => {
  const w = await routeWorld(t);
  await w.wrote('codex');
  const ran = w.gated('Reviewer', '--provider', 'codex');
  assert.equal(ran.json.decision, 'WAIT_FOR_INDEPENDENT_REVIEW', ran.stdout);
});

// Slice D removed the team-wide veto: an active contract leaves only the per-task exclusion, so a Claude Reviewer that
// qualifies reviews the Codex-written task of a Claude Builder team. The route carries no independence credit.
test('route: with the veto retired, a task written by the non-Builder provider is reviewed by the other provider when one qualifies', async t => {
  const w = await routeWorld(t, { builder: CLAUDE, reviewer: CODEX });
  await w.wrote('codex');
  const ran = w.gated();
  assert.deepEqual([ran.json.decision, ran.json.provider, ran.json.excludedProviders, ran.json.independence], ['ROUTED', 'claude', ['codex'], undefined]);
  // The independence is task-level: the recorded author (codex) is excluded and the Reviewer shares a provider with the team Builder (claude) that wrote nothing.
  assert.deepEqual(ran.json.substitution.independence, { taskIndependent: true, teamIndependent: false, independenceBasis: 'task_authors_recorded', independenceStatus: 'verified', certification: { certified: false, certificationBasis: 'aptitude_unevaluated' } });
});

test('route: a Reviewer on the same provider as the effective author is never routed; the other provider reviews and the record is task-independent', async t => {
  const w = await routeWorld(t, { builder: CODEX, reviewer: CLAUDE });
  await w.wrote('claude');
  const ran = w.gated();
  assert.deepEqual([ran.json.decision, ran.json.provider, ran.json.excludedProviders], ['ROUTED', 'codex', ['claude']]);
  assert.equal(ran.json.independence, undefined, 'the route-level label is never set under the active contract');
  assert.deepEqual(ran.json.substitution.independence, { taskIndependent: true, teamIndependent: false, independenceBasis: 'task_authors_recorded', independenceStatus: 'verified', certification: { certified: false, certificationBasis: 'aptitude_unevaluated' } });
  assert.equal(ran.json.substitution.evidence.find(row => row.kind === 'review_contract').independent, false, 'verified authorship is not certification: aptitude and identity are unevaluated at route time');
  assert.deepEqual(ran.json.substitution.independence.certification, { certified: false, certificationBasis: 'aptitude_unevaluated' });
});

test('route (CLI path): a writer whose provider is unidentified downgrades the independence to unverified, exactly like the service path', async t => {
  const w = await routeWorld(t, { builder: CODEX, reviewer: CLAUDE });
  await w.wrote('claude');
  await w.wrote(null);
  const gate = await evaluateReviewAdmission({ homeDir: w.home, projectRoot: await realpath(w.cwd), taskId: w.taskId, role: 'Reviewer', declared: true });
  assert.equal(gate.unknownProviderWriters, 1, 'the fixture really holds one unidentified writer');
  const ran = w.gated();
  assert.deepEqual([ran.json.decision, ran.json.provider, ran.json.excludedProviders], ['ROUTED', 'codex', ['claude']]);
  assert.deepEqual(ran.json.substitution.independence, { taskIndependent: null, teamIndependent: false, independenceBasis: 'task_authors_incomplete', independenceStatus: 'unverified', certification: { certified: false, certificationBasis: 'authorship_not_verified' } });
  assert.equal(ran.json.substitution.evidence.find(row => row.kind === 'review_contract').independent, false);
  assert.equal(ran.json.independence, undefined);
});

test('route: a Builder launch is never admission-gated', async t => {
  const w = await routeWorld(t);
  await w.wrote('codex');
  const base = w.route('--role', 'Builder');
  const gated = w.gated('Builder');
  // An active contract adds its own two keys (C2) and, since slice D, the Builder pool is no longer pinned to one provider,
  // so the distribution trace appears. No task exclusion and no WAIT reaches a Builder.
  // The legacy route also carried the pin's rejection of the other provider and the pin's sentence in `why`; both go away.
  const { admissionContract, exhaustedProviders, distribution, ...rest } = gated.json;
  assert.deepEqual([admissionContract, exhaustedProviders], ['active', []]);
  assert.equal(base.json.distribution, undefined);
  assert.equal(distribution.applied, true);
  assert.match(base.json.why, /All Builders must use codex; the other provider is reserved for independent review/);
  assert.doesNotMatch(rest.why, /All Builders must use/);
  // F5: the legacy fields are unchanged; `reasonCode` names the verifiable cause behind the shared 'unqualified' label.
  // Stage 02 S3: every refusal carries its concrete reason (the Builder provider unity names the Builder provider).
  assert.deepEqual(base.json.rejections, [{ provider: 'claude', model: 'claude-haiku-1-1', reason: 'unqualified', reasonCode: 'provider_unity_veto',
    detail: 'All Builders must use codex; claude is reserved for independent review.' }]);
  assert.equal(rest.rejections, undefined);
  const { why: _activeWhy, rejections: _activeRejections, ...restSame } = rest;
  const { why: _baseWhy, rejections: _baseRejections, ...baseSame } = base.json;
  assert.deepEqual(restSame, baseSame);
  assert.equal(gated.json.excludedProviders, undefined);
});

test('route: inactive, byte-identical to the plain route across the whole role catalog (absent file, flag and task passed)', async t => {
  const w = await routeWorld(t, { contract: null });
  await w.wrote('codex');
  for (const role of Object.keys(ROLE_REGISTRY)) {
    const base = w.route('--role', role), gated = w.gated(role);
    assert.deepEqual([gated.status, gated.stdout, gated.stderr], [base.status, base.stdout, base.stderr], role);
  }
});

test('route: valid-disabled, flag alone, file alone and an unlinked task all stay byte-identical', async t => {
  const w = await routeWorld(t, { contract: { ...CONTRACT, enabled: false }, continuityBuilder: true });
  await w.wrote('codex');
  const same = (extra, label) => {
    for (const role of ['Reviewer', 'Builder', 'Test Runner']) {
      const base = w.route('--role', role), other = w.route('--role', role, ...extra);
      // With the file enabled and the capability declared, the contract is active even for a task that is not linked:
      // only its two confirmed-exhaustion keys are added (C2), nothing else moves.
      const body = Object.fromEntries(Object.entries(other.json ?? {}).filter(([key]) => !['admissionContract', 'exhaustedProviders'].includes(key)));
      // F5: `reasonCode` is the cause behind a legacy label. An active contract retires the independence veto, so the same
      // rejected candidate can carry a different (more precise) cause there; the legacy label and every other field stay equal.
      // Stage 02 S3: the concrete detail states that same cause, so it moves with the code.
      const withoutCodes = rows => Array.isArray(rows) ? rows.map(({ reasonCode: _code, detail: _detail, ...row }) => row) : rows;
      if (body.rejections) body.rejections = withoutCodes(body.rejections);
      // Slice D additive differences of an active route, listed explicitly: a Builder pool is no longer pinned to one
      // provider (a distribution trace appears) and a Reviewer carries no `independence` credit (the veto is soft).
      const active = ['unlinked task', 'invalid task'].includes(label);
      const expected = { ...(base.json ?? {}) };
      if (expected.rejections) expected.rejections = withoutCodes(expected.rejections);
      if (active && role === 'Reviewer') delete expected.independence;
      // Stage 02 S3: `why` repeats each refusal with its detail, which follows the more precise active cause; the rest of `why` is equal.
      if (active && role === 'Reviewer') {
        const head = text => String(text ?? '').split(' Rejected alternatives: ')[0];
        const named = text => [...String(text ?? '').matchAll(/(\S+\/\S+): unqualified/g)].map(match => match[1]);
        assert.equal(head(body.why), head(expected.why), `${label} ${role} why`);
        assert.deepEqual(named(body.why), named(expected.why), `${label} ${role} refused candidates`);
        delete body.why; delete expected.why;
      }
      if (active && role === 'Builder') {
        assert.equal(body.distribution?.applied, true, `${label} ${role} distribution`);
        assert.doesNotMatch(body.why, /All Builders must use/);
        for (const key of ['distribution', 'why', 'rejections']) { delete body[key]; delete expected[key]; }
      }
      if (['unlinked task', 'invalid task'].includes(label)) assert.deepEqual([other.status, body, other.stderr], [base.status, expected, base.stderr], `${label} ${role}`);
      else assert.deepEqual([other.status, other.stdout, other.stderr], [base.status, base.stdout, base.stderr], `${label} ${role}`);
    }
  };
  same(['--task-id', w.taskId, '--admission-contract', '1'], 'disabled');
  await w.setContract(CONTRACT);
  same(['--task-id', w.taskId], 'file alone');
  same(['--task-id', w.taskId, '--admission-contract', '0'], 'flag not 1');
  same(['--task-id', 'task-missing', '--admission-contract', '1'], 'unlinked task');
  same(['--task-id', 'bad id/..', '--admission-contract', '1'], 'invalid task');
  await w.setContract(null);
  same(['--task-id', w.taskId, '--admission-contract', '1'], 'flag alone');
});

test('route: a rotation peer below the Builder floor is excluded, so distribution is not applied and the trace says why', async t => {
  // Counterpart of the valid-disabled test above, where the same peer carries qualifying evidence and distribution is applied (H1: rotation peers must clear
  // the role's current floor). Here the peer's measured evidence is below the Builder floor, so it is the exclusion, not a missing measurement, that applies.
  const w = await routeWorld(t, { continuityBuilder: true, peerEvidence: 'negative' });
  await w.wrote('codex');
  const ran = w.route('--role', 'Builder', '--task-id', w.taskId, '--admission-contract', '1');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(ran.json.distribution.applied, false);
  assert.deepEqual(ran.json.distribution.excludedBelowFloor, ['claude/claude-haiku-1-1']);
  assert.match(ran.json.distribution.reason, /Excluded claude\/claude-haiku-1-1: below the role's current quality floor/);
});

test('route: a corrupt configuration keeps stdout identical, adds an explicit stderr error and gives no credit', async t => {
  const w = await routeWorld(t, { contract: '{broken' });
  await w.wrote('codex');
  const base = w.route('--role', 'Reviewer'), gated = w.gated();
  assert.equal(gated.stdout, base.stdout); assert.equal(gated.status, base.status);
  assert.equal(base.stderr, '');
  assert.match(gated.stderr, /Admission contract configuration is invalid \(corrupt\)/);
  assert.equal('excludedProviders' in gated.json, false);
});

test('route: existing --refresh, --agent and unknown-role forms are unchanged by the new options', async t => {
  const w = await routeWorld(t, { contract: null });
  const before = ['--role', 'NoSuchRole'];
  const a = w.route(...before), b = w.route(...before, '--task-id', w.taskId, '--admission-contract', '1');
  assert.deepEqual([b.status, b.stdout, b.stderr], [a.status, a.stdout, a.stderr]);
});

// ---- kairo team task-state / task open through the real CLI ----
test('task-state --json reports the provisional state read-only through the CLI', async t => {
  const w = await routeWorld(t);
  await w.wrote('codex');
  const env = { ...process.env, HARNESS_HOME: w.home };
  const ran = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'task-state', '--task-id', w.taskId, '--json', '--cwd', w.cwd], { env, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const state = JSON.parse(ran.stdout);
  assert.deepEqual([state.state, state.reasons], ['WAIT_FOR_INDEPENDENT_REVIEW', ['no_review']]);
  const missing = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'task-state', '--json', '--cwd', w.cwd], { env, encoding: 'utf8' });
  assert.notEqual(missing.status, 0); assert.match(JSON.parse(missing.stdout).message, /Missing --task-id/);
});

test('task open through the CLI registers a linked task, prints its id and grants no authorship', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-task-open-cli-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
  const env = { ...process.env, HARNESS_HOME: home };
  const cli = (...args) => spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', ...args, '--cwd', root], { env, encoding: 'utf8' });
  const opened = cli('task', 'open', '--title', 'Ship the thing', '--json');
  assert.equal(opened.status, 0, opened.stdout + opened.stderr);
  const { taskId, state } = JSON.parse(opened.stdout);
  assert.equal(state, 'draft');
  const taskState = JSON.parse(cli('task-state', '--task-id', taskId, '--json').stdout);
  assert.equal(taskState.authorship.taskIdStatus, 'linked'); assert.deepEqual([taskState.state, taskState.reasons], ['WAIT_FOR_TASK_IDENTITY', ['no_writers']]);
  const missing = cli('task', 'open', '--json');
  assert.notEqual(missing.status, 0); assert.match(JSON.parse(missing.stdout).message, /Missing --title/);
  assert.notEqual(cli('task', 'close').status, 0);
  // The Architect listing shows the registered draft and cannot approve it as a plan.
  const listed = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'plans', 'list', '--json', '--cwd', root], { env, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stdout + listed.stderr);
  assert.ok(listed.stdout.includes(taskId));
  const approve = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'plans', 'approve', taskId, '--cwd', root], { env, encoding: 'utf8' });
  assert.notEqual(approve.status, 0);
});

// Correction batch. The production catalog is used (no roles.json), where review-resilience inherits independentReview.
test('a gentle-owned name never counts as a Reviewer in U4, by role or by agent, and its linked launch denies as a writer', async t => {
  for (const names of [{ role: 'review-resilience' }, { role: 'task', agent: 'review-risk' }, { role: 'jd-judge-a' }]) {
    const w = await world(t);
    await w.write({ exec: EXEC(1), by: 'codex' });
    await w.review({ exec: EXEC(2), by: 'claude', ...names });
    const result = await w.state();
    assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW', JSON.stringify(names));
    assert.deepEqual(result.reasons, ['no_review']);
    assert.deepEqual(result.authorship.excludedProviders, ['claude', 'codex']);
  }
});

test('admission does not apply to a gentle-owned role and a real Reviewer is still admitted', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  const gate = role => evaluateReviewAdmission({ homeDir: w.home, projectRoot: w.root, taskId: w.taskId, role, declared: true });
  for (const role of ['review-resilience', 'review-risk', 'jd-judge-b']) assert.equal((await gate(role)).applicable, false, role);
  assert.equal((await gate('Reviewer')).applicable, true);
});

test('a verdict whose governance evaluation failed earns no task credit', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1) });
  const logs = await w.review({ exec: EXEC(2), verdictDeps: { loadGovernance: async () => { throw new Error('import failed'); } } });
  assert.equal(JSON.parse(logs.at(-1)).result, 'pass');
  const result = await w.state();
  assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW'); assert.ok(result.reasons.includes('verdict_admission_failed'));
});

// ---- C2: confirmed exhaustion under an active contract ----
const exhaust = (w, provider, deps) => appendOutcomeRecord(w.home, w.cwd, { role: 'Builder', agent: 'Builder', adapterId: provider, modelId: 'm', status: 'exhausted', reason: `${provider} usage limit` }, deps);
const NEW_KEYS = ['admissionContract', 'exhaustedProviders'];
const strip = json => Object.fromEntries(Object.entries(json).filter(([key]) => !NEW_KEYS.includes(key)));

test('C2 route: an active contract exposes only current Router markers as exhaustedProviders', async t => {
  const w = await routeWorld(t);
  await exhaust(w, 'codex');
  const ran = w.gated('Reviewer');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.deepEqual([ran.json.admissionContract, ran.json.exhaustedProviders, ran.json.decision, ran.json.provider], ['active', ['codex'], 'ROUTED', 'claude']);
  // The flag alone or the file alone do not activate it.
  assert.equal('exhaustedProviders' in w.route('--role', 'Reviewer', '--task-id', w.taskId).json, false);
  await w.setContract(null);
  assert.equal('exhaustedProviders' in w.gated('Reviewer').json, false);
});

test('C2 route: an expired marker, quota data and a cache reading never count as confirmed exhaustion', async t => {
  const w = await routeWorld(t);
  await exhaust(w, 'codex', { now: () => Date.now() - 6 * 3600000 });
  assert.deepEqual(w.gated('Reviewer').json.exhaustedProviders, []);
  // Zero quota in the routing cache is pacing data, not a Router marker.
  await w.cache({ approvedAt: w.strategy.approvedAt, roles: { Builder: { pool: [CODEX, CLAUDE] }, Reviewer: { pool: [CLAUDE, CODEX] } },
    providerCapacity: { codex: { quotaRemainingPercent: 0 }, claude: { quotaRemainingPercent: 50 } } });
  assert.deepEqual(w.gated('Reviewer').json.exhaustedProviders, []);
});

test('C2 route: inactive contract keeps every byte even with a current marker', async t => {
  for (const contract of [null, { ...CONTRACT, enabled: false }, '{broken']) {
    const w = await routeWorld(t, { contract });
    await exhaust(w, 'codex'); await exhaust(w, 'claude');
    for (const role of ['Reviewer', 'Builder', 'Test Runner']) {
      const base = w.route('--role', role), gated = w.gated(role);
      assert.deepEqual([gated.status, gated.stdout], [base.status, base.stdout], `${role} ${JSON.stringify(contract)}`);
    }
  }
});

test('C2 route: no eligible alternative because of exhaustion gives WAIT_FOR_AVAILABLE_PROVIDER and names no provider to launch', async t => {
  const w = await routeWorld(t);
  await exhaust(w, 'codex'); await exhaust(w, 'claude');
  for (const role of ['Reviewer', 'Builder']) {
    const ran = w.gated(role);
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.deepEqual([ran.json.decision, ran.json.provider, ran.json.model, ran.json.agentName, ran.json.exhaustedProviders], ['WAIT_FOR_AVAILABLE_PROVIDER', null, null, null, ['claude', 'codex']], role);
    assert.match(ran.json.why, /exhausted/);
  }
  // A provider constraint on an exhausted provider waits too, it never launches it.
  await w.setContract(CONTRACT);
  const forced = w.route('--role', 'Builder', '--task-id', w.taskId, '--admission-contract', '1', '--provider', 'codex');
  assert.equal(forced.json.decision, 'WAIT_FOR_AVAILABLE_PROVIDER', forced.stdout);
});

test('C2 route: an unroutable role that exhaustion does not explain keeps today\'s decision, and one eligible provider still routes', async t => {
  const w = await routeWorld(t);
  await exhaust(w, 'codex');
  const plain = w.route('--role', 'Test Runner'), gated = w.gated('Test Runner');
  assert.deepEqual([gated.status, strip(gated.json)], [plain.status, strip(plain.json)]);
  assert.equal(w.gated('Reviewer').json.decision, 'ROUTED');
  // Slice D removed the team-wide Builder veto, so the Builder is redirected to the provider that is not exhausted.
  const builder = w.gated('Builder').json;
  assert.deepEqual([builder.decision, builder.provider, builder.exhaustedProviders], ['ROUTED', 'claude', ['codex']]);
});

// ---- C3: a gentle-ai name claim counts as a writer, never as a Reviewer, and earns no credit ----
test('C3 a name-claim trace row for a linked task is a writer that can only deny, never a review', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  await appendRoutingTrace(w.home, w.root, { source: 'hook', agent: 'review-risk', nameClaim: true, taskId: w.taskId,
    routingDecision: { kind: 'caller_selected', code: 'GENTLE_NAME_CLAIM' }, effectiveLaunch: { agent: 'review-risk', provider: 'claude', evidence: 'unknown' } }, w.tick());
  const authorship = await readTaskAuthorship(w.home, w.root, w.taskId);
  assert.deepEqual(authorship.excludedProviders, ['claude', 'codex']);
  const state = await w.state();
  assert.deepEqual([state.state, state.reasons], ['WAIT_FOR_INDEPENDENT_REVIEW', ['no_review']]);
  assert.equal(state.review, null);
  const gate = await evaluateReviewAdmission({ homeDir: w.home, projectRoot: w.root, taskId: w.taskId, role: 'Reviewer', provider: 'claude', declared: true });
  assert.deepEqual([gate.decision, gate.excludedProviders], ['WAIT_FOR_INDEPENDENT_REVIEW', ['claude', 'codex']]);
});

// ---- Correction batch: conflicting or unenforced review evidence earns no credit ----
const reviewState = async (w, options) => { await w.write({ exec: EXEC(1), by: 'codex' }); await w.review({ exec: EXEC(2), ...options }); return w.state(); };

test('a Reviewer execution whose rows name different providers, or an excluded one, never reaches REVIEWED_PENDING_PROVENANCE', async t => {
  // Ledger says Claude, hook trace says Codex (which wrote): conflict, in both directions.
  for (const options of [{ by: 'claude', traceBy: 'codex' }, { by: 'codex', traceBy: 'claude' }]) {
    const state = await reviewState(await world(t), options);
    assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW', JSON.stringify(options));
    assert.ok(state.reasons.includes('review_provider_conflict'), state.reasons.join());
  }
  // The first row alone looking fine is not enough: an excluded provider anywhere in the execution is refused.
  const excluded = await reviewState(await world(t), { by: 'claude', traceBy: 'codex' });
  assert.ok(excluded.reasons.includes('review_provider_excluded'));
  // Consistent rows still pass.
  assert.equal((await reviewState(await world(t), { by: 'claude' })).state, 'REVIEWED_PENDING_PROVENANCE');
});

test('a Reviewer launch the host did not enforce or that had no valid route earns no credit, with or without a ledger launch', async t => {
  for (const traceExtra of [
    { routingDecision: { kind: 'absent' }, enforcement: 'not_prevented' },
    { routingDecision: { kind: 'invalid' } },
    { routingDecision: { kind: 'valid' }, enforcement: 'not_prevented' },
  ]) for (const ledger of [true, false]) {
    const state = await reviewState(await world(t), { traceExtra, ledger });
    assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW', JSON.stringify({ traceExtra, ledger }));
    assert.ok(state.reasons.includes('review_launch_not_enforced'), state.reasons.join());
  }
});

test('a direct team exec launch with a caller_selected decision is a valid routing decision; a hook row of that kind is not', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  await appendLaunchRecord(w.home, w.root, { role: 'Reviewer', agent: 'Reviewer', adapterId: 'claude', modelId: 'm', taskId: w.taskId, executionId: EXEC(2) }, w.tick());
  await appendRoutingTrace(w.home, w.root, { source: 'exec', role: 'Reviewer', agent: 'Reviewer', routingDecision: { kind: 'caller_selected' }, effectiveLaunch: { provider: 'claude', model: 'm' }, taskId: w.taskId, executionId: EXEC(2) }, w.tick());
  await appendOutcomeRecord(w.home, w.root, { role: 'Reviewer', agent: 'Reviewer', adapterId: 'claude', modelId: 'm', status: 'completed', taskId: w.taskId, executionId: EXEC(2) }, w.tick());
  await runVerdictCli({ agent: 'Reviewer', result: 'pass', executionId: EXEC(2), cwd: w.root, json: true }, { homeDir: w.home, resolveRoot: async () => w.root, log: () => {}, ...w.tick() });
  assert.equal((await w.state()).state, 'REVIEWED_PENDING_PROVENANCE');
  const hook = await reviewState(await world(t), { traceExtra: { routingDecision: { kind: 'caller_selected' } } });
  assert.equal(hook.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('every launch row of the Reviewer execution must be active: an inactive or invalid row wins in either order', async t => {
  for (const negative of ['inactive', 'invalid']) for (const order of ['negative-first', 'active-first']) {
    const w = await world(t);
    await w.write({ exec: EXEC(1), by: 'codex' });
    const row = async (source, stamp) => {
      await w.setContract(stamp === 'invalid' ? '{broken' : stamp === 'inactive' ? { ...CONTRACT, enabled: false } : CONTRACT);
      await appendRoutingTrace(w.home, w.root, { source, role: 'Reviewer', agent: 'Reviewer', routingDecision: { kind: source === 'exec' ? 'caller_selected' : 'valid' },
        effectiveLaunch: { provider: 'claude', model: 'm' }, taskId: w.taskId, executionId: EXEC(2), ...(source === 'hook' ? { admissionContract: 1 } : {}) }, w.tick());
    };
    // exec rows follow the file alone; hook rows also need the declaration, so a disabled file gives inactive for both.
    if (order === 'negative-first') { await row('hook', negative); await row('exec', 'active'); } else { await row('exec', 'active'); await row('hook', negative); }
    await w.setContract(CONTRACT);
    await appendLaunchRecord(w.home, w.root, { role: 'Reviewer', agent: 'Reviewer', adapterId: 'claude', modelId: 'm', taskId: w.taskId, executionId: EXEC(2) }, w.tick());
    await appendOutcomeRecord(w.home, w.root, { role: 'Reviewer', agent: 'Reviewer', adapterId: 'claude', modelId: 'm', status: 'completed', taskId: w.taskId, executionId: EXEC(2) }, w.tick());
    await runVerdictCli({ agent: 'Reviewer', result: 'pass', executionId: EXEC(2), cwd: w.root, json: true }, { homeDir: w.home, resolveRoot: async () => w.root, log: () => {}, ...w.tick() });
    const state = await w.state();
    assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW', `${negative} ${order}`);
    assert.ok(state.reasons.includes(`review_admission_${negative}`), `${negative} ${order}: ${state.reasons.join()}`);
  }
});
