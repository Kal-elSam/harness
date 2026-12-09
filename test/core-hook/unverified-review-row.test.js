// MA30-A row P12u (L58): a linked review launched through the user's acknowledged manual seat, whose capability is unverified,
// is executed and recorded but earns no governance credit. P12 is untouched. Everything runs the real core in a child process
// (and, for the trace and ledger rules, the real hook) in scratch state. No model is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, SONNET } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { writeProjectStrategy, readProjectStrategy } from '../../src/global/team/project-strategy-store.js';
import { currentProbeForRole } from '../../src/global/intelligence/role-aptitude-selection.js';
import { createPersistentRoleAptitudeEvidenceStore } from '../../src/global/intelligence/role-aptitude-evidence.js';
import { confirmedIdentity } from '../helpers/confirmed-identity.js';
import { rm } from 'node:fs/promises';
import { harnessHomePaths } from '../../src/global/paths.js';

guardActiveCheckouts();

const { validateLaunchDirective, MATRIX, REASON_CODES, parseLaunchFacts } = await import(new URL('../../src/global/team/launch-decision.js', import.meta.url).href);

const QL = { adapterId: 'codex', modelId: 'ql-unscored', displayName: 'ql-unscored', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
const ROLE = 'Quality Lead';
const AGENT = 'kairo-quality-lead';
const task = { id: 'task-1' };
const ack = (changes = {}) => ({ capabilityAcknowledged: true, acknowledgedModel: { role: ROLE, adapterId: 'codex', modelId: 'ql-unscored', ...changes } });

/** A project whose only seat is Quality Lead on `model`, with the given seat fields written over the approved strategy. */
async function seatWorld(label, { model = QL, seat = {}, cache = {} } = {}) {
  const w = await matrixWorld(label, { team: [[ROLE, model]], pools: { [ROLE]: [model] } });
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, assignmentSource: 'override', overrideEvidence: ack(), ...seat })) });
  await w.writeCache({ models: [model], roles: { [ROLE]: { pool: [model] } }, ...cache });
  return w;
}
const DECLARED = { rows: ['P12u'] };
const decide = (w, facts = {}) => w.directive(AGENT, { originalProvider: 'codex', task, ...DECLARED, ...facts }).json;
const undeclared = (w, facts = {}) => w.directive(AGENT, { originalProvider: 'codex', task, ...facts }).json;

test('R1: a linked review through an acknowledged unverified seat reaches P12u: redirect to the seat, no credit, its own reason code', async () => {
  const w = await seatWorld('p12u-r1');
  await w.writer('claude', 'sonnet');
  const d = decide(w);
  assert.equal(d.row, 'P12u', JSON.stringify(d));
  assert.equal(d.action, 'redirect');
  assert.equal(d.reasonCode, 'ROUTED_UNVERIFIED_OVERRIDE');
  assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
  assert.equal(d.target.provider, 'codex');
  assert.equal(d.target.model, 'ql-unscored');
  assert.equal(d.identity.state, 'linked');
  assert.equal(d.identity.admissionBound, true);
  assert.deepEqual(validateLaunchDirective(d), { valid: true, errors: [] });
  assert.deepEqual({ ...MATRIX.P12u }, { action: 'redirect', reasonCode: 'ROUTED_UNVERIFIED_OVERRIDE', ledger: 'operational', trace: 'operational', credit: 'none' });
  assert.ok(REASON_CODES.includes('ROUTED_UNVERIFIED_OVERRIDE'));
});

test('R2: P12 is unchanged: a seat with verified capability still reaches P12 with its provisional credit', async () => {
  const w = await matrixWorld('p12u-r2');
  await w.writer('codex', 'sol');
  const d = w.directive('team-reviewer-codex', { originalProvider: 'codex', task }).json;
  assert.equal(d.row, 'P12');
  assert.deepEqual(d.credit, { selection: 'provisional', independence: 'provisional' });
});

test('R2: an ordinary manual override of a model that has a capability evaluation (no acknowledgement) reaches P12 as before', async () => {
  const w = await seatWorld('p12u-r2b', { model: SONNET, seat: { overrideEvidence: { selectedBy: 'user' } } });
  await w.writer('codex', 'sol');
  const d = w.directive('kairo-quality-lead', { originalProvider: 'claude', task }).json;
  assert.equal(d.row, 'P12', JSON.stringify(d));
  assert.deepEqual(d.credit, { selection: 'provisional', independence: 'provisional' });
});

// ---- R3: only the exact match reaches P12u ---------------------------------------------------------------------------------
const MISMATCHES = [
  ['the acknowledgement names another role', { seat: { overrideEvidence: ack({ role: 'Technical Lead' }) } }],
  ['the acknowledgement names another provider', { seat: { overrideEvidence: ack({ adapterId: 'claude' }) } }],
  ['the acknowledgement names another model', { seat: { overrideEvidence: ack({ modelId: 'other-model' }) } }],
  ['the acknowledgement is missing', { seat: { overrideEvidence: null } }],
  ['the acknowledgement was recorded without its role', { seat: { overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { adapterId: 'codex', modelId: 'ql-unscored' } } } }],
  ['the seat is not an override', { seat: { assignmentSource: 'recommended' } }],
];
for (const [name, options] of MISMATCHES) {
  test(`R3: ${name}: not P12u, never a credit for the unverified model`, async () => {
    const w = await seatWorld('p12u-r3', options);
    await w.writer('claude', 'sonnet');
    const d = decide(w);
    assert.notEqual(d.row, 'P12u', JSON.stringify(d));
    assert.notEqual(d.row, 'P12', `${name} must not reach P12 with credit: ${JSON.stringify(d)}`);
    assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
    assert.equal(d.row, 'P9', 'the existing scorer-failed denial for a linked reviewer');
    assert.equal(d.action, 'deny');
  });
}

// ---- R4: every other gate stays in force for a P12u candidate ----------------------------------------------------------------
test('R4: the seat provider wrote for the task: the existing independence row P10, not P12u', async () => {
  const w = await seatWorld('p12u-r4-indep');
  await w.writer('codex', 'sol');
  const d = decide(w);
  assert.equal(d.row, 'P10', JSON.stringify(d));
  assert.equal(d.reasonCode, 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('R4: the seat provider is confirmed exhausted: the existing row P11, not P12u', async () => {
  const w = await seatWorld('p12u-r4-exhausted');
  await w.writer('claude', 'sonnet');
  await w.exhaust('codex', 'ql-unscored');
  const d = decide(w);
  assert.equal(d.row, 'P11', JSON.stringify(d));
  assert.equal(d.reasonCode, 'WAIT_FOR_AVAILABLE_PROVIDER');
});

test('R4: access to the provider is lost: the existing scorer-failed row P9, not P12u', async () => {
  const w = await seatWorld('p12u-r4-access', { cache: { eligibility: { codex: { ok: false, reason: 'not installed' }, claude: { ok: true } } } });
  await w.writer('claude', 'sonnet');
  const d = decide(w);
  assert.equal(d.row, 'P9', JSON.stringify(d));
});

test('R4: an explicit model the seat cannot map is denied by the existing row P6, not P12u', async () => {
  const w = await seatWorld('p12u-r4-model');
  await w.writer('claude', 'sonnet');
  const d = decide(w, { model: 'mystery-model-x' });
  assert.equal(d.row, 'P6', JSON.stringify(d));
});

test('a non-reviewer role with an acknowledged seat never reaches P12u (it is not an independent-review role)', async () => {
  const builder = { ...QL, modelId: 'bd-unscored' };
  const w = await matrixWorld('p12u-builder', { team: [['Builder', builder]], pools: { Builder: [builder] } });
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, assignmentSource: 'override',
    overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Builder', adapterId: 'codex', modelId: 'bd-unscored' } } })) });
  await w.writeCache({ models: [builder], roles: { Builder: { pool: [builder] } } });
  const d = w.directive('team-builder', { originalProvider: 'codex', task }).json;
  assert.notEqual(d.row, 'P12u', JSON.stringify(d));
});

// ---- N1: the declaration -------------------------------------------------------------------------------------------------------
test('N1: parseLaunchFacts accepts a well formed rows list, ignores an absent one and unknown values, and rejects a malformed one', () => {
  const base = { agent: 'x', originalProvider: 'codex' };
  assert.deepEqual(parseLaunchFacts({ ...base, rows: ['P12u'] }).facts.rows, ['P12u']);
  assert.deepEqual(parseLaunchFacts(base).facts.rows, []);
  assert.deepEqual(parseLaunchFacts({ ...base, rows: null }).facts.rows, []);
  assert.deepEqual(parseLaunchFacts({ ...base, rows: ['P99', 'P12u', 'P12u'] }).facts.rows, ['P12u'], 'unknown values are ignored, a repeat counts once');
  assert.deepEqual(parseLaunchFacts({ ...base, rows: ['P99'] }).facts.rows, []);
  for (const rows of ['P12u', 5, {}, [5], [''], ['a\u0000b'], new Array(17).fill('P12u'), [null]]) {
    assert.deepEqual(parseLaunchFacts({ ...base, rows }), { ok: false, error: 'invalid fact: rows' }, JSON.stringify(rows));
  }
});

test('N1: a malformed rows fact is a typed error from the real core, like any other malformed fact', async () => {
  const w = await seatWorld('p12u-n1');
  const run = w.directive(AGENT, { originalProvider: 'codex', task, rows: 'P12u' });
  assert.equal(run.status, 1);
  assert.equal(run.json.code, 'invalid_launch_facts');
});

// ---- N2: a caller that did not declare the row gets the existing P9 ----------------------------------------------------------------
test('N2: without the declaration the same launch is the existing P9 deny, with the cause recorded as capability_unverified', async () => {
  const w = await seatWorld('p12u-n2');
  await w.writer('claude', 'sonnet');
  const d = undeclared(w);
  assert.equal(d.row, 'P9', JSON.stringify(d));
  assert.equal(d.action, 'deny');
  assert.equal(d.reasonCode, 'ELIGIBILITY_FAILURE');
  assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
  assert.equal(d.routing.ledger, 'none');
  assert.equal(d.qualification.state, 'scorer_failed');
  assert.equal(d.qualification.reason, 'capability_unverified');
  assert.deepEqual(d.qualification.qualified, []);
  assert.equal(d.target, undefined);
  assert.deepEqual(validateLaunchDirective(d), { valid: true, errors: [] });
  assert.deepEqual({ ...MATRIX.P9 }, { action: 'deny', reasonCode: 'ELIGIBILITY_FAILURE', ledger: 'none', trace: 'denied', credit: 'none' }, 'P9 is unchanged');
});

test('N2: the other gates still win for a caller that did not declare the row (P10, P11, P6 before the P9 answer)', async () => {
  const indep = await seatWorld('p12u-n2-indep');
  await indep.writer('codex', 'sol');
  assert.equal(undeclared(indep).row, 'P10');
  const exhausted = await seatWorld('p12u-n2-exh');
  await exhausted.writer('claude', 'sonnet');
  await exhausted.exhaust('codex', 'ql-unscored');
  assert.equal(undeclared(exhausted).row, 'P11');
  const model = await seatWorld('p12u-n2-model');
  await model.writer('claude', 'sonnet');
  assert.equal(undeclared(model, { model: 'mystery-model-x' }).row, 'P6');
});

test('N2: an unknown rows value changes nothing: it is the same answer as no declaration', async () => {
  const w = await seatWorld('p12u-n2-unknown');
  await w.writer('claude', 'sonnet');
  assert.equal(undeclared(w, { rows: ['P99'] }).row, 'P9');
});

test('N2: a verified seat is P12 whether or not the row is declared', async () => {
  const w = await matrixWorld('p12u-n2-verified');
  await w.writer('codex', 'sol');
  for (const rows of [undefined, ['P12u']]) {
    const d = w.directive('team-reviewer-codex', { originalProvider: 'codex', task, ...(rows ? { rows } : {}) }).json;
    assert.equal(d.row, 'P12');
    assert.deepEqual(d.credit, { selection: 'provisional', independence: 'provisional' });
  }
});

// ---- N3 (a), R5, N6: the real hook against the real core -----------------------------------------------------------------------
import { readFile } from 'node:fs/promises';
import { drive, agentEvent, directivesOf, negotiated, factsOf, ran } from './live/support.js';
import { routingTracePath, traceRowDeclaresCredit } from '../../src/global/team/routing-trace.js';

const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const prompt = 'Review it.\nKairo-Task-Id: task-1\n';

test('N3a, R5: a hook that declares P12u gets P12u: the launch is redirected, the ledger and trace rows say override, unverified and no credit', async () => {
  const w = await seatWorld('p12u-live');
  await w.registerAgents(AGENT); // the launch is expected, so its native agent is registered through the host's discovery
  await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [agentEvent(AGENT, { prompt })] });
  const [d] = directivesOf(out);
  assert.equal(d.row, 'P12u', JSON.stringify(d));
  assert.deepEqual(factsOf(negotiated(out)[0]).rows, ['P12u'], 'the hook declares the row in its facts');
  assert.equal(out.outcomes.filter(o => !o.op)[0].launchedOnHost, 1, 'the launch went ahead');
  assert.equal(out.launches[0].subagent_type, 'kairo-codex', 'redirected to the seat\'s provider through the transport wrapper');
  assert.match(out.launches[0].prompt, /kairo-model: ql-unscored/);
  // Ledger: a launch row for the seat's model, in the operational class.
  const launches = ran(out, 'record-launch');
  assert.equal(launches.length, 1);
  assert.equal(launches[0][launches[0].indexOf('--launch-class') + 1], 'operational');
  assert.ok(launches[0].includes('ql-unscored'));
  const ledger = (await rowsOf(w.ledgerPath)).filter(r => r.source === 'launch' && r.taskId === 'task-1' && r.adapterId === 'codex');
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].launchClass, 'operational');
  assert.equal(ledger[0].modelId, 'ql-unscored');
  // Trace: every persisted hook row of this launch carries the override facts, the row, the reason code and no credit.
  const trace = (await rowsOf(routingTracePath(w.dirs.harness, w.dirs.project))).filter(r => r.source === 'hook' || r.source === 'outcome' || r.source === 'observation');
  assert.ok(trace.length >= 1);
  for (const row of trace) {
    assert.equal(row.override, true, JSON.stringify(row));
    assert.equal(row.capabilityUsed, 'unverified');
    assert.equal(row.directive.row, 'P12u');
    assert.equal(row.directive.reasonCode, 'ROUTED_UNVERIFIED_OVERRIDE');
    assert.equal(row.directive.credit, 'none');
    assert.equal(row.application?.row, 'P12u', 'the application row keeps the P12u name');
    assert.equal(row.routingClass, 'operational');
    assert.equal(traceRowDeclaresCredit(row), false);
  }
});

test('N3b: a caller that does not declare the row (the same facts without it) gets P9: the hook denies, nothing launches, no ledger row, one denied trace row', async () => {
  const w = await seatWorld('p12u-live-undeclared');
  await w.writer('claude', 'sonnet');
  // The hook always declares the row, so the undeclared caller is a hook-less one: the facts of a pre-P12u hook sent to the real core.
  const d = undeclared(w);
  assert.equal(d.row, 'P9');
  assert.equal(d.action, 'deny');
  assert.equal(d.qualification.reason, 'capability_unverified');
  assert.equal(d.routing.ledger, 'none');
});

test('N6: the row pattern of the trace still accepts every existing row name and rejects other suffixes', async () => {
  const { buildRoutingTrace } = await import('../../src/global/team/routing-trace.js');
  const row = name => buildRoutingTrace({ source: 'hook', application: { result: 'applied', row: name }, routingDecision: { kind: 'valid' } }).application.row;
  for (const ok of ['P3', 'P12', 'P12g', 'P12u', 'P13a', 'P17', 'X1', 'X7', 'XS']) assert.equal(row(ok), ok, ok);
  for (const bad of ['P12x', 'P12uu', 'P12ug', 'P12U', 'Pu', 'P1u', 'P12 ', 'x1', 'XU']) assert.equal(row(bad), null, bad);
});

// ---- N4: the consumers that execute directives without the hook ---------------------------------------------------------------------
// `kairo team exec`, the run launch gate and the service route decide through decideLaunchGate (launch-gate.js) or build facts of their own
// (service.js), and they declare P12u: the same launch runs. Their execution and recording are covered in unverified-review-exec.test.js.
test('N4: the shared launch gate (team exec, run launches) declares P12u: the same launch proceeds as the redirect to the seat', async () => {
  const w = await seatWorld('p12u-n4');
  await w.writer('claude', 'sonnet');
  const { decideLaunchGate } = await import('../../src/global/team/launch-gate.js');
  const decided = await decideLaunchGate({ role: ROLE, provider: 'codex', model: undefined, taskId: 'task-1', homeDir: w.dirs.harness, projectRoot: w.dirs.project });
  assert.equal(decided.kind, 'proceed', JSON.stringify(decided).slice(0, 300));
  assert.equal(decided.answer.row, 'P12u');
  assert.deepEqual({ provider: decided.target.provider, model: decided.target.model }, { provider: 'codex', model: 'ql-unscored' });
});

// ---- F1: the seat is unverified only while its capability is actually unverified -------------------------------------------------------
// The approval-time copy of a real operational pass (adapterId, modelId and executionKind present). The shape persisted before executionKind existed
// proves neither the bridge nor the served model and no longer certifies a seat (see test/legacy-evidence-policy.test.js).
const probeEvidence = (model = QL) => { const probe = currentProbeForRole(ROLE); return { adapterId: model.adapterId, modelId: model.modelId, executionKind: 'real-bridge', probeId: probe.probeId,
  probeVersion: probe.probeVersion, validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, accountKey: 'default', verdict: 'pass', origin: 'operational' }; };
// 03B C3a: the qualifying proof is the validated verdict of the evidence file (the one store every route reads), written the way a real probe records it: an
// identity-bound operational pass. The seat keeps the approval-time copy above, which gives no qualification.
const seedEvidenceFile = async (w, model = QL) => {
  const attempt = { ...probeEvidence(model), role: currentProbeForRole(ROLE).role, identity: confirmedIdentity({ adapterId: model.adapterId, modelId: model.modelId, probe: currentProbeForRole(ROLE) }) };
  const store = await createPersistentRoleAptitudeEvidenceStore({ homeDir: w.dirs.harness });
  store.recordAttempt(attempt);
  await store.flush();
};
const removeEvidenceFile = w => rm(harnessHomePaths(w.dirs.harness).roleAptitudeEvidencePath, { force: true });
const setSeat = async (w, changes) => {
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, ...changes })) });
};

test('F1: an acknowledged seat whose model now has valid owned probe evidence is a verified seat: P12 with credit, declared or not; with the evidence gone it is P12u again', async () => {
  const w = await seatWorld('p12u-f1');
  await w.writer('claude', 'sonnet');
  assert.equal(decide(w).row, 'P12u', 'acknowledged, no evidence yet');
  await seedEvidenceFile(w);
  await setSeat(w, { decisionEvidence: { ownedEvidence: probeEvidence() } });
  for (const [label, d] of [['declared', decide(w)], ['undeclared', undeclared(w)]]) {
    assert.equal(d.row, 'P12', `${label}: ${JSON.stringify(d)}`);
    assert.deepEqual(d.credit, { selection: 'provisional', independence: 'provisional' }, label);
  }
  await removeEvidenceFile(w);
  await setSeat(w, { decisionEvidence: null });
  assert.equal(decide(w).row, 'P12u', 'evidence removed again');
  assert.equal(undeclared(w).row, 'P9');
});

test('F1: the route answer labels the seat unverified only while its capability is unverified', async () => {
  const w = await seatWorld('p12u-f1-route');
  const { readTeamRoute } = await import('../../src/global/team/routing-input-cache.js');
  const route = () => readTeamRoute({ role: ROLE, cwd: w.dirs.project, homeDir: w.dirs.harness, admissionContract: 1 });
  assert.equal((await route()).capability, 'unverified');
  await seedEvidenceFile(w);
  await setSeat(w, { decisionEvidence: { ownedEvidence: probeEvidence() } });
  const verified = await route();
  assert.equal(verified.decision, 'ROUTED');
  assert.equal(verified.capability, undefined);
  assert.equal(verified.manualAssignment, undefined);
});

// ---- F2: P12u needs a review role the core resolved itself ------------------------------------------------------------------------------
test('F2: an acknowledged Builder seat with a supplied task kind review never reaches P12u and earns no credit for an unverified model', async () => {
  const bd = { ...QL, modelId: 'bd-unscored' };
  const w = await matrixWorld('p12u-f2', { team: [['Builder', bd]], pools: { Builder: [bd] } });
  await setSeat(w, { assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Builder', adapterId: 'codex', modelId: 'bd-unscored' } } });
  await w.writeCache({ models: [bd], roles: { Builder: { pool: [bd] } } });
  await w.writer('claude', 'sonnet');
  const d = w.directive('team-builder', { originalProvider: 'codex', task: { id: 'task-1', kind: 'review' }, rows: ['P12u'] }).json;
  assert.notEqual(d.row, 'P12u', JSON.stringify(d));
  assert.deepEqual(d.credit, { selection: 'none', independence: 'none' }, JSON.stringify(d));
  assert.equal(d.row, 'P9');
  assert.equal(d.qualification.reason, 'capability_unverified');
});
