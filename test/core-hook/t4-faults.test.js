// T4.2 transport, persistence and activation-state faults, end to end over the real core and the unmodified hook. Each case asserts the
// effective launch (host launches and denials), what the real core persisted, and the task state. Scratch only; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import { matrixWorld, BUILDER_TEAM, V1, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, ran, assertDenied } from './live/support.js';
import { routingTracePath } from '../../src/global/team/routing-trace.js';
import { computeTaskState, TASK_STATES } from '../../src/global/team/task-governance.js';

guardActiveCheckouts();

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}
const negotiatedAnswers = out => out.runs.filter(argv => argv[2] === 'route' && argv.includes('--launch-protocol')).length;
const gentleReviewer = () => agentEvent('review-risk', { prompt: reviewPrompt() });
const traceOf = w => rowsOf(routingTracePath(w.dirs.harness, w.dirs.project));
const stateOf = async w => { const s = await computeTaskState(w.dirs.harness, w.dirs.project, 'task-1'); assert.ok(TASK_STATES.includes(s.state)); assert.notEqual(s.state, 'REVIEWED_PENDING_PROVENANCE'); return s; };

const TRANSPORT = [
  ['timeout', { sub: 'route', nth: 1, mode: 'timeout' }],
  ['crash', { sub: 'route', nth: 1, mode: 'crash' }],
  ['malformed (truncated)', { sub: 'route', nth: 1, mode: 'raw', name: 'truncate' }],
  ['malformed (garbage)', { sub: 'route', nth: 1, mode: 'raw', name: 'garbage' }],
  ['empty', { sub: 'route', nth: 1, mode: 'raw', name: 'empty' }],
  ['old core (protocol_unsupported envelope)', { sub: 'route', nth: 1, mode: 'raw', name: 'unsupported-envelope' }],
];
for (const [label, fault] of TRANSPORT) {
  test(`transport ${label}: a task-marked Reviewer is denied (X2) before any host launch; a native Builder is denied (X7), also on an older core; a wrapper launches legacy there; none earns credit`, async () => {
    const w = await effective(`t4-tr-${label.split(' ')[0]}`);
    await w.writer('codex', 'sol');
    const reviewerRun = drive(w, { events: [gentleReviewer()], faults: [fault] });
    if (label.startsWith('old core')) {
      // H3: an explicit protocol_unsupported envelope is older-core compatibility: the legacy launch, with no credit.
      assert.equal(reviewerRun.outcomes[0].launchedOnHost, 1, 'legacy launch');
    } else {
      assertDenied(reviewerRun, 0, 'ADMISSION_UNAVAILABLE', 'X2', label);
      assert.equal(reviewerRun.launches.length, 0, 'nothing reached the host');
    }
    const rows = (await traceOf(w)).filter(r => r.source === 'hook');
    assert.ok(rows.every(r => r.directive === undefined || r.directive.credit === 'none'), 'no credit from a failed channel');
    assert.ok(rows.every(r => r.routingClass !== 'evidence'), 'a failed channel is never evidence');
    await stateOf(w);
    const b = await effective(`t4-trb-${label.split(' ')[0]}`, { team: BUILDER_TEAM });
    const builderRun = drive(b, { events: [agentEvent('team-builder')], faults: [fault] });
    // L1 and L7 (F2): a native Builder with no valid directive fails closed (X7), also against an older core (no legacy route for it); no ledger row claims a launch the core never decided.
    assertDenied(builderRun, 0, 'CONTAINMENT_UNVERIFIED', 'X7', label);
    assert.equal(builderRun.launches.length, 0, 'nothing reached the host');
    assert.equal(ran(builderRun, 'record-launch').length, 0, 'no ledger row claims a launch the core never decided');
    if (label.startsWith('old core')) {
      // A kairo-* wrapper keeps the older-core legacy hook behavior: the legacy route decides the launch.
      await b.registerAgents('kairo-claude');
      const wrapperRun = drive(b, { events: [agentEvent('kairo-claude')], faults: [fault] });
      assert.equal(wrapperRun.outcomes[0].launchedOnHost, 1);
      assert.equal(negotiatedAnswers(wrapperRun), 1, 'an older core is the legacy hook behavior for a wrapper (the legacy route decides the launch)');
    }
    await stateOf(b);
  });
}

test('persistence: a busy trace lock fails the write visibly, the launch proceeds, and the next successful row reports the loss', async () => {
  const w = await effective('t4-p-lock', { team: BUILDER_TEAM });
  const lock = `${routingTracePath(w.dirs.harness, w.dirs.project)}.lock`;
  await mkdir(lock, { recursive: true });
  const out = drive(w, { events: [agentEvent('team-builder'), { op: 'rm', path: lock }, agentEvent('team-builder')] });
  const launches = out.outcomes.filter(o => !o.op);
  assert.deepEqual(launches.map(o => o.launchedOnHost), [1, 1], 'both launches reached the host: persistence never blocks a launch');
  const hookRows = (await traceOf(w)).filter(r => r.source === 'hook');
  assert.equal(hookRows.length, 1, 'the first row was lost and is not claimed');
  assert.ok(hookRows[0].persistence?.priorFailures >= 1, 'the later row reports the rows the caller lost');
  assert.ok(out.toasts.length >= 1, 'the loss was shown');
  await stateOf(w);
});

test('persistence: an unwritable trace file (EACCES) is the same visible loss; the launch is unchanged', async t => {
  if (process.getuid?.() === 0) return t.skip('root ignores file modes');
  const w = await effective('t4-p-eacces', { team: BUILDER_TEAM });
  const path = routingTracePath(w.dirs.harness, w.dirs.project);
  await mkdir(new URL('.', `file://${path}`).pathname, { recursive: true });
  await writeFile(path, '', { mode: 0o444 }); await chmod(path, 0o444);
  const out = drive(w, { events: [agentEvent('team-builder')] });
  assert.equal(out.outcomes[0].launchedOnHost, 1);
  assert.deepEqual((await traceOf(w)).filter(r => r.source === 'hook'), []);
  assert.ok(out.toasts.length >= 1);
  await chmod(path, 0o644);
  await stateOf(w);
});

test('persistence: a ledger that cannot be written never blocks the launch and never leaves a row claiming it', async () => {
  const w = await effective('t4-p-ledger', { team: BUILDER_TEAM });
  await w.breakLedger();
  const out = drive(w, { events: [agentEvent('team-builder')] });
  assert.equal(out.outcomes[0].launchedOnHost, 1);
  assert.deepEqual(out.launches.map(l => l.subagent_type).length, 1);
  const s = await computeTaskState(w.dirs.harness, w.dirs.project, 'task-1').catch(error => ({ state: 'WAIT_FOR_TASK_IDENTITY', error }));
  assert.ok(TASK_STATES.includes(s.state) && s.state !== 'REVIEWED_PENDING_PROVENANCE');
});

test('activation states: inactive, configured not effective, effective, and disabled with history kept', async () => {
  const w = await matrixWorld('t4-states', { team: BUILDER_TEAM });
  const status = () => runCore(w.dirs, ['team', 'admission', 'status', '--cwd', w.dirs.project, '--json', '--launch-protocol', V1]).json;
  assert.deepEqual([status().state, status().effective], ['active', true], 'matrixWorld starts from the fixture record, used here only as the baseline');
  await w.setContract({ ...ENABLED, enabled: false });
  assert.deepEqual([status().state, status().effective], ['inactive', false]);
  await w.setContract(ENABLED);
  assert.deepEqual([status().state, status().effective], ['active', false], 'configured, not effective');
  const act = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(act.status, 0);
  assert.deepEqual([status().state, status().effective], ['active', true]);
  const first = drive(w, { events: [agentEvent('team-builder')] });
  const before = await traceOf(w);
  assert.ok(before.some(r => r.directive));
  runCore(w.dirs, ['team', 'admission', 'disable', '--cwd', w.dirs.project, '--json']);
  assert.deepEqual([status().state, status().effective], ['inactive', false]);
  assert.deepEqual((await traceOf(w)).slice(0, before.length), before, 'history kept after disable');
  assert.equal(first.outcomes[0].launchedOnHost, 1);
});
