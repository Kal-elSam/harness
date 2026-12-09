// MA31 (L55 section D, L54 row B3k): with a governance contract verified as active and a task that requires governance, an agent
// with no authorized route is denied with an identifiable reason instead of launching silently outside governance. Without active
// governance the host launch is unchanged and earns no governance credit. Everything here runs the real core and the real hook.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { matrixWorld } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, negotiated, routeArgvs, factsOf, directivesOf, assertLaunchedUnchanged, assertDenied, assertNoAccounting } from './live/support.js';

guardActiveCheckouts();

const task = { id: 'task-1' };
const UNKNOWN = 'no-such-agent';
// The host-side agent check lets a catalog agent through: B3k launched `kairo-builder`, whose role Builder is not in the approved team.
const UNROUTED = 'kairo-builder';

test('R1: effective contract, linked task, agent unknown to the role catalog: P17 deny with the dedicated reason and no credit', async () => {
  const w = await matrixWorld('unrouted-r1');
  const d = w.directive(UNKNOWN, { originalProvider: 'codex', task }).json;
  assert.equal(d.row, 'P17', JSON.stringify(d));
  assert.equal(d.action, 'deny');
  assert.equal(d.reasonCode, 'NO_AUTHORIZED_ROUTE');
  assert.equal(d.identity.state, 'linked');
  assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
  assert.equal(d.routing.ledger, 'none');
  assert.equal(d.traceClass, 'denied');
});

test('R1 states: only a linked task requires governance; unlinked and unreadable identities keep their existing rows', async () => {
  const w = await matrixWorld('unrouted-states');
  assert.equal(w.directive(UNKNOWN, { originalProvider: 'codex', task: { id: 'ghost-task' } }).json.row, 'P15', 'unlinked task');
  await w.breakTask();
  assert.equal(w.directive(UNKNOWN, { originalProvider: 'codex', task }).json.row, 'P15', 'unreadable task, non-Reviewer');
});

test('R2: effective contract, no task marker: unchanged keep with no credit (and the exhausted case still waits)', async () => {
  const w = await matrixWorld('unrouted-r2');
  const kept = w.directive(UNKNOWN, { originalProvider: 'codex' }).json;
  assert.equal(kept.row, 'P15');
  assert.equal(kept.action, 'keep');
  assert.equal(kept.reasonCode, 'CONTINUITY_KEEP');
  assert.deepEqual(kept.credit, { selection: 'none', independence: 'none' });
  await w.exhaust('codex', 'sol');
  assert.equal(w.directive(UNKNOWN, { originalProvider: 'codex' }).json.row, 'P16');
});

test('R2 live: no task marker, unrouted agent, effective contract: launched unchanged, no credit', async () => {
  const w = await matrixWorld('unrouted-r2-live');
  await w.registerAgents(UNROUTED); // a launch is expected, so the native agent is registered through the host's discovery
  const event = agentEvent(UNROUTED);
  const out = drive(w, { events: [event] });
  assert.equal(directivesOf(out)[0].row, 'P15');
  assertLaunchedUnchanged(out, 0, event);
  assert.ok(out.traces.every(t => !t.credit), 'no trace row declares credit');
});

test('R3: contract disabled or absent: the answer is the contract_inactive envelope, never a directive', async () => {
  const w = await matrixWorld('unrouted-r3');
  const { ACTIVE } = await import('./helpers.js');
  await w.setContract({ ...ACTIVE, enabled: false });
  const disabled = w.directive(UNKNOWN, { originalProvider: 'codex', task }).json;
  assert.equal(disabled.schema, 'kairo.launch-envelope/v1');
  assert.equal(disabled.state, 'contract_inactive');
  assert.equal(disabled.detail, 'disabled');
  await rm(w.contractPath, { force: true });
  const absent = w.directive(UNKNOWN, { originalProvider: 'codex', task }).json;
  assert.equal(absent.state, 'contract_inactive');
  assert.equal(absent.detail, 'absent');
});

test('R4: the hook denies before any route read or ledger write, names the agent and one command, and traces denied with the reason code', async () => {
  const w = await matrixWorld('unrouted-r4');
  const event = agentEvent(UNROUTED, { prompt: 'Build it.\nKairo-Task-Id: task-1\n' });
  const out = drive(w, { events: [event] });
  assert.equal(directivesOf(out)[0].row, 'P17');
  assertDenied(out, 0, 'NO_AUTHORIZED_ROUTE', 'P17');
  const text = out.outcomes.filter(o => !o.op)[0].denied;
  assert.ok(text.includes(UNROUTED), `the denial names the agent: ${text}`);
  assert.match(text, /no authorized route in the approved team/);
  assert.match(text, /unknown agent, or a role without a route/);
  assert.ok(text.includes('kairo team show'), `the denial names the resolving command: ${text}`);
  assert.equal(routeArgvs(out).length, 1, 'only the negotiated query ran: no legacy route read');
  assert.equal(negotiated(out).length, 1);
  assertNoAccounting(out);
  assert.equal(out.launches.length, 0);
  const denied = out.traces.filter(t => t.routingDecision?.kind === 'denied');
  assert.equal(denied.length, 1, 'one denied trace row');
  assert.equal(denied[0].routingDecision.code, 'NO_AUTHORIZED_ROUTE');
  assert.equal(denied[0].directive.row, 'P17');
  assert.ok(out.traces.every(t => !t.credit), 'no trace row confers credit');
  assert.equal(factsOf(negotiated(out)[0]).task.id, 'task-1');
});

test('R5: contract inactive: the launch goes on unchanged with no credit, and the no-route notice reaches the session once per agent name', async () => {
  const w = await matrixWorld('unrouted-r5');
  const { ACTIVE } = await import('./helpers.js');
  await w.setContract({ ...ACTIVE, enabled: false });
  await w.registerAgents('kairo-builder'); // both launches are expected to reach the host
  const a = agentEvent('team-builder'), b = agentEvent('kairo-builder');
  const out = drive(w, { events: [a, a, b, b] });
  for (const index of [0, 1, 2, 3]) assertLaunchedUnchanged(out, index, [a, a, b, b][index], `launch ${index}:`);
  assert.ok(out.traces.every(t => !t.credit), 'no trace row declares credit');
  const notices = out.toasts.filter(text => /Unknown role/.test(text));
  assert.equal(notices.length, 2, `one notice per distinct agent name: ${JSON.stringify(out.toasts)}`);
  assert.ok(notices.every(text => text.includes('launching unchanged')));
});
