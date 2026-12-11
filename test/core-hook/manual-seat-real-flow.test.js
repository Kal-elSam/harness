// MA30-A on the state a user really has: no evaluation data, models with verified access, `assign --yes`, `approve --yes`, and the real routing refresh
// that writes the routing input cache (which holds no unscored model). Nothing is written by hand: no seat, no route, no evidence status. The route
// answer, the launch decision and the verification evidence are read the way `kairo team route` and the launch decision read them.
import { containmentFake } from '../helpers/containment-fake.mjs';
import { confirmedIdentity } from '../helpers/confirmed-identity.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { realFlowWorld, registerAgents } from './helpers.js';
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

/** Real owned evidence that verifies claude-haiku-5-5 in Quality Lead, written to the persistent store the route and the launch read. */
async function verifyQualityLeadModel(w) {
  const probe = currentProbeForRole('Quality Lead');
  const attempt = { adapterId: 'claude', modelId: 'claude-haiku-5-5', accountKey: 'default', role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion,
    validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, verdict: 'pass', origin: 'operational', executionKind: 'real-bridge',
    identity: confirmedIdentity({ adapterId: 'claude', modelId: 'claude-haiku-5-5', probe }) };
  const { createPersistentRoleAptitudeEvidenceStore } = await import('../../src/global/intelligence/role-aptitude-evidence.js');
  const store = await createPersistentRoleAptitudeEvidenceStore({ homeDir: w.h.home });
  store.recordAttempt(attempt);
  await store.flush();
}

test('F1 on the real state: once real evidence exists for the model in that role the label goes away and P12 applies; without it, P12u again', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await w.writer('codex', 'cx-lead');
  assert.equal((await w.decide('kairo-quality-lead', { originalProvider: 'claude', ...DECLARED })).row, 'P12u');
  assert.equal((await w.route('Quality Lead')).capability, 'unverified', 'before the evidence the cached route labels the seat');
  await verifyQualityLeadModel(w);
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
import { writeRoutingInputCache, readRoutingInputCache, readTeamRoute } from '../../src/global/team/routing-input-cache.js';
import { appendOutcomeRecord } from '../../src/global/team/launch-ledger.js';
import { drive, agentEvent, directivesOf } from './live/support.js';
import { runCore } from './helpers.js';
import { routingTracePath, traceRowDeclaresCredit } from '../../src/global/team/routing-trace.js';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
const { handedExec } = await import('./handover.js');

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
  await registerAgents(w.dirs, 'kairo-quality-lead'); // the launch is expected, so its native agent is registered through the host's discovery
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

test('R3 pilot on the real state: no contract, the generated agent kairo-explorer on the assigned seat: the bridge wrapper is denied before dispatch and no launch row is written', async t => {
  // L47: an inactive contract denies the bridge wrapper (kairo-claude) before dispatch with `handover_unavailable` and the activation command; it no longer launches on the legacy route, so no trace or
  // ledger row of a launch (and none that could carry the unverified markers) exists. (Under an active contract this unlinked Explorer has no P12u row: the core answers directive_invalid, as at the old tip.)
  const w = await realFlowWorld(t, { assignments: ASSIGN, contract: false });
  const synced = runCore(w.dirs, ['team', 'roles', 'sync', '--host', 'claude-code', '--yes', '--cwd', w.h.root]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  const out = drive(w, { events: [agentEvent('kairo-explorer', { prompt: 'Map the code.' })] });
  const [outcome] = out.outcomes.filter(o => !o.op);
  assert.equal(outcome.launchedOnHost, 0);
  assert.equal(out.launches.length, 0);
  assert.match(outcome.denied, /^Launch denied \(handover_unavailable\): kairo-claude runs only a task hand-over/);
  assert.match(outcome.denied, /kairo team admission activate --hook-protocol kairo\.launch-directive\/v1/);
  const ledger = (await rowsOf(w.ledgerPath)).filter(r => r.source === 'launch' || r.source === 'outcome');
  assert.deepEqual(ledger, [], 'nothing was launched, so no ledger row exists');
});

/** One real team exec of the linked Quality Lead review on claude-haiku-5-5, with a stubbed spawn. Returns the exit code and the spawn count. */
async function execQualityLead(w, model = 'claude-haiku-5-5') {
  const { runTeamExecCli } = await import('../../src/global/team/team-exec.js');
  const spawns = [], errs = [], answers = [];
  const deps = { homeDir: w.h.home, readTeamRoute: async args => { const answer = await readTeamRoute(args); answers.push(answer); return answer; }, env: { PATH: process.env.PATH }, isModelExecutable: async () => true, containmentDeps: containmentFake(), stdin: [Buffer.from('Review it.\nKairo-Task-Id: task-1\n')], stderr: { write: m => errs.push(String(m)) }, stdout: { write() {} },
    spawn: (command) => { spawns.push(command); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => c.emit('close', 0, null)); return c; } };
  const code = await handedExec({ provider: 'claude', model, role: 'Quality Lead', cwd: w.h.root }, { ...deps, stdin: [Buffer.from('Kairo-Task-Id: task-1\nKairo-Execution-Id: 11111111-2222-4333-8444-555555555555\nwork')] });
  return { code, spawns: spawns.length, answers, ...(code ? { errs } : {}) };
}
const execLaunchRows = async w => (await rowsOf(w.ledgerPath)).filter(r => r.source === 'launch' && r.modelId === 'claude-haiku-5-5');
const execTraceRows = async w => (await rowsOf(routingTracePath(w.h.home, w.h.root))).filter(r => r.source === 'exec');
const NO_MARKS = { override: undefined, capabilityUsed: undefined };

test('R1 on the real state through team exec: the P12u review runs and its ledger and trace rows carry the markers', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await w.writer('codex', 'cx-lead');
  const ran = await execQualityLead(w);
  assert.deepEqual({ code: ran.code, spawns: ran.spawns }, { code: 0, spawns: 1 });
  const launch = await execLaunchRows(w);
  assert.equal(launch.length, 1);
  assert.deepEqual(markers(launch[0]), MARKED);
  assert.equal(launch[0].launchClass, 'operational');
  const traces = await execTraceRows(w);
  assert.ok(traces.length >= 1);
  for (const row of traces) { assert.deepEqual(markers(row), MARKED); assert.equal(traceRowDeclaresCredit(row), false); }
});

test('R1 on the real state through team exec (no contract): once real owned evidence verifies the model, the exec ledger and trace rows do not say unverified', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN, contract: false });
  await verifyQualityLeadModel(w);
  await w.refreshRouting();
  const route = await w.route('Quality Lead');
  assert.equal(route.capability, undefined, 'verified by real evidence: no unverified label');
  const ran = await execQualityLead(w);
  assert.equal(ran.code, 0, JSON.stringify(ran));
  assert.equal(ran.spawns, 1);
  const launch = await execLaunchRows(w);
  assert.equal(launch.length, 1);
  assert.deepEqual(markers(launch[0]), NO_MARKS, JSON.stringify(launch[0]));
  const traces = await execTraceRows(w);
  assert.ok(traces.length >= 1);
  for (const row of traces) { assert.notEqual(row.capabilityUsed, 'unverified', JSON.stringify(row).slice(0, 300)); assert.notEqual(row.override, true); }
});

test('R2 on the real state through team exec: a manual seat with no acknowledgement is claimed by nobody: the exec rows carry no markers', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN, contract: false });
  const strategy = await w.strategy();
  const { writeProjectStrategy } = await import('../../src/global/team/project-strategy-store.js');
  await writeProjectStrategy(w.h.home, w.h.root, { ...strategy, projectTeam: strategy.projectTeam.map(seat => seat.role === 'Quality Lead' ? { ...seat, overrideEvidence: { ...seat.overrideEvidence, capabilityAcknowledged: false } } : seat) });
  // 03B (rule 7, 03B-L1 "Aplicar S24 estrictamente: aprobación de un puesto no equivale a calificación del modelo."): a manual seat that nobody acknowledged and
  // that no evidence qualifies has no continuity policy, so it no longer launches (it did before 03B). Nothing is claimed and nothing is launched.
  const refused = await execQualityLead(w);
  assert.notEqual(refused.code, 0);
  assert.equal(refused.spawns, 0);
  assert.equal((await execLaunchRows(w)).length, 0);
  // Once real owned evidence qualifies the model (data: the same persistent store the route reads), the seat routes as before: claimed by nobody, no markers.
  await verifyQualityLeadModel(w);
  const ran = await execQualityLead(w);
  assert.equal(ran.code, 0, JSON.stringify(ran));
  assert.equal(ran.spawns, 1);
  assert.equal((await execLaunchRows(w)).length, 1);
  for (const row of await execLaunchRows(w)) assert.deepEqual(markers(row), NO_MARKS, JSON.stringify(row));
  for (const row of await execTraceRows(w)) assert.notEqual(row.capabilityUsed, 'unverified');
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

test('R1 on the real state through team exec under an effective contract: once owned evidence verifies the acknowledged seat model the review is P12 like the hook path, not P6', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await w.writer('codex', 'cx-lead');
  await verifyQualityLeadModel(w);
  await w.refreshRouting();
  assert.equal((await w.route('Quality Lead')).capability, undefined, 'verified by real evidence: no unverified label');
  const hook = await w.decide('kairo-quality-lead', { originalProvider: 'claude' });
  assert.equal(hook.row, 'P12', JSON.stringify(hook).slice(0, 300));
  const ran = await execQualityLead(w);
  assert.deepEqual({ code: ran.code, spawns: ran.spawns }, { code: 0, spawns: 1 }, JSON.stringify(ran));
  const launch = await execLaunchRows(w);
  assert.equal(launch.length, 1);
  assert.deepEqual(markers(launch[0]), NO_MARKS, JSON.stringify(launch[0]));
  assert.equal(launch[0].launchClass, undefined, 'a P12 launch is not recorded in the operational class');
  assert.equal(ran.answers.length, 1);
  assert.equal(ran.answers[0].row, 'P12', JSON.stringify(ran.answers[0]).slice(0, 300));
  assert.deepEqual(ran.answers[0].credit, hook.credit, 'same credit as the hook path');
  const traces = await execTraceRows(w);
  assert.ok(traces.length >= 1);
  for (const row of traces) { assert.notEqual(row.capabilityUsed, 'unverified', JSON.stringify(row).slice(0, 300)); assert.notEqual(row.override, true); }
});

test('R1 on the real state through team exec: after the evidence an explicit model that is not the seat model is still P6 for a linked reviewer', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await w.writer('codex', 'cx-lead');
  await verifyQualityLeadModel(w);
  await w.refreshRouting();
  const ran = await execQualityLead(w, 'claude-opus-9-9');
  assert.equal(ran.spawns, 0, JSON.stringify(ran));
  assert.notEqual(ran.code, 0);
  assert.match(ran.errs.join(''), /P6|MODEL_UNREPRESENTABLE/, JSON.stringify(ran));
});

// ---- L7 F3: the hook carries the core's admission fact (identity.admissionBound) explicitly; the trace never infers it from identityState ----
test('F3 through the plugin: the admission-bound seat review keeps its seat labels and the hook sends admissionBound true', async t => {
  const w = await realFlowWorld(t, { assignments: ASSIGN });
  await registerAgents(w.dirs, 'kairo-quality-lead');
  await w.writer('codex', 'cx-lead');
  const out = drive(w, { events: [agentEvent('kairo-quality-lead', { prompt: 'Review it.\nKairo-Task-Id: task-1\n' })] });
  assert.equal(directivesOf(out)[0].row, 'P12u');
  assert.equal(directivesOf(out)[0].identity.admissionBound, true);
  const sent = out.traces.find(row => row.source === 'hook' && row.directive);
  assert.equal(sent.directive.admissionBound, true);
  for (const row of (await rowsOf(routingTracePath(w.h.home, w.h.root))).filter(r => r.source === 'hook')) {
    assert.deepEqual(markers(row), MARKED);
    assert.equal(row.directive.admissionBound, true);
  }
});
