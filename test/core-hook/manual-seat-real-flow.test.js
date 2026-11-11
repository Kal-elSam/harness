// MA30-A on the state a user really has: no evaluation data, models with verified access, `assign --yes`, `approve --yes`, and the real routing refresh
// that writes the routing input cache (which holds no unscored model). Nothing is written by hand: no seat, no route, no evidence status. The route
// answer, the launch decision and the verification evidence are read the way `kairo team route` and the launch decision read them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { realFlowWorld } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { currentProbeForRole } from '../../src/global/intelligence/role-aptitude-selection.js';

guardActiveCheckouts();
const ASSIGN = [['Technical Lead', 'cx-lead'], ['Quality Lead', 'claude-haiku-5-5'], ['Explorer', 'claude-sonnet-5-5']];
const DECLARED = { rows: ['P12u'] };

test('R1/R2: the route read from the real cache labels an acknowledged manual seat unverified, for every seat', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  for (const [role, model] of ASSIGN) {
    const route = await w.route(role);
    assert.equal(route.decision, 'ROUTED', role);
    assert.equal(route.model.modelId, model);
    assert.equal(route.assignmentSource, 'override');
    assert.equal(route.capability, 'unverified', `${role}: ${Object.keys(route)}`);
    assert.equal(route.manualAssignment, true, role);
  }
});

test('R1/R2: under an effective contract a linked Quality Lead launch on that seat is P12u (P9 when undeclared), never P12 with credit', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await w.writer('codex', 'cx-lead');
  const declared = await w.decide('kairo-quality-lead', { originalProvider: 'claude', ...DECLARED });
  assert.equal(declared.row, 'P12u', JSON.stringify(declared).slice(0, 400));
  assert.deepEqual(declared.credit, { selection: 'none', independence: 'none' });
  const undeclared = await w.decide('kairo-quality-lead', { originalProvider: 'claude' });
  assert.equal(undeclared.row, 'P9');
  assert.equal(undeclared.qualification.reason, 'capability_unverified');
  assert.deepEqual(undeclared.credit, { selection: 'none', independence: 'none' });
});

test('F1 on the real state: once real evidence exists for the model in that role the label goes away and P12 applies; without it, P12u again', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await w.writer('codex', 'cx-lead');
  assert.equal((await w.decide('kairo-quality-lead', { originalProvider: 'claude', ...DECLARED })).row, 'P12u');
  const probe = currentProbeForRole('Quality Lead');
  const attempt = { adapterId: 'claude', modelId: 'claude-haiku-5-5', accountKey: 'default', role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion,
    validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, verdict: 'pass', origin: 'operational', executionKind: 'real-bridge' };
  const { createPersistentRoleAptitudeEvidenceStore } = await import('../../src/global/intelligence/role-aptitude-evidence.js');
  const store = await createPersistentRoleAptitudeEvidenceStore({ homeDir: w.h.home });
  store.recordAttempt(attempt);
  await store.flush();
  const route = await w.route('Quality Lead');
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.capability, undefined, 'verified by real evidence: no unverified label');
  for (const facts of [DECLARED, {}]) {
    const d = await w.decide('kairo-quality-lead', { originalProvider: 'claude', ...facts });
    assert.equal(d.row, 'P12', JSON.stringify(d).slice(0, 300));
    assert.deepEqual(d.credit, { selection: 'provisional', independence: 'provisional' });
  }
});

// ---- the other gates, on the real state ----------------------------------------------------------------------------------------------------------
import { writeRoutingInputCache, readRoutingInputCache } from '../../src/global/team/routing-input-cache.js';
import { appendOutcomeRecord } from '../../src/global/team/launch-ledger.js';
import { drive, agentEvent, directivesOf } from './live/support.js';
import { runCore } from './helpers.js';
import { routingTracePath, traceRowDeclaresCredit } from '../../src/global/team/routing-trace.js';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';

const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const MARKED = { override: true, capabilityUsed: 'unverified' };
const markers = row => ({ override: row.override, capabilityUsed: row.capabilityUsed });

test('R4 gates on the real state: the seat provider wrote for the task (P10), is exhausted (P11), or lost access (P9), each the existing row, never P12u', async t => {
  const indep = await realFlowWorld(t, { assignments: ASSIGN });
  await indep.writer('claude', 'claude-haiku-5-5');
  assert.equal((await indep.decide('kairo-quality-lead', { originalProvider: 'claude', ...DECLARED })).row, 'P10');
  const exhausted = await realFlowWorld(t, { assignments: ASSIGN });
  await exhausted.writer('codex', 'cx-lead');
  await appendOutcomeRecord(exhausted.h.home, exhausted.h.root, { role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'claude-haiku-5-5', status: 'exhausted', reason: 'usage limit' });
  assert.equal((await exhausted.decide('kairo-quality-lead', { originalProvider: 'claude', ...DECLARED })).row, 'P11');
  const lost = await realFlowWorld(t, { assignments: ASSIGN });
  await lost.writer('codex', 'cx-lead');
  const cache = await readRoutingInputCache(lost.h.home, lost.h.root);
  await writeRoutingInputCache(lost.h.home, lost.h.root, { ...cache, eligibility: { ...cache.eligibility, claude: { ok: false, reason: 'not installed' } } });
  assert.equal((await lost.decide('kairo-quality-lead', { originalProvider: 'claude', ...DECLARED })).row, 'P9');
});

test('R1 on the real state through the plugin: the linked review runs as P12u with the markers on the trace rows and the ledger rows, and no credit', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await w.writer('codex', 'cx-lead');
  const out = drive(w, { events: [agentEvent('kairo-quality-lead', { prompt: 'Review it.\nKairo-Task-Id: task-1\n' })] });
  assert.equal(directivesOf(out)[0].row, 'P12u');
  assert.equal(out.outcomes.filter(o => !o.op)[0].launchedOnHost, 1);
  const traces = (await rowsOf(routingTracePath(w.h.home, w.h.root))).filter(r => r.source === 'hook' || r.source === 'outcome');
  assert.ok(traces.length >= 1);
  for (const row of traces) { assert.deepEqual(markers(row), MARKED); assert.equal(traceRowDeclaresCredit(row), false); }
  const ledger = (await rowsOf(w.ledgerPath)).filter(r => r.modelId === 'claude-haiku-5-5' && (r.source === 'launch' || r.source === 'outcome'));
  assert.ok(ledger.some(r => r.source === 'launch') && ledger.some(r => r.source === 'outcome'));
  for (const row of ledger) assert.deepEqual(markers(row), MARKED, `ledger ${row.source}`);
});

test('R3 pilot on the real state: no contract, the generated agent explorer on the assigned seat: trace and ledger rows carry the markers', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN, contract: false });
  const synced = runCore(w.dirs, ['team', 'roles', 'sync', '--host', 'claude-code', '--yes', '--cwd', w.h.root]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  const out = drive(w, { events: [agentEvent('explorer', { prompt: 'Map the code.' })] });
  assert.equal(out.outcomes.filter(o => !o.op)[0].launchedOnHost, 1);
  const traces = (await rowsOf(routingTracePath(w.h.home, w.h.root))).filter(r => r.source === 'hook' || r.source === 'outcome');
  assert.ok(traces.length >= 1);
  for (const row of traces) assert.deepEqual(markers(row), MARKED, `trace ${row.source}`);
  const ledger = (await rowsOf(w.ledgerPath)).filter(r => r.source === 'launch' || r.source === 'outcome');
  assert.ok(ledger.length >= 2);
  for (const row of ledger) assert.deepEqual(markers(row), MARKED, `ledger ${row.source}`);
});

test('R1 on the real state through team exec: the P12u review runs and its ledger and trace rows carry the markers; the same exec without the seat acknowledgement does not', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await w.writer('codex', 'cx-lead');
  const { runTeamExecCli } = await import('../../src/global/team/team-exec.js');
  const spawns = [];
  const deps = { homeDir: w.h.home, env: { PATH: process.env.PATH }, isModelExecutable: async () => true, stdin: [Buffer.from('Review it.\nKairo-Task-Id: task-1\n')], stderr: { write() {} }, stdout: { write() {} },
    spawn: (command) => { spawns.push(command); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => c.emit('close', 0, null)); return c; } };
  const code = await runTeamExecCli({ provider: 'claude', model: 'claude-haiku-5-5', role: 'Quality Lead', cwd: w.h.root }, deps);
  assert.equal(code, 0);
  assert.equal(spawns.length, 1);
  const launch = (await rowsOf(w.ledgerPath)).filter(r => r.source === 'launch' && r.modelId === 'claude-haiku-5-5');
  assert.equal(launch.length, 1);
  assert.deepEqual(markers(launch[0]), MARKED);
  assert.equal(launch[0].launchClass, 'operational');
  for (const row of (await rowsOf(routingTracePath(w.h.home, w.h.root))).filter(r => r.source === 'exec')) { assert.deepEqual(markers(row), MARKED); assert.equal(traceRowDeclaresCredit(row), false); }
});

test('R4: kairo team route --json prints the unverified label and the manual flag for the assigned seat, from the real cache', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN, contract: false });
  const ran = runCore(w.dirs, ['team', 'route', '--role', 'Quality Lead', '--json', '--host', 'claude-code', '--cwd', w.h.root]);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(ran.json.decision, 'ROUTED');
  assert.equal(ran.json.capability, 'unverified');
  assert.equal(ran.json.manualAssignment, true);
  assert.match(ran.json.why, /Capability is unverified for claude-haiku-5-5 in Quality Lead/);
});
