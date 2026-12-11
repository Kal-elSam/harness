// MA30-A P12u on the internal paths (L58 follow-up): the wrapper agent that the hook redirects a review to runs `kairo team exec`, which decides
// the launch again with its own facts. These tests run the real core, the real hook and the real exec code over scratch state; the child
// process is a stub, so no model runs.
import test from 'node:test';
import { containmentFake } from '../helpers/containment-fake.mjs';
import { handedExec } from './handover.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { matrixWorld, SOL } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, directivesOf, handedTask } from './live/support.js';
import { readProjectStrategy, writeProjectStrategy } from '../../src/global/team/project-strategy-store.js';
import { routingTracePath, traceRowDeclaresCredit } from '../../src/global/team/routing-trace.js';
import { readTeamRoute } from '../../src/global/team/routing-input-cache.js';
import { computeTaskState } from '../../src/global/team/task-governance.js';
import { mkdtempSync as hermeticMkdtemp, rmSync as hermeticRm } from "node:fs";
import { tmpdir as hermeticTmpdir } from "node:os";
import { join as hermeticJoin } from "node:path";
// Hermetic: the Codex adapter reads the project trust state from CODEX_HOME (finding 10), so every launch in this file,
// in process or in a child that inherits the environment, sees an empty temporary Codex home, never the user's.
const hermeticCodexHome = hermeticMkdtemp(hermeticJoin(hermeticTmpdir(), "kairo-test-codex-home-"));
process.env.CODEX_HOME = hermeticCodexHome;
process.on("exit", () => hermeticRm(hermeticCodexHome, { recursive: true, force: true }));

guardActiveCheckouts();

const { runTeamExecCli } = await import(new URL('../../src/global/team/team-exec.js', import.meta.url).href);
const { verifyClaudeReadOnlySandbox } = await import(new URL('../../src/global/runtime/readonly-containment.js', import.meta.url).href);

const QL = { adapterId: 'codex', modelId: 'ql-unscored', displayName: 'ql-unscored', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
const ROLE = 'Quality Lead';
const ack = (changes = {}) => ({ capabilityAcknowledged: true, acknowledgedModel: { role: ROLE, adapterId: 'codex', modelId: 'ql-unscored', ...changes } });
const TASK = 'Review it.\nKairo-Task-Id: task-1\n';

async function seatWorld(label, { seat = {}, cache = {} } = {}) {
  const w = await matrixWorld(label, { team: [[ROLE, QL]], pools: { [ROLE]: [QL] } });
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, assignmentSource: 'override', overrideEvidence: ack(), ...seat })) });
  await w.writeCache({ models: [QL], roles: { [ROLE]: { pool: [QL] } }, ...cache });
  return w;
}
const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));

// A Reviewer is read-only, so team exec asks the transport canary for verified write containment before it launches. The canary has its own tests
// (readonly-containment.test.js); the subject of these tests must not depend on the host platform, so the existing B2 seam supplies a verified canary.
const VERIFIED_CONTAINMENT = async () => ({ verified: true });
// The same seam wired to the REAL canary on a platform without a verified write sandbox: the fail-closed refusal, on every host.
const UNSUPPORTED_PLATFORM = options => verifyClaudeReadOnlySandbox({ ...options, platform: 'linux' });

/** The wrapper's invocation: provider and model from the redirect, the delegated role, the task text with its markers, no record (the hook owns the ledger). */
function exec(w, { task = TASK, noRecord = true, role = ROLE, provider = 'codex', model = 'ql-unscored', answers = [], containment = VERIFIED_CONTAINMENT, taskSha256, effort } = {}) {
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH, CODEX_HOME: hermeticCodexHome }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */ containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: containment, stdin: [Buffer.from(task)],
    stderr: { write: chunk => { err.push(String(chunk)); } }, stdout: { write() {} },
    readTeamRoute: async args => { const answer = await readTeamRoute(args); answers.push({ args, answer }); return answer; },
    spawn: (command, args) => {
      spawns.push({ command, args });
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); });
      return child;
    } };
  // A plain call (no hand-over digest) is a governed launch the hook hands over: the core decides the attempt, then exec runs it by digest.
  const options = { provider, model, role, cwd: w.dirs.project, noRecord, ...(taskSha256 ? { taskSha256 } : {}), ...(effort ? { effort } : {}) };
  const launch = taskSha256 ? runTeamExecCli(options, deps) : handedExec(options, deps);
  return launch.then(code => ({ code, spawns, err: err.join(''), answers }));
}
// S10 (R1, R3): what the wrapper hands to team exec for a redirected launch is the hand-over file the prompt names and its digest; the prompt itself carries no task.
const handedOver = launched => ({ task: handedTask(launched), taskSha256: /^kairo-task-sha256: ([0-9a-f]{64})$/m.exec(launched.prompt)[1], effort: /^kairo-effort: (\S+)$/m.exec(launched.prompt)?.[1] });
const tracesOf = w => rowsOf(routingTracePath(w.dirs.harness, w.dirs.project));
const launchesOf = async w => (await rowsOf(w.ledgerPath)).filter(row => row.source === 'launch');

test('the fact: the wrapper\'s team exec asks the core with the hook\'s attempt id (S11: the attempt is the decision, exec does not decide it afresh)', async () => {
  const w = await seatWorld('ex-fact');
  await w.writer('claude', 'sonnet');
  const r = await exec(w);
  assert.equal(r.answers.length, 1, 'exec asked the core');
  const facts = JSON.parse(r.answers[0].args.launchFacts);
  assert.equal(typeof facts.attemptId, 'string', 'the decision is bound to the hook\'s attempt (S11); a fresh decision without an attempt is refused');
  assert.deepEqual(facts.task, { id: 'task-1' });
  assert.equal(facts.role, ROLE);
});

test('M1: exec declares the row: the acknowledged manual review seat on a linked task runs through team exec instead of being refused with P9', async () => {
  const w = await seatWorld('ex-m1');
  await w.writer('claude', 'sonnet');
  const r = await exec(w);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.spawns.length, 1);
  assert.match(r.spawns[0].command, /codex/);
  assert.equal(r.answers[0].answer.row, 'P12u');
  assert.deepEqual(r.answers[0].answer.credit, { selection: 'none', independence: 'none' });
});

test('M2: the exec rows of a P12u execution are operational, carry the row, the reason, override and unverified, and no credit; the task keeps waiting for a review', async () => {
  const w = await seatWorld('ex-m2');
  await w.writer('claude', 'sonnet');
  const r = await exec(w, { noRecord: false });
  assert.equal(r.code, 0, r.err);
  const rows = (await tracesOf(w)).filter(row => row.source === 'exec');
  assert.ok(rows.length >= 1);
  for (const row of rows) {
    assert.equal(row.routingClass, 'operational', JSON.stringify(row));
    assert.equal(row.routingDecision.kind, 'operational');
    assert.equal(row.directive.row, 'P12u');
    assert.equal(row.directive.reasonCode, 'ROUTED_UNVERIFIED_OVERRIDE');
    assert.equal(row.directive.credit, 'none');
    assert.equal(row.override, true);
    assert.equal(row.capabilityUsed, 'unverified');
    assert.equal(traceRowDeclaresCredit(row), false);
  }
  const reviewLaunch = (await launchesOf(w)).filter(row => row.modelId === 'ql-unscored');
  assert.equal(reviewLaunch.length, 1);
  assert.equal(reviewLaunch[0].launchClass, 'operational');
  assert.equal(reviewLaunch[0].override, true, 'F3: the ledger launch row carries the markers');
  assert.equal(reviewLaunch[0].capabilityUsed, 'unverified');
  const task = await computeTaskState(w.dirs.harness, w.dirs.project, 'task-1');
  assert.equal(task.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.deepEqual(task.reasons, ['no_review']);
});

test('M3: the hook admits a P12u launch redirected to the wrapper and the wrapper\'s team exec runs it: one coherent set of rows, one execution id, no credit, no second launch', async () => {
  const w = await seatWorld('ex-m3');
  await w.registerAgents('kairo-quality-lead'); // the launch is expected, so its native agent is registered through the host's discovery
  await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [agentEvent('kairo-quality-lead', { prompt: TASK })] });
  assert.equal(directivesOf(out)[0].row, 'P12u');
  assert.equal(out.launches[0].subagent_type, 'kairo-codex');
  // What the wrapper hands to team exec: the hand-over bytes the prompt names, with their digest.
  const { task, taskSha256, effort } = handedOver(out.launches[0]);
  const executionId = /Kairo-Execution-Id: ([A-Za-z0-9-]+)/.exec(task)[1];
  const r = await exec(w, { task, taskSha256, effort });
  assert.equal(r.code, 0, r.err);
  // S11: the hand-over's P12u attempt is the decision; exec runs it without asking the core again.
  assert.equal(r.answers.length, 0, 'exec does not ask the core again');
  const traces = (await tracesOf(w)).filter(row => row.executionId === executionId);
  const sources = new Set(traces.map(row => row.source));
  assert.ok(sources.has('hook') && sources.has('exec'), `rows from both sides share the execution id: ${[...sources]}`);
  for (const row of traces) {
    assert.equal(row.routingClass, 'operational', `${row.source}: ${JSON.stringify(row)}`);
    assert.equal(row.directive?.row, 'P12u');
    assert.equal(row.override, true);
    assert.equal(row.capabilityUsed, 'unverified');
    assert.equal(traceRowDeclaresCredit(row), false);
  }
  const reviewLaunches = (await launchesOf(w)).filter(row => row.modelId === 'ql-unscored');
  assert.equal(reviewLaunches.length, 1, 'the hook wrote the one launch row; the wrapper (--no-record) added none');
  assert.equal(reviewLaunches[0].executionId, executionId);
  assert.equal(reviewLaunches[0].launchClass, 'operational');
  assert.equal(reviewLaunches[0].override, true, 'F3: the hook\'s ledger launch row carries the markers');
  assert.equal(reviewLaunches[0].capabilityUsed, 'unverified');
  const state = await computeTaskState(w.dirs.harness, w.dirs.project, 'task-1');
  assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.deepEqual(state.reasons, ['no_review']);
});

// ---- M4: every other gate still applies on the exec path ----------------------------------------------------------------------------
const refused = async (w, expectRow, expectReason) => {
  const r = await exec(w);
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0, 'nothing runs');
  assert.match(r.err, new RegExp(`\\(${expectReason}, ${expectRow}\\)`), r.err);
  return r;
};
test('M4: the seat provider wrote for the task: P10 on the exec path', async () => {
  const w = await seatWorld('ex-m4-indep');
  await w.writer('codex', 'sol');
  await refused(w, 'P10', 'WAIT_FOR_INDEPENDENT_REVIEW');
});
test('M4: the seat provider is exhausted: P11 on the exec path', async () => {
  const w = await seatWorld('ex-m4-exh');
  await w.writer('claude', 'sonnet');
  await w.exhaust('codex', 'ql-unscored');
  await refused(w, 'P11', 'WAIT_FOR_AVAILABLE_PROVIDER');
});
test('M4: access to the provider is lost: P9 without the capability reason', async () => {
  const w = await seatWorld('ex-m4-access', { cache: { eligibility: { codex: { ok: false, reason: 'not installed' }, claude: { ok: true } } } });
  await w.writer('claude', 'sonnet');
  const r = await refused(w, 'P9', 'ELIGIBILITY_FAILURE');
  assert.equal(r.answers[0].answer.qualification.reason, undefined);
});
for (const [name, evidence] of [['another role', ack({ role: 'Technical Lead' })], ['another provider', ack({ adapterId: 'claude' })], ['another model', ack({ modelId: 'other' })], ['missing', null]]) {
  test(`M4: the acknowledgement is for ${name}: P9 on the exec path, never P12u`, async () => {
    const w = await seatWorld('ex-m4-ack', { seat: { overrideEvidence: evidence } });
    await w.writer('claude', 'sonnet');
    const r = await refused(w, 'P9', 'ELIGIBILITY_FAILURE');
    assert.notEqual(r.answers[0].answer.row, 'P12u');
  });
}

// ---- fail-closed on a platform without verified write containment ---------------------------------------------------------------------
test('a Reviewer exec on claude with no verified write containment is refused: nothing spawned, no launch row, no trace row', async () => {
  const w = await matrixWorld('ex-reg-nocontain'); await w.writer('codex', 'sol');
  const answers = [];
  const r = await exec(w, { role: 'Reviewer', provider: 'claude', model: 'sonnet', task: TASK, noRecord: false, answers, containment: UNSUPPORTED_PLATFORM });
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0, 'nothing was spawned');
  assert.match(r.err, /read-only isolation cannot be guaranteed/);
  assert.match(r.err, /no verified write containment/);
  assert.match(r.err, /Nothing was launched/);
  assert.equal((await launchesOf(w)).filter(l => l.agent === 'kairo-claude').length, 0, 'no launch row');
  assert.equal((await tracesOf(w)).filter(t => t.source === 'exec').length, 0, 'no routing trace row');
});

// ---- M2 regression: the exec rows of every other directive keep their shape ------------------------------------------------------------
test('M2 regression: exec rows for P12, P14 and P15 carry no class, no directive block and no override, as before', async () => {
  const cases = [
    ['P12', await (async () => { const w = await matrixWorld('ex-reg-p12'); await w.writer('codex', 'sol'); return { w, role: 'Reviewer', provider: 'claude', model: 'sonnet', task: TASK }; })()],
    ['P14', { w: await matrixWorld('ex-reg-p14', { team: [['Builder', SOL]] }), role: 'Builder', provider: 'codex', model: 'sol', task: 'Build it.\n' }],
    ['P15', { w: await matrixWorld('ex-reg-p15'), role: 'Builder', provider: 'codex', model: 'sol', task: 'Build it.\n' }],
  ];
  for (const [row, c] of cases) {
    const answers = [];
    const r = await exec(c.w, { role: c.role, provider: c.provider, model: c.model, task: c.task, noRecord: false, answers });
    assert.equal(r.code, 0, `${row}: ${r.err}`);
    assert.equal(answers[0].answer.row, row);
    const trace = (await tracesOf(c.w)).filter(t => t.source === 'exec');
    assert.ok(trace.length >= 1);
    for (const t of trace) {
      assert.equal(t.routingDecision.kind, 'caller_selected', row);
      assert.equal(t.directive, undefined, row);
      assert.equal(t.override, false, row);
      assert.equal(t.capabilityUsed, 'unknown', row);
    }
    const launch = (await launchesOf(c.w)).filter(l => l.agent === `kairo-${c.provider}`);
    assert.equal(launch.length, 1, row);
    assert.equal(launch[0].launchClass, undefined, `${row}: the ledger row is written without a class, as before`);
  }
});

// ---- F3 and F4: the markers are fixed at admission and written by the core into the ledger and the trace ----------------------------------
import { appendRoutingTrace } from '../../src/global/team/routing-trace.js';
import { appendOutcomeRecord } from '../../src/global/team/launch-ledger.js';
import { renderWrapperAgent } from '../../src/global/hosts/claude-code.js';
import { mkdtemp, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const setSeat = async (w, changes) => {
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, ...changes })) });
};
/** An outcome row of the hook for a launch it traced, built from that launch's persisted row. */
const outcomeInput = (row, { withDirective }) => ({ source: 'outcome', agent: row.agent, role: row.role, taskId: 'task-1', executionId: row.executionId, selectedProvider: row.selectedProvider, selectedModel: row.selectedModel,
  routingDecision: { kind: row.routingDecision.kind }, effectiveLaunch: row.effectiveLaunch, outcome: 'completed', ...(withDirective ? { directive: row.directive } : {}) });
const hookLaunchRow = async w => (await tracesOf(w)).find(row => row.source === 'hook' && row.executionId);

test('F4: a P12u launch keeps its markers on its outcome rows when the seat is reassigned while the worker runs (trace with and without the directive, and ledger)', async () => {
  const w = await seatWorld('ex-f4');
  await w.registerAgents('kairo-quality-lead'); // the launch is expected, so its native agent is registered through the host's discovery
  await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [agentEvent('kairo-quality-lead', { prompt: TASK })] });
  assert.equal(directivesOf(out)[0].row, 'P12u');
  const launch = await hookLaunchRow(w);
  assert.equal(launch.override, true);
  await setSeat(w, { assignmentSource: 'recommended', overrideEvidence: null });
  for (const withDirective of [true, false]) {
    const row = await appendRoutingTrace(w.dirs.harness, w.dirs.project, outcomeInput(launch, { withDirective }));
    assert.equal(row.override, true, `trace outcome ${withDirective ? 'with' : 'without'} the directive block`);
    assert.equal(row.capabilityUsed, 'unverified');
  }
  const outcome = await appendOutcomeRecord(w.dirs.harness, w.dirs.project, { role: ROLE, agent: 'kairo-codex', adapterId: 'codex', modelId: 'ql-unscored', taskId: 'task-1', executionId: launch.executionId, status: 'completed' });
  assert.equal(outcome.override, true, 'ledger outcome row');
  assert.equal(outcome.capabilityUsed, 'unverified');
});

test('F4 inverse: a launch admitted through a verified seat does not gain the markers when the seat later becomes a manual one', async () => {
  const w = await matrixWorld('ex-f4-inverse');
  await w.writer('codex', 'sol');
  const out = drive(w, { events: [agentEvent('team-reviewer-codex', { prompt: TASK })] });
  assert.equal(directivesOf(out)[0].row, 'P12');
  const launch = await hookLaunchRow(w);
  assert.notEqual(launch.override, true);
  await setSeat(w, { assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Reviewer', adapterId: 'claude', modelId: 'sonnet' } } });
  for (const withDirective of [true, false]) {
    const row = await appendRoutingTrace(w.dirs.harness, w.dirs.project, outcomeInput(launch, { withDirective }));
    assert.notEqual(row.override, true, `trace outcome ${withDirective ? 'with' : 'without'} the directive block`);
    assert.equal(row.capabilityUsed, 'unknown');
  }
  const outcome = await appendOutcomeRecord(w.dirs.harness, w.dirs.project, { role: 'Reviewer', agent: 'kairo-claude', adapterId: 'claude', modelId: 'sonnet', taskId: 'task-1', executionId: launch.executionId, status: 'completed' });
  assert.equal(outcome.override, undefined);
  assert.equal(outcome.capabilityUsed, undefined);
});

// ---- F6: the role the generated wrapper really forwards, and a state change between the hook's decision and exec's ------------------------
/** Runs the rendered wrapper (launch block, then the separate poll block on the path the launch printed) with a stub `kairo` that records its argv and stdin; returns the argv exec would receive. */
async function wrapperArgv({ role, provider = 'codex', model = 'ql-unscored', task, sha }) {
  const dir = await mkdtemp(join(tmpdir(), 'kairo-wrapper-'));
  const content = renderWrapperAgent(provider).content;
  const [block, pollBlock] = [...content.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(match => match[1]);
  const stub = join(dir, 'kairo');
  await writeFile(stub, '#!/bin/sh\nprintf "%s\\n" "$@" > "$KAIRO_ARGV_OUT"\ncat > "$KAIRO_STDIN_OUT"\n');
  await chmod(stub, 0o755);
  await writeFile(join(dir, 'task.txt'), task);
  const env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, TMPDIR: dir, provider, model, task_file: join(dir, 'task.txt'), out: join(dir, 'out'), KAIRO_ARGV_OUT: join(dir, 'argv'), KAIRO_STDIN_OUT: join(dir, 'stdin'), ...(role ? { role } : {}), ...(sha ? { sha } : {}) };
  const launched = spawnSync('sh', ['-c', block], { env, encoding: 'utf8', timeout: 20000 });
  const answerPath = /^kairo-running: out=(.+)$/m.exec(launched.stdout)?.[1];
  assert.ok(answerPath, `the launch block prints where the attempt writes its answer: ${launched.stdout}${launched.stderr}`);
  // The launch detaches the attempt (S7); the poll block waits for its status file, so the stub has run when it returns.
  const polled = spawnSync('sh', ['-c', pollBlock], { env: { PATH: env.PATH, HOME: dir, out: answerPath }, encoding: 'utf8', timeout: 20000 });
  assert.equal(polled.status, 0, polled.stderr);
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n').filter(Boolean);
  return argv;
}

test('F6: the argv the generated wrapper builds for the hook\'s redirect is what exec runs with: provider, model and the forwarded role', async () => {
  const w = await seatWorld('ex-f6');
  await w.registerAgents('kairo-quality-lead'); // the launch is expected, so its native agent is registered through the host's discovery
  await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [agentEvent('kairo-quality-lead', { prompt: TASK })] });
  assert.equal(directivesOf(out)[0].row, 'P12u');
  const { task, taskSha256, effort } = handedOver(out.launches[0]);
  const model = /^kairo-model: (\S+)/m.exec(out.launches[0].prompt)[1];
  const argv = await wrapperArgv({ role: ROLE, model, task, sha: taskSha256 });
  assert.deepEqual(argv.slice(0, 2), ['team', 'exec']);
  const flag = name => argv[argv.indexOf(name) + 1];
  assert.equal(flag('--provider'), 'codex');
  assert.equal(flag('--model'), 'ql-unscored');
  assert.equal(flag('--role'), ROLE);
  assert.ok(argv.includes('--no-record'));
  assert.equal(flag('--task-sha256'), taskSha256, 'the wrapper passes the digest of the hand-over');
  const r = await exec(w, { task, taskSha256: flag('--task-sha256'), effort, role: flag('--role'), provider: flag('--provider'), model: flag('--model') });
  assert.equal(r.code, 0, r.err);
  // S11: the hand-over's attempt is the decision; exec validates it and does not select again.
  assert.equal(r.answers.length, 0, 'exec does not ask the core again');
  assert.equal(r.spawns.length, 1);
});

for (const [name, change, row, reason] of [
  ['the seat provider becomes exhausted', w => w.exhaust('codex', 'ql-unscored'), 'P11', 'WAIT_FOR_AVAILABLE_PROVIDER'],
  ['the acknowledgement is reset', w => setSeat(w, { overrideEvidence: null }), 'P9', 'ELIGIBILITY_FAILURE'],
]) {
  test(`F6: state changes between the hook's decision and exec's (${name}): exec refuses with ${row}, nothing runs, and only the hook's rows exist`, async () => {
    const w = await seatWorld('ex-f6-change');
    await w.registerAgents('kairo-quality-lead'); // the launch is expected, so its native agent is registered through the host's discovery
    await w.writer('claude', 'sonnet');
    const out = drive(w, { events: [agentEvent('kairo-quality-lead', { prompt: TASK })] });
    assert.equal(directivesOf(out)[0].row, 'P12u');
    const { task, taskSha256, effort } = handedOver(out.launches[0]);
    const executionId = /Kairo-Execution-Id: ([A-Za-z0-9-]+)/.exec(task)[1];
    await change(w);
    const before = { ledger: (await rowsOf(w.ledgerPath)).length, traces: (await tracesOf(w)).length };
    const r = await exec(w, { task, taskSha256, effort });
    assert.notEqual(r.code, 0);
    assert.equal(r.spawns.length, 0, 'it must not run');
    assert.match(r.err, new RegExp(`\\(${reason}, ${row}\\)`), r.err);
    assert.equal(r.answers.length, 0, 'exec refuses the attempt it was handed; it does not select again');
    const ledger = await rowsOf(w.ledgerPath);
    assert.equal(ledger.length, before.ledger, 'exec wrote no ledger row');
    assert.equal(ledger.filter(row => row.source === 'launch' && row.modelId === 'ql-unscored').length, 1, 'the hook\'s one launch row');
    const traces = await tracesOf(w);
    for (const t of traces.filter(t => t.executionId === executionId && t.source !== 'exec')) assert.equal(traceRowDeclaresCredit(t), false);
    assert.ok(!traces.some(t => t.executionId === executionId && t.source === 'exec' && t.routingDecision?.kind !== 'denied'), 'exec added no launch row of its own');
  });
}
