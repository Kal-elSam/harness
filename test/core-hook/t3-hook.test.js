// T3 through the real core and the unmodified hook: the trace rows and ledger rows the hook asks for carry the directive facts,
// the class of the launch and the structured coverage, and the host launch is what it always was. Scratch only; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { matrixWorld, BUILDER_TEAM } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, ran, directivesOf, assertLaunchedUnchanged } from './live/support.js';
import { launchLedgerPath } from '../../src/global/team/launch-ledger.js';
import { routingTracePath } from '../../src/global/team/routing-trace.js';
import * as snapshotMod from '../../src/global/team/reviewer-snapshot.js';

guardActiveCheckouts();

const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const flag = (argv, name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
const launchRows = async w => (await rowsOf(launchLedgerPath(w.dirs.harness, w.dirs.project))).filter(row => row.source === 'launch');
const storedTrace = async w => rowsOf(routingTracePath(w.dirs.harness, w.dirs.project));

test('T3.1/T3.2 P14 (operational redirect): the trace is an operational row with the directive facts and the ledger row is operational', async () => {
  const w = await matrixWorld('t3h-p14', { team: BUILDER_TEAM });
  const out = drive(w, { events: [agentEvent('team-builder')] });
  const [directive] = directivesOf(out);
  assert.equal(directive.row, 'P14');
  const payload = out.traces.find(t => t.source === 'hook' && t.directive);
  assert.equal(payload.routingDecision.kind, 'operational', 'an operational directive is never recorded as a valid (governed) decision');
  assert.deepEqual([payload.directive.id, payload.directive.row, payload.directive.reasonCode, payload.directive.traceClass], [directive.id, 'P14', 'ROUTED_OPERATIONAL', 'operational']);
  assert.equal(payload.directive.protocolVersion, directive.stamps.protocolVersion);
  assert.deepEqual(payload.application, { result: 'applied', row: 'P14' });
  const [record] = ran(out, 'record-launch');
  assert.equal(flag(record, '--launch-class'), 'operational');
  assert.equal(flag(record, '--requested-provider'), 'claude', 'the provider the launch asked for');
  assert.equal(flag(record, '--selected-provider'), 'codex', 'the provider the Router selected, kept apart from the one requested');
  // What the real core persisted.
  const [row] = (await storedTrace(w)).filter(r => r.source === 'hook');
  assert.equal(row.routingDecision.kind, 'operational');
  assert.equal(row.routingClass, 'operational');
  assert.equal(row.directive.credit, 'none');
  assert.equal(row.application.result, 'applied');
  const [ledger] = await launchRows(w);
  assert.equal(ledger.launchClass, 'operational');
  assert.equal(ledger.adapterId, 'codex', 'adapterId is the launch that was attempted');
  assert.equal(ledger.requestedProvider, 'claude');
  assert.equal(ledger.selectedProvider, 'codex');
  assert.ok(!('observedProvider' in ledger));
});

test('T3.2 P15 (continuity keep): the launch is unchanged, a continuity row is written, and the directive provider is never recorded as the one that ran', async () => {
  const w = await matrixWorld('t3h-p15');
  const event = agentEvent('team-builder');
  const out = drive(w, { events: [event] });
  const [directive] = directivesOf(out);
  assert.equal(directive.row, 'P15');
  assertLaunchedUnchanged(out, 0, event);
  const [record] = ran(out, 'record-launch');
  assert.ok(record, 'a continuity launch writes a ledger row');
  assert.equal(flag(record, '--launch-class'), 'continuity');
  assert.equal(flag(record, '--adapter'), 'claude', 'the unchanged agent is the attempt');
  assert.equal(flag(record, '--selected-provider'), undefined, 'a keep selects nothing');
  const [ledger] = await launchRows(w);
  assert.equal(ledger.launchClass, 'continuity');
  assert.equal(ledger.adapterId, 'claude');
  assert.equal(ledger.requestedProvider, 'claude');
  const [row] = (await storedTrace(w)).filter(r => r.source === 'hook');
  assert.equal(row.routingDecision.kind, 'continuity');
  assert.notEqual(row.governance, 'governed');
  assert.equal(row.directive.row, 'P15');
  assert.equal(row.directive.credit, 'none');
  assert.equal(row.routingClass, 'operational');
});

test('T3.1 P12 (linked Reviewer): evidence class with the provisional matrix cell and an evidence ledger row', async () => {
  const w = await matrixWorld('t3h-p12');
  const out = drive(w, { events: [agentEvent('team-reviewer-codex', { prompt: reviewPrompt() })] });
  assert.equal(directivesOf(out)[0].row, 'P12');
  const [record] = ran(out, 'record-launch');
  assert.equal(flag(record, '--launch-class'), 'evidence');
  const [row] = (await storedTrace(w)).filter(r => r.source === 'hook');
  assert.equal(row.routingDecision.kind, 'valid');
  assert.equal(row.routingClass, 'evidence');
  assert.equal(row.directive.credit, 'provisional');
  assert.equal(row.directive.consistent, true);
  assert.deepEqual(row.directive.activation.protocolVersions, ['kairo.launch-directive/v1']);
});

test('T3.1 a denial by the host is recorded as denied_by_host with the directive facts; P12g keeps credit none', async () => {
  const w = await matrixWorld('t3h-deny');
  await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [agentEvent('review-risk', { prompt: reviewPrompt() })] });
  assert.equal(directivesOf(out)[0].row, 'P10');
  const denied = out.traces.find(t => t.routingDecision?.kind === 'denied');
  assert.deepEqual(denied.application, { result: 'denied_by_host', row: 'P10' });
  assert.equal(denied.directive.row, 'P10');
  const g = await matrixWorld('t3h-p12g');
  const outG = drive(g, { events: [agentEvent('review-risk', { prompt: reviewPrompt() })] });
  assert.equal(directivesOf(outG)[0].row, 'P12g');
  const claim = outG.traces.find(t => t.nameClaim === true);
  assert.equal(claim.directive.row, 'P12g');
  assert.equal(claim.directive.credit.independence, 'none');
  const [stored] = (await storedTrace(g)).filter(r => r.source === 'hook');
  assert.equal(stored.directive.credit, 'none', 'governed-provisional/ROUTED_LINKED with credit none');
  assert.equal(stored.governance, 'observable');
});

test('T3.4 a launch the snapshot could not cover carries the coverage as a structured field, not as a prefix of the reason', async () => {
  const w = await matrixWorld('t3h-coverage');
  await snapshotMod.refreshReviewerSnapshot(w.dirs.harness, w.dirs.project, { trigger: 'approval' });
  const file = snapshotMod.reviewerSnapshotPath(w.dirs.harness);
  const doc = JSON.parse(await readFile(file, 'utf8'));
  doc.entries[w.projectKey].roots = ['/somewhere/else'];
  await writeFile(file, JSON.stringify(doc));
  const down = [{ sub: 'route', mode: 'down' }, { sub: 'status', mode: 'down' }];
  const out = drive(w, { events: [agentEvent('team-builder', { prompt: reviewPrompt() })], faults: down });
  const trace = out.traces.find(t => t.source === 'hook');
  assert.deepEqual(trace.coverage, { code: 'REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE', reason: 'no_match' });
  assert.ok(!/REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE/.test(trace.routingDecision.reason ?? ''), 'the free-text prefix is gone');
  assert.deepEqual(trace.application, { result: 'transport', row: 'X7' });
  // L1: the snapshot never authorizes, so the native subagent is the X7 denial; the structured coverage field still says why the snapshot could not cover it.
  assert.equal(trace.routingDecision.kind, 'denied');
  assert.equal(out.launches.length, 0);
});

test('invariant D: after a trace write fails the hook reports the loss on the next row it sends', async () => {
  const w = await matrixWorld('t3h-persist', { team: BUILDER_TEAM });
  const out = drive(w, { events: [agentEvent('team-builder'), agentEvent('team-builder')], faults: [{ sub: 'record-trace', mode: 'timeout' }] });
  const hookRows = out.traces.filter(t => t.source === 'hook');
  assert.equal(hookRows.length, 2);
  assert.ok(!('persistence' in hookRows[0]), 'nothing was lost before the first write');
  assert.ok(hookRows[1].persistence.priorFailures >= 1, 'the second row says how many writes the first attempts lost');
});

// ---------------- S117 F2: a failed record-launch is counted, never hidden, never a reason to stop or to credit ----------------

for (const mode of ['crash', 'timeout']) test(`F2 record-launch ${mode}: the launch still happens, the loss is reported on the next trace row, nothing claims the ledger row exists, no credit`, async () => {
  const w = await matrixWorld(`t3h-ledger-${mode}`);
  const events = [agentEvent('team-builder'), agentEvent('team-builder')];
  const out = drive(w, { events, faults: [{ sub: 'record-launch', mode }] });
  assert.equal(out.launches.length, 2, 'a ledger failure never stops a legitimate launch');
  assert.equal(ran(out, 'record-launch').length, 2, 'the hook attempted the ledger write each time');
  const hookRows = out.traces.filter(t => t.source === 'hook');
  assert.equal(hookRows.length, 2);
  assert.ok(!('persistence' in hookRows[0]), 'nothing was known to be lost at the first row');
  assert.ok(hookRows[1].persistence.priorFailures >= 1, 'the failed ledger write is counted into the next row');
  for (const row of hookRows) {
    assert.equal(row.directive.credit.independence, 'none');
    assert.ok(!JSON.stringify(row).includes('ledgerWritten') && !JSON.stringify(row).includes('persisted'), 'no row claims the ledger row exists');
  }
  assert.ok(out.toasts.some(text => /ledger/.test(text)), `the failure is communicated: ${out.toasts}`);
});

test('F2 a successful record-launch adds no failure marker', async () => {
  const w = await matrixWorld('t3h-ledger-ok');
  const out = drive(w, { events: [agentEvent('team-builder'), agentEvent('team-builder')] });
  assert.ok(out.traces.filter(t => t.source === 'hook').every(t => !('persistence' in t)));
});
