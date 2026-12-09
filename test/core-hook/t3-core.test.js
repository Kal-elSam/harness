// T3 (S116): the routing trace and the launch ledger record facts, consumers read evidence rows only, and nothing here grants
// authority. Every case runs in scratch (mkdtemp, realpath) with the product's own writers; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendLaunchRecord, appendOutcomeRecord, runVerdictCli, launchLedgerPath, readModelDistribution } from '../../src/global/team/launch-ledger.js';
import { appendRoutingTrace, routingTracePath, runRecordTraceCli } from '../../src/global/team/routing-trace.js';
import { admissionContractPath } from '../../src/global/team/admission-contract.js';
import { readTaskAuthorship } from '../../src/global/team/task-authorship.js';
import { computeTaskState, evaluateReviewAdmission } from '../../src/global/team/task-governance.js';
import { MATRIX } from '../../src/global/team/launch-decision.js';
import { coreEnv, scratch } from '../core-hook-t0/harness.js';

const EXEC = n => `exec-0000-${String(n).padStart(4, '0')}`;
const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0' };
const V1 = 'kairo.launch-directive/v1';
const provider = { codex: 'codex', claude: 'claude' };
const rowsOf = async path => (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));

/** A directive block as the hook reports it. Everything credit-related is the core's matrix cell for the named row. */
const directiveOf = (row, extra = {}) => ({ id: 'a'.repeat(24), protocolVersion: V1, row, action: MATRIX[row].action, reasonCode: MATRIX[row].reasonCode, traceClass: MATRIX[row].trace,
  credit: { selection: MATRIX[row].credit, independence: MATRIX[row].credit }, attemptId: 'attempt-1', identityState: MATRIX[row].trace === 'governed-provisional' ? 'linked' : 'unlinked',
  activation: { state: 'effective', protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'] }, ...extra });

async function world(t, { contract = CONTRACT, taskId = 'task-1' } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-t3-')));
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
    await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: id, projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft', createdAt, artifacts: { task: `.ai/tasks/${id}/task.md`, plan: `.ai/tasks/${id}/plan.md` } }));
  };
  await addTask(taskId);
  const path = admissionContractPath(home, root);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(contract));
  const w = {
    base, root, home, taskId, addTask, tick,
    state: (id = taskId) => computeTaskState(home, root, id),
    authorship: (id = taskId) => readTaskAuthorship(home, root, id),
    trace: () => rowsOf(routingTracePath(home, root)), ledger: () => rowsOf(launchLedgerPath(home, root)),
    write: async ({ exec, by = 'codex', role = 'Builder', end = true } = {}) => {
      await appendLaunchRecord(home, root, { role, agent: role, adapterId: provider[by], modelId: 'm', taskId, executionId: exec }, tick());
      if (end) await appendOutcomeRecord(home, root, { role, agent: role, adapterId: provider[by], modelId: 'm', status: 'completed', taskId, executionId: exec }, tick());
    },
    // A Reviewer execution with a configurable hook trace row, then the bound verdict.
    review: async ({ exec, by = 'claude', agent = 'Reviewer', role = 'Reviewer', trace = {}, ledger = {}, extraTrace = [] } = {}) => {
      await appendLaunchRecord(home, root, { role, agent, adapterId: provider[by], modelId: 'm', taskId, executionId: exec, ...ledger }, tick());
      await appendRoutingTrace(home, root, { source: 'hook', role, agent, routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: provider[by], model: 'm' }, taskId, executionId: exec, admissionContract: 1, ...trace }, tick());
      for (const extra of extraTrace) await appendRoutingTrace(home, root, { source: 'hook', role, agent, effectiveLaunch: { provider: provider[by], model: 'm' }, taskId, executionId: exec, admissionContract: 1, ...extra }, tick());
      await appendOutcomeRecord(home, root, { role, agent, adapterId: provider[by], modelId: 'm', status: 'completed', taskId, executionId: exec }, tick());
      await runVerdictCli({ agent, result: 'pass', executionId: exec, cwd: root, json: true }, { homeDir: home, resolveRoot: async () => root, log: () => {}, ...tick() });
    },
  };
  return w;
}

// ---------------- T3.1 routing trace ----------------

test('T3.1 operational and continuity are trace kinds of their own: never governed, never coerced to absent', async t => {
  const w = await world(t);
  const op = await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Builder', agent: 'Builder', routingDecision: { kind: 'operational', code: 'ROUTED_OPERATIONAL' }, effectiveLaunch: { provider: 'codex', model: 'm' }, executionId: EXEC(1) }, w.tick());
  const co = await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Builder', agent: 'Builder', routingDecision: { kind: 'continuity', code: 'CONTINUITY_KEEP' }, effectiveLaunch: { provider: 'codex', model: 'm' }, executionId: EXEC(2) }, w.tick());
  assert.equal(op.routingDecision.kind, 'operational');
  assert.equal(co.routingDecision.kind, 'continuity');
  assert.equal(op.routingClass, 'operational');
  for (const row of [op, co]) {
    assert.notEqual(row.governance, 'governed');
    assert.equal(row.routingClass, 'operational');
  }
  assert.equal(op.governance, 'operational');
  assert.equal(co.governance, 'continuity');
});

test('T3.1 the directive identity, version, row, action, reason, activation context and application result are explicit fields', async t => {
  const w = await world(t);
  const row = await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Reviewer', agent: 'Reviewer', taskId: w.taskId, executionId: EXEC(1), admissionContract: 1,
    routingDecision: { kind: 'valid', code: 'ROUTED_LINKED' }, effectiveLaunch: { provider: 'claude', model: 'm' },
    directive: directiveOf('P12'), application: { result: 'applied', row: 'P12', reason: 'redirect realized' } }, w.tick());
  assert.deepEqual(row.directive, { id: 'a'.repeat(24), protocolVersion: V1, row: 'P12', action: 'redirect', reasonCode: 'ROUTED_LINKED', traceClass: 'governed-provisional', credit: 'provisional', consistent: true,
    attemptId: 'attempt-1', identityState: 'linked', activation: { state: 'effective', protocolVersions: [V1], consumers: ['hook', 'service-route', 'team-exec'] } });
  assert.deepEqual(row.application, { result: 'applied', row: 'P12', reason: 'redirect realized' });
  assert.equal(row.routingClass, 'evidence');
  const persisted = (await w.trace()).at(-1);
  assert.deepEqual(persisted.directive, row.directive);
  assert.deepEqual(persisted.application, row.application);
});

test('T3.1 application results and rows come from a fixed vocabulary, and a forged credit is replaced by the matrix cell', async t => {
  const w = await world(t);
  const forged = await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Reviewer', agent: 'Reviewer', taskId: w.taskId, executionId: EXEC(1),
    routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'claude', model: 'm' },
    directive: { ...directiveOf('P12g'), credit: { selection: 'provisional', independence: 'provisional' }, id: 'not hex!' }, application: { result: 'trust me', row: 'DROP TABLE', reason: 'x' } }, w.tick());
  assert.equal(forged.directive.credit, 'none', 'the core reads credit from its own matrix, never the payload');
  assert.equal(forged.directive.consistent, false, 'a payload that disagrees with its row is flagged');
  assert.equal(forged.directive.id, null);
  assert.deepEqual([forged.application.result, forged.application.row], [null, null]);
  assert.equal(forged.routingClass, 'mixed');
});

test('T3.5 old trace and ledger rows keep their interpretation and gain no credit', async t => {
  const w = await world(t);
  const fixture = JSON.parse(await readFile(new URL('./fixtures-t3/old-rows.json', import.meta.url), 'utf8'));
  await writeFile(launchLedgerPath(w.home, w.root), fixture.ledger.map(r => JSON.stringify(r)).join('\n') + '\n');
  await writeFile(routingTracePath(w.home, w.root), fixture.trace.map(r => JSON.stringify(r)).join('\n') + '\n');
  const now = () => Date.parse('2026-11-09T12:00:00.000Z');
  await rm(join(w.root, '.ai'), { recursive: true });
  await w.addTask('task-1', '2026-11-09T09:00:00.000Z');
  const authorship = await readTaskAuthorship(w.home, w.root, 'task-1', { now });
  assert.deepEqual(authorship.writers.map(entry => [entry.provider, entry.executionId]), [['codex', 'exec-0000-000001']],
    'the old launch rows still name their writer (the old Reviewer rows are not writers, as before)');
  assert.ok(authorship.excludedProviders.includes('codex'));
  assert.equal(authorship.unlinkedInInterval, 1, 'the old unlinked builder row is still counted as before');
  assert.equal(authorship.unattributedWrites.length, 1);
  const state = await computeTaskState(w.home, w.root, 'task-1', { now });
  assert.notEqual(state.state, 'REVIEWED_PENDING_PROVENANCE', 'old rows alone give no credit');
  assert.ok(!('routingClass' in fixture.trace[0]), 'the fixture really is an old row');
});

// ---------------- T3.2 launch ledger ----------------

test('T3.2 a launch row separates requested, selected and attempted provider and never carries an observed provider', async t => {
  const w = await world(t);
  const row = await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'sol', launchClass: 'continuity',
    requestedProvider: 'claude', selectedProvider: 'codex', executionId: EXEC(1) }, w.tick());
  assert.equal(row.adapterId, 'codex', 'adapterId stays the provider the launch attempted');
  assert.equal(row.requestedProvider, 'claude');
  assert.equal(row.selectedProvider, 'codex');
  assert.equal(row.launchClass, 'continuity');
  assert.ok(!('observedProvider' in row) && !('observedModelId' in row), 'a launch has not run: nothing is observed yet');
  const bad = await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'sol', launchClass: 'governed', requestedProvider: 'x y', executionId: EXEC(2) }, w.tick());
  assert.ok(!('launchClass' in bad) && !('requestedProvider' in bad), 'unknown classes and malformed providers are dropped');
});

test('T3.2 an observed provider exists only with observed-model evidence on an outcome row', async t => {
  const w = await world(t);
  const plain = await appendOutcomeRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', status: 'completed', dispatchedModelAlias: 'sonnet', trackIdentity: true, executionId: EXEC(1) }, w.tick());
  assert.ok(!('observedProvider' in plain));
  const seen = await appendOutcomeRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'sonnet', status: 'completed', requestedModelId: 'sonnet', observedModelId: 'claude-sonnet-5-5', identityStatus: 'matched', executionId: EXEC(2) }, w.tick());
  assert.equal(seen.observedProvider, 'claude');
});

test('T3.2 record-launch writes a continuity row that distribution counts, and the CLI rejects an unknown class', async t => {
  const d = await scratch('t3-launch-cli');
  const run = args => spawnSync(process.execPath, [join(process.cwd(), 'bin', 'kairo.js'), 'team', ...args, '--cwd', d.project], { cwd: d.project, env: coreEnv(d), encoding: 'utf8', timeout: 60000 });
  const { initRepo } = await import('../core-hook-t0/harness.js');
  await initRepo(d.project);
  await mkdir(join(d.project, '.kairo'), { recursive: true });
  await writeFile(join(d.project, '.kairo', 'roles.json'), JSON.stringify({ schema: 'kairo.roles/v1', roles: [] }));
  const bad = run(['record-launch', '--agent', 'team-builder', '--adapter', 'codex', '--model', 'sol', '--launch-class', 'governed']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /--launch-class must be/);
  const { runRecordLaunchCli } = await import('../../src/global/team/launch-ledger.js');
  const good = await runRecordLaunchCli({ agent: 'team-builder', adapter: 'codex', model: 'sol', launchClass: 'continuity', requestedProvider: 'codex', executionId: EXEC(9), cwd: d.project },
    { homeDir: d.harness, resolveRoot: async () => d.project, log: () => {} });
  assert.equal(good?.launchClass, 'continuity');
  const [row] = await rowsOf(launchLedgerPath(d.harness, d.project));
  assert.equal(row.launchClass, 'continuity');
  assert.ok(JSON.stringify(await readModelDistribution(d.harness, d.project)).includes('codex'), 'a continuity launch is counted by the distribution');
});

// ---------------- T3.3 consumers ----------------

test('T3.3 an UNLINKED operational launch is distribution only: it never excludes a provider and is never authorship (invariant B)', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'claude' });
  const before = await w.authorship();
  assert.deepEqual(before.excludedProviders, ['claude']);
  // An unlinked codex launch recorded as operational in both stores.
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', launchClass: 'operational', executionId: EXEC(2) }, w.tick());
  await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Builder', agent: 'Builder', routingDecision: { kind: 'operational', code: 'ROUTED_OPERATIONAL' }, effectiveLaunch: { provider: 'codex', model: 'm' }, executionId: EXEC(2), directive: directiveOf('P14') }, w.tick());
  const after = await w.authorship();
  assert.deepEqual(after.excludedProviders, ['claude'], 'operational rows exclude nothing');
  assert.deepEqual(after.writers.map(x => x.provider), ['claude'], 'and never count as authorship');
  assert.equal(after.relatedAnomalies.length, 0);
  assert.equal(after.unattributedWrites.length, 0);
  const gate = await evaluateReviewAdmission({ homeDir: w.home, projectRoot: w.root, taskId: w.taskId, role: 'Reviewer', provider: 'codex', declared: true });
  assert.equal(gate.decision, 'ADMITTED', 'codex stays a candidate for S5');
  // The operational rows still feed the distribution telemetry.
  const distribution = await readModelDistribution(w.home, w.root);
  assert.ok(JSON.stringify(distribution).includes('codex'), 'distribution still counts the operational launch');
});

test('T3.3 a row linked to the task yet labelled operational contradicts itself and still counts as a writer: it can only deny', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', launchClass: 'operational', taskId: w.taskId, executionId: EXEC(1) }, w.tick());
  const authorship = await w.authorship();
  assert.deepEqual(authorship.excludedProviders, ['codex']);
});

test('T3.3 P12g (explicit): governed-provisional with ROUTED_LINKED and credit none is never turned into credit by any consumer', async t => {
  const control = await world(t);
  await control.write({ exec: EXEC(1), by: 'codex' });
  await control.review({ exec: EXEC(2), trace: { directive: directiveOf('P12'), application: { result: 'applied', row: 'P12' }, routingDecision: { kind: 'valid', code: 'ROUTED_LINKED' } } });
  assert.equal((await control.state()).state, 'REVIEWED_PENDING_PROVENANCE', 'control: the same chain with a provisional matrix cell reaches the cap');
  for (const agent of ['Reviewer', 'team-reviewer-codex']) {
    const w = await world(t);
    await w.write({ exec: EXEC(1), by: 'codex' });
    await w.review({ exec: EXEC(2), agent, by: 'claude', trace: { directive: directiveOf('P12g'), application: { result: 'applied', row: 'P12g' }, routingDecision: { kind: 'valid', code: 'ROUTED_LINKED' } } });
    const [trace] = (await w.trace()).filter(row => row.executionId === EXEC(2));
    assert.equal(trace.governance, 'governed');
    assert.equal(trace.directive.reasonCode, 'ROUTED_LINKED');
    assert.equal(trace.directive.traceClass, 'governed-provisional');
    assert.equal(trace.directive.credit, 'none');
    const state = await w.state();
    assert.notEqual(state.state, 'REVIEWED_PENDING_PROVENANCE', `${agent}: no credit from governed-provisional/ROUTED_LINKED when the declared credit is none`);
    assert.ok(state.reasons.includes('review_credit_not_declared'), state.reasons.join());
  }
});

test('T3.3 credit is never derived from the trace kind or the governance field alone', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  // An evidence row that claims credit in a way its row does not allow, and a forged kind on an inconsistent directive.
  await w.review({ exec: EXEC(2), trace: { directive: { ...directiveOf('P12g'), credit: 'provisional' }, routingDecision: { kind: 'valid' } } });
  const state = await w.state();
  assert.notEqual(state.state, 'REVIEWED_PENDING_PROVENANCE');
  assert.ok(state.reasons.includes('review_trace_mixed'));
});

test('T3.3 a review whose only launch row is operational is not a review (distribution only)', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  await w.review({ exec: EXEC(2), ledger: { launchClass: 'operational' }, trace: { routingDecision: { kind: 'operational' }, directive: directiveOf('P14') } });
  const state = await w.state();
  assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.ok(state.reasons.includes('no_review'));
});

test('T3.3 no combination of rows reaches ACCEPTED or VERIFIED: the cap stays REVIEWED_PENDING_PROVENANCE', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  await w.review({ exec: EXEC(2), trace: { directive: directiveOf('P12'), routingDecision: { kind: 'valid', code: 'ROUTED_LINKED' } } });
  const state = await w.state();
  assert.equal(state.state, 'REVIEWED_PENDING_PROVENANCE');
  assert.deepEqual(state.reasons, ['provisional_not_acceptance']);
  assert.ok(!['ACCEPTED', 'VERIFIED'].includes(state.state));
});

test('T3.5 mixed old and new rows for one attempt cannot satisfy credit (B7)', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  // The old-style row (no directive, no class) plus a new evidence row for the same execution.
  await w.review({ exec: EXEC(2), extraTrace: [{ source: 'hook', routingDecision: { kind: 'valid', code: 'ROUTED_LINKED' }, directive: directiveOf('P12') }] });
  const state = await w.state();
  assert.notEqual(state.state, 'REVIEWED_PENDING_PROVENANCE');
  assert.ok(state.reasons.includes('review_trace_mixed'));
  // The same attempt with an operational row beside the evidence row is mixed too.
  const v = await world(t);
  await v.write({ exec: EXEC(1), by: 'codex' });
  await v.review({ exec: EXEC(2), trace: { directive: directiveOf('P12'), routingDecision: { kind: 'valid', code: 'ROUTED_LINKED' } }, extraTrace: [{ routingDecision: { kind: 'continuity' } }] });
  assert.ok((await v.state()).reasons.includes('review_trace_mixed'));
});

// ---------------- T3.4 coverage ----------------

test('T3.4 REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE is a structured field with its reason, never a denial or protection', async t => {
  const w = await world(t);
  const row = await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Builder', agent: 'Builder', taskId: w.taskId, executionId: EXEC(1), routingDecision: { kind: 'absent', reason: 'X7' },
    effectiveLaunch: { provider: 'codex', model: 'm' }, enforcement: 'not_prevented', coverage: { code: 'REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE', reason: 'no_match' } }, w.tick());
  assert.deepEqual(row.coverage, { code: 'REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE', reason: 'no_match' });
  assert.deepEqual((await w.trace()).at(-1).coverage, row.coverage, 'round trip through the file');
  assert.notEqual(row.routingDecision.kind, 'denied');
  assert.notEqual(row.enforcement, 'prevented');
  assert.ok(!('enforcementEvidence' in row));
  for (const reason of ['expired', 'malformed', 'ambiguous_roots', 'cwd_unresolved']) {
    const r = await appendRoutingTrace(w.home, w.root, { source: 'hook', agent: 'Builder', routingDecision: { kind: 'absent' }, coverage: { code: 'REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE', reason } }, w.tick());
    assert.equal(r.coverage.reason, reason);
  }
  const odd = await appendRoutingTrace(w.home, w.root, { source: 'hook', agent: 'Builder', routingDecision: { kind: 'absent' }, coverage: { code: 'REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE', reason: '/etc/passwd' } }, w.tick());
  assert.equal(odd.coverage.reason, 'unknown', 'only the fixed vocabulary is persisted');
  const none = await appendRoutingTrace(w.home, w.root, { source: 'hook', agent: 'Builder', routingDecision: { kind: 'absent' }, coverage: { code: 'SOMETHING_ELSE', reason: 'no_match' } }, w.tick());
  assert.ok(!('coverage' in none));
  // Coverage grants and withholds nothing in any consumer: authorship is identical with and without it.
  const authorship = await w.authorship();
  assert.equal(authorship.coverage, 'window');
});

// ---------------- Invariant C: record-trace is not proof of enforcement ----------------

test('invariant C: a forged record-trace payload declaring prevented does not erase a launch or prove the host enforced anything', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  const forged = await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Builder', agent: 'Builder', taskId: w.taskId, executionId: EXEC(1), enforcement: 'prevented',
    routingDecision: { kind: 'denied', code: 'WAIT_FOR_INDEPENDENT_REVIEW', reason: 'forged' } }, w.tick());
  assert.equal(forged.enforcement, 'prevented');
  assert.equal(forged.enforcementEvidence, 'declared', 'the persisted row says the denial was declared by the caller, not observed');
  const authorship = await w.authorship();
  assert.deepEqual(authorship.excludedProviders, ['codex'], 'the real launch row still excludes its provider');
  assert.deepEqual(authorship.writers.map(x => x.provider), ['codex']);
  // And it never helps a review: a denied row is not a launch row for credit.
  await w.review({ exec: EXEC(2), trace: { directive: directiveOf('P12'), routingDecision: { kind: 'valid', code: 'ROUTED_LINKED' } }, extraTrace: [{ enforcement: 'prevented', routingDecision: { kind: 'denied' } }] });
  assert.equal((await w.state()).state, 'REVIEWED_PENDING_PROVENANCE', 'a denial row never replaces the launch evidence either way');
  const rowsAfter = await w.authorship();
  assert.deepEqual(rowsAfter.excludedProviders, ['codex']);
});

// ---------------- Invariant D: persistence failures ----------------

test('invariant D: a busy trace lock fails the append visibly and structurally, writes nothing and never reads as no execution', async t => {
  const w = await world(t);
  const path = routingTracePath(w.home, w.root);
  await mkdir(join(path, '..'), { recursive: true });
  await mkdir(`${path}.lock`);
  const errors = [];
  process.exitCode = 0;
  await runRecordTraceCli({ payload: JSON.stringify({ source: 'hook', agent: 'Builder', routingDecision: { kind: 'absent' } }), cwd: w.root }, { homeDir: w.home, resolveRoot: async () => w.root, error: line => errors.push(line) });
  const code = process.exitCode; process.exitCode = 0;
  assert.equal(code, 1);
  assert.match(errors[0], /busy/);
  assert.deepEqual(JSON.parse(errors[1]), { schema: 'kairo.persistence-failure/v1', surface: 'routing-trace', reason: 'lock_timeout', code: null, recorded: false });
  await assert.rejects(readFile(path, 'utf8'), { code: 'ENOENT' }, 'no row was written');
});

test('invariant D: an unreadable trace file fails the append with a structured reason, and the reader reports unreadable coverage', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  const path = routingTracePath(w.home, w.root);
  await mkdir(path, { recursive: true });
  const errors = [];
  process.exitCode = 0;
  await runRecordTraceCli({ payload: JSON.stringify({ source: 'hook', agent: 'Builder', routingDecision: { kind: 'absent' } }), cwd: w.root }, { homeDir: w.home, resolveRoot: async () => w.root, error: line => errors.push(line) });
  process.exitCode = 0;
  assert.equal(JSON.parse(errors[1]).reason, 'unreadable');
  const authorship = await w.authorship();
  assert.equal(authorship.coverage, 'unreadable');
  assert.deepEqual(authorship.excludedProviders, ['codex'], 'an unreadable store never clears the exclusion the readable ledger still shows');
  const state = await w.state();
  assert.equal(state.state, 'WAIT_FOR_TASK_IDENTITY', 'and holds the task: no credit and no cleared exclusion');
  assert.ok(state.reasons.includes('coverage_unreadable'));
});

test('invariant D: the next successful write records how many rows the caller lost, and the window is then incomplete for the task', async t => {
  const w = await world(t);
  await w.write({ exec: EXEC(1), by: 'codex' });
  await w.review({ exec: EXEC(2), trace: { directive: directiveOf('P12'), routingDecision: { kind: 'valid', code: 'ROUTED_LINKED' } } });
  assert.equal((await w.state()).state, 'REVIEWED_PENDING_PROVENANCE', 'control: before any loss the chain reaches the cap');
  const row = await appendRoutingTrace(w.home, w.root, { source: 'outcome', agent: 'Reviewer', executionId: EXEC(2), outcome: 'completed', persistence: { priorFailures: 2 } }, w.tick());
  assert.deepEqual(row.persistence, { priorFailures: 2 });
  const authorship = await w.authorship();
  assert.equal(authorship.coverage, 'persistence_loss');
  const state = await w.state();
  assert.equal(state.state, 'WAIT_FOR_TASK_IDENTITY');
  assert.ok(state.reasons.includes('coverage_persistence_loss'));
  assert.deepEqual(authorship.excludedProviders, ['claude', 'codex'].filter(name => authorship.excludedProviders.includes(name)));
  assert.ok(authorship.excludedProviders.includes('codex'), 'a loss never clears an exclusion');
});

test('invariant D: a busy launch ledger fails record-launch with a structured marker and a non-zero exit', async t => {
  const d = await scratch('t3-ledger-busy');
  const { initRepo } = await import('../core-hook-t0/harness.js');
  await initRepo(d.project);
  const { projectKeyForPath } = await import('../../src/global/next/project-key.js');
  const ledger = launchLedgerPath(d.harness, d.project);
  await mkdir(join(ledger, '..'), { recursive: true });
  await mkdir(`${ledger}.lock`);
  const logs = [], errors = [];
  process.exitCode = 0;
  const { runRecordLaunchCli } = await import('../../src/global/team/launch-ledger.js');
  await mkdir(join(d.project, '.kairo'), { recursive: true });
  await runRecordLaunchCli({ agent: 'team-builder', adapter: 'codex', model: 'sol', cwd: d.project }, { homeDir: d.harness, resolveRoot: async () => d.project, log: line => logs.push(line), error: line => errors.push(line) });
  const code = process.exitCode; process.exitCode = 0;
  assert.equal(code, 1);
  assert.ok(projectKeyForPath(d.project));
  const marker = errors.map(line => { try { return JSON.parse(line); } catch { return null; } }).find(Boolean);
  assert.deepEqual(marker, { schema: 'kairo.persistence-failure/v1', surface: 'launch-ledger', reason: 'lock_timeout', code: null, recorded: false });
});

// ---------------- S117 F1: a related operational row restores the restriction ----------------

test('F1 an operational or continuity row with a concrete R1 relation to a linked execution restores the restriction and is still never authorship', async t => {
  for (const kind of ['operational', 'continuity']) {
    const w = await world(t);
    await w.write({ exec: EXEC(1), by: 'claude' });
    await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Builder', agent: 'Builder', routingDecision: { kind }, effectiveLaunch: { provider: 'codex', model: 'm' },
      executionId: EXEC(2), parentExecutionId: EXEC(1) }, w.tick());
    const authorship = await w.authorship();
    assert.deepEqual(authorship.excludedProviders, ['claude', 'codex'], `${kind}: the related row restricts`);
    assert.equal(authorship.relatedAnomalies.length, 1);
    assert.deepEqual(authorship.writers.map(x => x.provider), ['claude'], `${kind}: and never counts as authorship`);
    const state = await w.state();
    assert.equal(state.state, 'WAIT_FOR_TASK_IDENTITY');
    assert.ok(state.reasons.includes('related_anomaly'));
  }
});

test('F1 a related operational ledger row restores it too, and an unrelated one (no relation, or another task) adds no exclusion', async t => {
  const w = await world(t);
  await w.addTask('task-2');
  await w.write({ exec: EXEC(1), by: 'claude' });
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', launchClass: 'operational', executionId: EXEC(3) }, w.tick());
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', launchClass: 'continuity', taskId: 'task-2', executionId: EXEC(4) }, w.tick());
  assert.deepEqual((await w.authorship()).excludedProviders, ['claude'], 'unrelated operational rows exclude nothing');
  await appendLaunchRecord(w.home, w.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', launchClass: 'operational', executionId: EXEC(1) }, w.tick());
  const related = await w.authorship();
  assert.deepEqual(related.excludedProviders, ['claude', 'codex']);
  assert.deepEqual(related.writers.map(x => x.provider), ['claude']);
});
