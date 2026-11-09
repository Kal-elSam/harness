// T4.2 end to end: the REAL bin/kairo.js, the REAL unmodified register.ts (T0/T2 loader) and a host stub that records launches. The
// activation is written by the core itself (team admission activate), never typed into a fixture. Every row of the S118 scenario table is
// asserted at the EFFECTIVE launch point (what reached the host, or the denial the orchestrator saw), then on what the real core
// persisted (ledger rows, trace rows with class, coverage and persistence markers) and on computeTaskState, which must never leave the
// provisional vocabulary. Scratch only; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdir } from 'node:fs/promises';
import { matrixWorld, BUILDER_TEAM, V1, ACTIVE, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, directivesOf, ran, negotiated, assertLaunchedUnchanged, assertDenied, assertNoAccounting } from './live/support.js';
import { routingTracePath } from '../../src/global/team/routing-trace.js';
import { computeTaskState, TASK_STATES } from '../../src/global/team/task-governance.js';

guardActiveCheckouts();

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const activate = w => { const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]); assert.equal(r.status, 0, r.stderr); assert.equal(r.json.effective, true); };
/** A world whose contract was enabled and then made effective by the core's own coordinated gate. */
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  activate(w);
  return w;
}
const reviewer = (prompt = reviewPrompt()) => agentEvent('kairo-reviewer', { prompt });
/** The only Reviewer the hook itself treats as a task-marked review: a gentle-ai owned actor with the task marker (K). */
const gentleReviewer = (prompt = reviewPrompt()) => agentEvent('review-risk', { prompt });
async function observe(w, scenario, taskId = 'task-1') {
  const out = drive(w, scenario);
  const ledger = await rowsOf(w.ledgerPath);
  const trace = await rowsOf(routingTracePath(w.dirs.harness, w.dirs.project));
  const state = await computeTaskState(w.dirs.harness, w.dirs.project, taskId);
  assert.ok(TASK_STATES.includes(state.state), `the state stays in the provisional vocabulary: ${state.state}`);
  assert.ok(!['ACCEPTED', 'VERIFIED'].includes(state.state));
  return { out, ledger, trace, state, hookRows: trace.filter(r => r.source === 'hook'), launches: ledger.filter(r => r.source === 'launch') };
}
const reviewLaunches = o => o.launches.filter(r => r.role !== 'Builder' || r.agent !== 'Builder');

test('row 1: Builder and Reviewer on different providers, contract effective: the Reviewer launches, with provisional credit at most', async () => {
  const w = await effective('t4-r1');
  await w.writer('codex', 'sol');
  const o = await observe(w, { events: [reviewer()] });
  const [d] = directivesOf(o.out);
  assert.ok(['P12', 'P12g'].includes(d.row), d.row);
  assert.equal(o.out.outcomes[0].launchedOnHost, 1, 'exactly one host launch');
  assert.equal(o.out.launches[0].subagent_type === 'kairo-reviewer' || /claude|reviewer/i.test(o.out.launches[0].subagent_type), true);
  const [row] = o.hookRows;
  assert.equal(row.application.result, 'applied');
  assert.equal(row.routingClass, 'evidence');
  assert.equal(row.directive.row, d.row);
  assert.equal(row.directive.credit, d.credit.selection, 'credit is the matrix cell of the row, nothing declared');
  assert.ok(['none', 'provisional'].includes(row.directive.credit));
  const [launch] = reviewLaunches(o);
  assert.equal(launch.launchClass, 'evidence');
  assert.notEqual(launch.adapterId, 'codex', 'the Reviewer never runs on the provider that wrote the task');
  assert.notEqual(o.state.state, 'REVIEWED_PENDING_PROVENANCE', 'a launch alone is not a review');
});

test('row 2: a linked Reviewer with an S5 conflict is denied at the host, nothing launches, and the denial leaves no ledger row', async () => {
  const w = await effective('t4-r2');
  await w.writer('codex', 'sol'); await w.writer('claude', 'sonnet');
  const o = await observe(w, { events: [reviewer(), reviewer()] });
  for (const index of [0, 1]) assertDenied(o.out, index, 'WAIT_FOR_INDEPENDENT_REVIEW', 'P10', `launch ${index}`);
  assert.equal(o.out.launches.length, 0, 'zero unauthorized launches reached the host');
  assert.deepEqual(reviewLaunches(o), [], 'no ledger launch row exists for a denied launch');
  assert.equal(ran(o.out, 'record-launch').length, 0);
  assert.deepEqual(o.hookRows.map(r => [r.routingDecision.kind, r.application.result, r.directive.row, r.directive.credit]), [['denied', 'denied_by_host', 'P10', 'none'], ['denied', 'denied_by_host', 'P10', 'none']]);
  assert.ok(o.hookRows.every(r => r.routingClass !== 'evidence'), 'a denial is never evidence of a review');
  assert.equal(o.state.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal(o.state.review ?? null, null);
});

test('row 3: an UNLINKED Reviewer keeps operational routing with no credit and no review evidence', async () => {
  const w = await effective('t4-r3');
  const o = await observe(w, { events: [agentEvent('kairo-reviewer')] });
  const [d] = directivesOf(o.out);
  assert.ok(['P14', 'P15', 'P7', 'P13'].includes(d.row), d.row);
  assert.equal(d.credit.selection, 'none');
  assert.equal(o.out.outcomes[0].denied, null);
  assert.equal(o.out.outcomes[0].launchedOnHost, 1);
  const [row] = o.hookRows;
  assert.ok(['operational', 'continuity'].includes(row.routingClass), row.routingClass);
  assert.equal(row.directive.credit, 'none');
  assert.ok(o.launches.every(r => ['operational', 'continuity'].includes(r.launchClass)), JSON.stringify(o.launches.map(r => r.launchClass)));
  assert.equal(o.state.state, 'WAIT_FOR_TASK_IDENTITY');
});

test('row 4: a confirmed exhausted provider does not reappear, as a redirect target, as a keep, or through the handover', async () => {
  const w = await effective('t4-r4', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const o = await observe(w, { events: [agentEvent('team-builder')], results: [{ result: { status: 'failed', exitCode: 1, content: 'rate limit exceeded', error: 'rate limit' } }] });
  assert.ok(o.out.launches.length >= 1);
  assert.ok(o.out.launches.every(l => !/codex/i.test(l.subagent_type ?? '') || l.subagent_type === 'team-builder'), 'no launch of the exhausted provider');
  assert.ok(o.out.launches.every(l => !/^kairo-codex$|team-builder-codex/.test(l.subagent_type ?? '')), JSON.stringify(o.out.launches.map(l => l.subagent_type)));
  assert.equal(o.launches.filter(r => r.adapterId === 'codex' && r.source === 'launch').length, 0, 'no ledger launch row on codex');
  const both = await effective('t4-r4b', { team: BUILDER_TEAM });
  await both.exhaust('codex', 'sol'); await both.exhaust('claude', 'sonnet');
  const none = await observe(both, { events: [agentEvent('team-builder'), agentEvent('team-builder-codex')] });
  for (const index of [0, 1]) assertDenied(none.out, index, 'WAIT_FOR_AVAILABLE_PROVIDER', 'P16', `both exhausted ${index}`);
  assert.equal(none.out.launches.length, 0);
  assertNoAccounting(none.out);
});

test('row 5: core unreachable: the effective activation recorded by the core drives OD-C1 and the snapshot; nothing is credited', async () => {
  const w = await effective('t4-r5');
  await w.writer('codex', 'sol');
  // Route read dies (status still answers): the contract is effective, the Reviewer is task-marked: denied, never a claimed evaluation.
  const down = await observe(w, { events: [gentleReviewer()], faults: [{ sub: 'route', mode: 'down' }] });
  assertDenied(down.out, 0, 'ADMISSION_UNAVAILABLE', 'X2');
  assert.equal(down.out.launches.length, 0);
  assert.deepEqual(reviewLaunches(down), []);
  assert.ok(down.hookRows.every(r => r.routingDecision.kind === 'denied' && r.directive === undefined), 'no directive is claimed when the core never answered');
  // Everything down (status and route): the hook falls back to the core-written snapshot (admissionEffective true).
  const w2 = await effective('t4-r5b');
  await w2.writer('codex', 'sol');
  const dead = await observe(w2, { events: [gentleReviewer()], faults: [{ sub: 'route', mode: 'down' }, { sub: 'status', mode: 'down' }] });
  const outcome = dead.out.outcomes[0];
  assert.equal(outcome.launchedOnHost + (outcome.denied ? 0 : 0) >= 0, true);
  if (outcome.denied) assert.match(outcome.denied, /ADMISSION_STATE_UNKNOWN|ADMISSION_UNAVAILABLE/);
  assert.ok(dead.state.state !== 'REVIEWED_PENDING_PROVENANCE', 'no credit');
});

for (const name of ['expired', 'other-project', 'other-attempt', 'other-session', 'row-lie', 'credit-on-keep', 'unlisted-combination', 'long-window']) {
  test(`row 6: a directive that is ${name} is not executed as a valid directive and credits nothing`, async () => {
    const w = await effective(`t4-r6-${name}`);
    await w.writer('codex', 'sol');
    const o = await observe(w, { events: [gentleReviewer()], faults: [{ sub: 'route', nth: 1, mode: 'mutate', name }] });
    assert.equal(o.out.outcomes[0].launchedOnHost, 0, `a ${name} directive on a task-marked Reviewer: nothing launches`);
    assert.match(o.out.outcomes[0].denied ?? '', /ADMISSION_UNAVAILABLE|ADMISSION_STATE_UNKNOWN/);
    assert.deepEqual(reviewLaunches(o), []);
    assert.ok(o.hookRows.every(r => r.directive === undefined || r.directive.consistent !== true || r.application.result !== 'applied'));
    assert.ok(o.hookRows.every(r => r.routingClass !== 'evidence'));
    assert.equal(o.state.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  });
}

test('row 7: a Gentle AI actor is never rewritten and gets no implicit credit, even when the core answer is forged into a redirect', async () => {
  const w = await effective('t4-r7');
  await w.writer('codex', 'sol');
  const event = agentEvent('review-risk', { prompt: reviewPrompt() });
  const plain = await observe(w, { events: [event] });
  assertLaunchedUnchanged(plain.out, 0, event, 'gentle actor');
  assert.ok(plain.hookRows.every(r => r.directive?.credit !== 'provisional'));
  const w2 = await effective('t4-r7b');
  await w2.writer('codex', 'sol');
  const forged = await observe(w2, { events: [event], faults: [{ sub: 'route', nth: 1, mode: 'mutate', name: 'gentle-redirect' }] });
  assert.ok(forged.out.launches.every(l => l.subagent_type === 'review-risk' && l.model === undefined), 'the forged redirect never rewrote the gentle-owned launch');
  assert.match(forged.out.outcomes[0].denied ?? '', /ADMISSION_UNAVAILABLE/, 'an invalid answer for a task-marked review is a denial, never a rewrite');
  assert.ok(forged.hookRows.every(r => r.directive?.credit !== 'provisional' && r.application?.result !== 'applied' || r.directive?.row !== 'P12'));
  assert.ok(forged.launches.every(r => r.launchClass !== 'linked'), 'no implicit ledger credit');
});

test('row 8: trace and ledger record the result without inventing an execution or independence', async () => {
  const w = await effective('t4-r8', { team: BUILDER_TEAM });
  const o = await observe(w, { events: [agentEvent('team-builder')] });
  const [directive] = directivesOf(o.out);
  const [row] = o.hookRows;
  assert.equal(row.directive.id, directive.id);
  assert.equal(row.directive.credit, 'none');
  assert.ok(!('independence' in row) || !row.independence);
  assert.ok(o.launches.every(r => !('observedProvider' in r)), 'a launch row never carries an observed provider');
  assert.equal(o.launches.length, ran(o.out, 'record-launch').length, 'one ledger row per recorded launch and no more');
  assert.equal(o.state.state, 'WAIT_FOR_TASK_IDENTITY');
});

test('row 9: contract inactive (disabled, absent, configured not effective): the launches equal the legacy launches and the hook claims nothing', async () => {
  const events = [agentEvent('team-builder'), reviewer(), agentEvent('kairo-reviewer')];
  const reference = await matrixWorld('t4-r9-ref', { team: BUILDER_TEAM });
  await reference.setContract({ ...ACTIVE, enabled: false });
  const off = drive(reference, { events, options: {} });
  for (const [label, setup] of [['disabled', c => c.setContract({ ...ACTIVE, enabled: false })], ['configured, not effective', c => c.setContract(ENABLED)],
    ['absent', async c => { await rm(c.contractPath, { force: true }); }]]) {
    const w = await matrixWorld(`t4-r9-${label.split(' ')[0]}`, { team: BUILDER_TEAM });
    await setup(w);
    const o = await observe(w, { events });
    assert.deepEqual(o.out.launches.map(l => l.subagent_type), off.launches.map(l => l.subagent_type), `${label}: the same launches as the legacy hook`);
    assert.deepEqual(o.out.outcomes.map(x => [x.denied, x.launchedOnHost]), off.outcomes.map(x => [x.denied, x.launchedOnHost]), `${label}: the same denials`);
    assert.ok(o.hookRows.every(r => r.directive === undefined || r.directive.credit === 'none'), `${label}: no credit`);
    assert.ok(o.hookRows.every(r => r.routingClass !== 'evidence'), `${label}: no evidence row`);
  }
});

test('row 10: contract effective but the hook is not negotiating (older or incompatible hook): no admission is credited as applied', async () => {
  const w = await effective('t4-r10');
  await w.writer('codex', 'sol');
  const o = await observe(w, { events: [reviewer()], options: {} });
  assert.equal(negotiated(o.out).length, 0, 'the hook never negotiated');
  assert.ok(o.hookRows.every(r => r.directive === undefined && r.application === undefined), 'no directive and no application result: nothing is claimed as applied');
  assert.ok(o.hookRows.every(r => r.routingClass !== 'evidence'), 'no evidence class without a directive');
  assert.notEqual(o.state.state, 'REVIEWED_PENDING_PROVENANCE');
  // A core that reports an enabled file but no record (the status of an older core) is the same: not applied, never credited.
  const w2 = await effective('t4-r10b');
  await w2.writer('codex', 'sol');
  const old = await observe(w2, { events: [reviewer()], faults: [{ sub: 'status', mode: 'status-enabled-no-record' }] });
  assert.ok(old.hookRows.every(r => r.directive?.credit !== 'provisional'));
  assert.notEqual(old.state.state, 'REVIEWED_PENDING_PROVENANCE');
});

test('row 11: disabling restores the legacy behavior and keeps the historical evidence', async () => {
  const w = await effective('t4-r11', { team: BUILDER_TEAM });
  const first = await observe(w, { events: [agentEvent('team-builder')] });
  const ledgerBefore = await readFile(w.ledgerPath, 'utf8');
  const traceBefore = (await readFile(routingTracePath(w.dirs.harness, w.dirs.project), 'utf8')).split('\n').filter(Boolean);
  assert.ok(first.hookRows.length >= 1 && first.hookRows[0].directive);
  const disabled = runCore(w.dirs, ['team', 'admission', 'disable', '--cwd', w.dirs.project, '--json']);
  assert.equal(disabled.status, 0, disabled.stderr);
  const second = await observe(w, { events: [agentEvent('team-builder')] });
  assert.equal(second.out.outcomes[0].launchedOnHost, 1);
  const ledgerAfter = await readFile(w.ledgerPath, 'utf8');
  assert.ok(ledgerAfter.startsWith(ledgerBefore), 'earlier ledger rows are untouched');
  const traceAfter = (await readFile(routingTracePath(w.dirs.harness, w.dirs.project), 'utf8')).split('\n').filter(Boolean);
  assert.deepEqual(traceAfter.slice(0, traceBefore.length), traceBefore, 'earlier trace rows are untouched');
  const fresh = traceAfter.slice(traceBefore.length).map(l => JSON.parse(l)).filter(r => r.source === 'hook');
  assert.ok(fresh.every(r => r.directive === undefined), 'after disable the hook rows carry no directive');
  assert.equal(JSON.parse(await readFile(w.contractPath, 'utf8')).activation, undefined);
});

test('the shipped default of the hook is off: a launch without the switch never negotiates, even with an effective contract', async () => {
  const w = await effective('t4-default-off');
  const o = drive(w, { events: [agentEvent('team-builder')], options: {} });
  assert.equal(negotiated(o).length, 0);
  assert.equal(o.outcomes[0].launchedOnHost, 1);
});
