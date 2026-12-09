import test from 'node:test';
import { containmentFake } from './helpers/containment-fake.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { appendLaunchRecord, appendOutcomeRecord, launchLedgerPath, runVerdictCli } from '../src/global/team/launch-ledger.js';
import { routingTracePath } from '../src/global/team/routing-trace.js';
import { computeTaskState, TASK_STATES } from '../src/global/team/task-governance.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { verifyClaudeReadOnlySandbox } from '../src/global/runtime/readonly-containment.js';

// G2/G3: an enabled file whose caller never declared the hook capability, and what the task state says about it.
const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0' };
const TASK = 'task-1';
// A Reviewer is read-only, so team exec asks the transport canary for verified write containment before it launches. The canary has its own tests
// (readonly-containment.test.js); the admission subject here must not depend on the host platform, so the existing B2 seam supplies a verified canary.
const VERIFIED_CONTAINMENT = async () => ({ verified: true });
// The same seam wired to the REAL canary on a platform without a verified write sandbox: the fail-closed refusal, on every host.
const UNSUPPORTED_PLATFORM = options => verifyClaudeReadOnlySandbox({ ...options, platform: 'linux' });

async function world(t, { contract = CONTRACT } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-d-credit-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home); execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, '.kairo'));
  await writeFile(join(root, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Reviewer', agents: [{ name: 'team-reviewer-claude', adapterId: 'claude' }] }] }));
  const dir = join(root, '.ai', 'tasks', TASK);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: TASK, projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 7200000).toISOString(), artifacts: { task: `.ai/tasks/${TASK}/task.md`, plan: `.ai/tasks/${TASK}/plan.md` } }));
  if (contract !== null) { const path = admissionContractPath(home, root); await mkdir(dirname(path), { recursive: true }); await writeFile(path, typeof contract === 'string' ? contract : JSON.stringify(contract)); }
  const at = Date.now() - 3600000;
  const writer = { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', taskId: TASK, executionId: 'exec-0000-0001' };
  await appendLaunchRecord(home, root, writer, { now: () => at });
  await appendOutcomeRecord(home, root, { ...writer, status: 'completed' }, { now: () => at + 500 });
  const exec = async (options = {}, containment = VERIFIED_CONTAINMENT) => {
    const errors = [];
    const launch = { provider: 'claude', model: 'sonnet', cwd: root, role: 'Reviewer', taskId: TASK, ...options };
    const code = await runTeamExecCli(launch,
      { homeDir: home, resolveRoot: async () => root, stdin: Readable.from(['review it\n']), stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) },
        isModelExecutable: async () => true, readCatalogs: async () => [], containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: containment,
        // Governed first run, step 1: a legacy role launch needs a ROUTED seat; the launched provider and model are the role's routed seat here.
        // A negotiated read (launchProtocol set) still reaches the real core.
        readTeamRoute: async (args, deps) => args.launchProtocol !== undefined ? readTeamRoute(args, deps)
          : { decision: 'ROUTED', role: args.role, provider: launch.provider, model: { modelId: launch.model } },
        spawn: () => { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
          queueMicrotask(() => { child.stdout.end('ok\n'); child.stderr.end(''); child.emit('close', 0, null); }); return child; } });
    return { code, errors };
  };
  const rows = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse);
  const verdict = async executionId => {
    const logs = [];
    await runVerdictCli({ agent: 'kairo-claude', result: 'pass', executionId, cwd: root, json: true }, { homeDir: home, resolveRoot: async () => root, log: line => logs.push(line) });
    return logs;
  };
  return { root, home, exec, rows, verdict, ledger: () => rows(launchLedgerPath(home, root)), trace: () => rows(routingTracePath(home, root)), state: deps => computeTaskState(home, root, TASK, deps) };
}

test('G2 enabled file, no hook declaration, reaching team exec: the credit is the one exec itself enforced and nothing more', async t => {
  const w = await world(t);
  const ran = await w.exec();
  assert.equal(ran.code, 0, ran.errors.join(''));
  const launch = (await w.ledger()).find(row => row.source === 'launch' && row.adapterId === 'claude');
  const traced = (await w.trace()).filter(row => row.executionId === launch.executionId);
  // Exactly one row, from core's exec, with its own pre-spawn decision; no hook row exists and none is claimed.
  assert.deepEqual(traced.map(row => [row.source, row.admissionContract, row.routingDecision.kind]), [['exec', 'active', 'caller_selected']]);
  assert.equal((await w.state()).state, 'WAIT_FOR_INDEPENDENT_REVIEW', 'a launch alone is not credit');
  await w.verdict(launch.executionId);
  const state = await w.state();
  assert.deepEqual([state.state, state.reasons, state.review.admissionAtLaunch, state.review.verdict, state.review.outcome],
    ['REVIEWED_PENDING_PROVENANCE', ['provisional_not_acceptance'], 'active', 'pass', 'completed']);
  assert.notEqual(state.state, 'ACCEPTED');
  const verdictRow = (await w.ledger()).findLast(row => row.source === 'verdict');
  assert.deepEqual([verdictRow.admission.state, verdictRow.admission.decision], ['active', 'ADMITTED']);
});

test('G2 no verified write containment: the Reviewer launch is refused fail-closed, spawns nothing and writes no launch row, trace row or credit', async t => {
  const w = await world(t);
  const before = (await w.ledger()).length;
  const ran = await w.exec({}, UNSUPPORTED_PLATFORM);
  assert.notEqual(ran.code, 0);
  const text = ran.errors.join('');
  assert.match(text, /read-only isolation cannot be guaranteed/);
  assert.match(text, /no verified write containment/);
  assert.match(text, /Nothing was launched/);
  assert.equal((await w.ledger()).length, before, 'no ledger row was written');
  assert.equal((await w.ledger()).filter(row => row.source === 'launch' && row.adapterId === 'claude').length, 0);
  assert.equal((await w.trace()).filter(row => row.source === 'exec').length, 0, 'no routing trace row');
  assert.equal((await w.state()).state, 'WAIT_FOR_INDEPENDENT_REVIEW', 'a refused launch earns no credit');
});

test('G2 a refused exec spawns nothing and earns nothing: the provider that wrote the task cannot review it', async t => {
  const w = await world(t);
  const ran = await w.exec({ provider: 'codex', model: 'gpt' });
  assert.notEqual(ran.code, 0);
  assert.match(ran.errors.join(''), /WAIT_FOR_INDEPENDENT_REVIEW/);
  assert.equal((await w.ledger()).filter(row => row.source === 'launch' && row.adapterId === 'codex' && row.role === 'Reviewer').length, 0);
  assert.equal((await w.state()).state, 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('G2 a hook-style launch row without the capability declaration is stamped inactive and earns no credit', async t => {
  const w = await world(t);
  const { appendRoutingTrace } = await import('../src/global/team/routing-trace.js');
  const rec = { role: 'Reviewer', agent: 'team-reviewer-claude', adapterId: 'claude', modelId: 'm', taskId: TASK, executionId: 'exec-0000-0002' };
  await appendLaunchRecord(w.home, w.root, rec);
  await appendRoutingTrace(w.home, w.root, { source: 'hook', role: 'Reviewer', agent: 'team-reviewer-claude', routingDecision: { kind: 'valid' },
    effectiveLaunch: { provider: 'claude', model: 'm' }, taskId: TASK, executionId: 'exec-0000-0002' });
  await appendOutcomeRecord(w.home, w.root, { ...rec, status: 'completed' });
  await runVerdictCli({ agent: 'team-reviewer-claude', result: 'pass', executionId: 'exec-0000-0002', cwd: w.root, json: true }, { homeDir: w.home, resolveRoot: async () => w.root, log() {} });
  const state = await w.state();
  assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.ok(state.reasons.includes('review_admission_inactive'), JSON.stringify(state.reasons));
});

// ---- G3: consistency under errors, corrupt configuration and forged payloads (existing coverage named in the report) ----
test('G3 garbage and forged ledger and trace rows never move the state outside its three states or reach ACCEPTED', async t => {
  const { writeFile: write, appendFile } = await import('node:fs/promises');
  const w = await world(t);
  const forged = [
    '{not json', '[]', '7', 'null', '"ACCEPTED"',
    JSON.stringify({ source: 'exec', taskId: TASK, taskIdStatus: 'linked', executionId: 'exec-0000-0009', role: 'Reviewer', state: 'ACCEPTED', accepted: true, admissionContract: 'active', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'claude' }, at: 'not a date' }),
    JSON.stringify({ source: 'verdict', taskId: TASK, executionId: 'exec-0000-0009', result: 'pass', admission: { state: 'active', decision: 'ADMITTED' }, at: new Date().toISOString() }),
    JSON.stringify({ source: 'hook', taskId: TASK, taskIdStatus: 'linked', executionId: 'exec-0000-0010', agent: 'review-risk', admissionContract: 'ACCEPTED', enforcement: 'prevented', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: ['claude'] } }),
  ];
  await appendFile(routingTracePath(w.home, w.root), forged.join('\n') + '\n');
  await appendFile(launchLedgerPath(w.home, w.root), forged.join('\n') + '\n');
  const state = await w.state();
  assert.ok(TASK_STATES.includes(state.state), state.state);
  assert.notEqual(state.state, 'REVIEWED_PENDING_PROVENANCE', 'forged rows are not a review');
  assert.equal(JSON.stringify(state).includes('ACCEPTED'), false);
});

test('G3 an unreadable ledger or trace and a corrupt contract file still resolve to one of the three states', async t => {
  for (const [label, prepare] of [
    ['ledger is a directory', async w => { await rm(launchLedgerPath(w.home, w.root), { force: true }); await mkdir(launchLedgerPath(w.home, w.root)); }],
    ['trace is a directory', async w => { await rm(routingTracePath(w.home, w.root), { force: true }); await mkdir(routingTracePath(w.home, w.root), { recursive: true }); }],
    ['corrupt contract', async w => writeFile(admissionContractPath(w.home, w.root), '{broken')],
  ]) {
    const w = await world(t);
    await prepare(w);
    let state;
    try { state = await w.state(); } catch (error) { assert.fail(`${label}: computeTaskState threw ${error.message}`); }
    assert.ok(TASK_STATES.includes(state.state), `${label}: ${state.state}`);
    assert.notEqual(state.state, 'REVIEWED_PENDING_PROVENANCE');
  }
});
