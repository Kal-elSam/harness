// Governed first run S6: scratch state, real routing and ledger, injected provider process only.
// Written before the implementation; execution belongs to the main session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { readTeamSelection, writeTeamSelection } from '../src/global/team/team-selection.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { launchLedgerPath, runRecordLaunchCli, appendOutcomeRecord, runVerdictCli } from '../src/global/team/launch-ledger.js';
import { routingTracePath, runRecordTraceCli } from '../src/global/team/routing-trace.js';
import { MATRIX, validateLaunchDirective } from '../src/global/team/launch-decision.js';
import { computeTaskState } from '../src/global/team/task-governance.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { handedExec } from './core-hook/handover.js';
import { NOW, aa, seedWorld, serviceFor, terminalBenchFor } from './helpers/official-team-world.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';

const seat = { role: 'Builder', available: true, tier: 'provisional', provider: 'codex', modelId: 'gpt-official',
  physicalKey: 'codex::gpt-official', configurationKey: 'codex::gpt-official::medium', configuration: { effort: 'medium' },
  nativeAgent: { agent: 'team-builder' } };
const V1 = 'kairo.launch-directive/v1';
const state = (approval = 'valid', held = seat) => ({ approval: { state: approval, approvalFingerprint: 'approved-fixture' }, preset: { seats: [held] } });
const rows = async path => (await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; }))
  .split('\n').filter(Boolean).map(line => JSON.parse(line));

async function world(t, { active = true, negotiated = false, select = true } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-official-routed-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), root = join(base, 'project');
  await mkdir(home); await mkdir(root);
  execFileSync('git', ['init', '-q', root], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
  const taskDir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nImplement the fixture.\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date().toISOString(),
    artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  if (active) {
    const path = admissionContractPath(home, root);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true,
      ...(negotiated ? { activation: { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } } : {}) }));
  }
  if (select) await writeTeamSelection({ homeDir: home, projectRoot: root, scope: 'project', team: 'default' });
  return { home, root };
}
const route = (w, officialTeamState = state(), options = {}, deps = {}) => readTeamRoute({ role: 'Builder', cwd: w.root, homeDir: w.home,
  taskId: 'task-1', admissionContract: 1, ...options }, { officialTeamState, env: { HOME: w.home }, ...deps });
function assertBlocked(answer, reason) {
  assert.equal(answer.decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(answer.reasonCode, reason);
  assert.deepEqual([answer.provider, answer.model, answer.agentName], [null, null, null]);
  if (answer.officialTeam) {
    assert.equal(answer.officialTeam.launchable, false);
    assert.equal(answer.officialTeam.execution.authorized, false);
  }
}

// `handed`: a launch the admission contract governs reaches exec through its attempt, as the hook hands it over (S11 rule 2); every other launch keeps the plain entry.
async function exec(w, { officialTeamState = state(), options = {}, deps = {}, handed = false } = {}) {
  const spawns = [], errors = [], previous = process.exitCode;
  try {
    const code = await (handed ? handedExec : runTeamExecCli)({ provider: 'codex', model: 'gpt-official', role: 'Builder', taskId: 'task-1', cwd: w.root, ...options }, {
      homeDir: w.home, env: { HOME: w.home, PATH: '/usr/bin:/bin' }, stdin: Readable.from(['Implement the fixture.\n']),
      stdout: { write() {} }, stderr: { write: text => errors.push(String(text)) },
      isModelExecutable: async () => true, requireSubscriptionSession: false,
      readTeamRoute: (input, routingDeps = {}) => readTeamRoute(input, { ...routingDeps, officialTeamState, env: { HOME: w.home } }),
      spawn: (command, args) => {
        spawns.push({ command, args });
        const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
        queueMicrotask(() => { child.stdout.end('ok\n'); child.stderr.end(); child.emit('close', 0, null); });
        return child;
      }, ...deps
    });
    return { code, errors: errors.join(''), spawns, ledger: await rows(launchLedgerPath(w.home, w.root)) };
  } finally { process.exitCode = previous; }
}

test('S6: valid official approval routes its native seat for a linked task under active admission', async t => {
  const w = await world(t);
  const answer = await route(w);
  assert.equal(answer.decision, 'ROUTED');
  assert.deepEqual([answer.provider, answer.model.adapterId, answer.model.modelId, answer.targetAgent, answer.effort],
    ['codex', 'codex', 'gpt-official', 'team-builder', 'medium']);
  assert.equal(answer.officialTeam.launchable, true);
  assert.equal(answer.officialTeam.execution.authorized, true);
  assert.equal(answer.officialTeam.seat.tier, 'provisional');
});

for (const [approval, reason] of [['none', 'official_team_not_approved'], ['invalid', 'official_team_approval_invalid'],
  ['stale', 'official_team_approval_stale'], ['unverifiable', 'official_team_approval_unverifiable']]) {
  test(`S6: ${approval} official approval remains blocked`, async t => {
    const w = await world(t);
    assertBlocked(await route(w, state(approval)), reason);
    const ran = await exec(w, { officialTeamState: state(approval) });
    assert.equal(ran.code, 1, ran.errors);
    assert.equal(ran.spawns.length, 0);
    assert.deepEqual(ran.ledger, []);
  });
}

test('S6: unreadable selection remains blocked without composing or using another team', async t => {
  const w = await world(t);
  assertBlocked(await route(w, state(), {}, { readTeamSelection: async () => ({ team: null, unreadable: true }) }), 'team_selection_unreadable');
});

for (const taskId of [undefined, 'missing-task', 'invalid:task']) {
  test(`S6: unlinked task ${String(taskId)} never routes an official seat`, async t => {
    const w = await world(t);
    assertBlocked(await route(w, state(), { taskId }), 'official_team_execution_not_authorized');
  });
}

test('S6: valid approval without active admission remains blocked', async t => {
  const w = await world(t, { active: false });
  assertBlocked(await route(w), 'official_team_execution_not_authorized');
});

test('S6: an official seat without a native agent stays non-launchable with no_native_agent', async t => {
  const w = await world(t);
  const missing = state('valid', { ...seat, nativeAgent: { agent: null, reasonCode: 'no_native_agent' } });
  assertBlocked(await route(w, missing), 'no_native_agent');
  const ran = await exec(w, { officialTeamState: missing });
  assert.equal(ran.code, 1, ran.errors);
  assert.equal(ran.spawns.length, 0);
  assert.deepEqual(ran.ledger, []);
});

test('S6: executed provisional official seat is marked in launch and outcome with no verified credit', async t => {
  const w = await world(t);
  const ran = await exec(w);
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.spawns.length, 1);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.provisional, row.launchClass, row.capabilityUsed]),
    [['launch', true, 'operational', 'unverified'], ['outcome', true, 'operational', 'unverified']]);
  assert.ok(ran.ledger.every(row => row.taskIdStatus === 'linked' && row.modelId === 'gpt-official'));
});

test('S6 L6: official selection refuses a projectTeam model as an alternative seat before spawn and ledger', async t => {
  const w = await world(t);
  await writeProjectStrategy(w.home, w.root, { status: 'active', approvedAt: '2026-11-01T00:00:00Z',
    projectTeam: [{ role: 'Builder', model: { adapterId: 'codex', modelId: 'gpt-project' } }] });
  const ran = await exec(w, { options: { model: 'gpt-project' } });
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /gpt-official.*not codex\/gpt-project/);
  assert.equal(ran.spawns.length, 0);
  assert.deepEqual(ran.ledger, []);
});

test('S6: official route never substitutes a different provider requested by qualification', async t => {
  const w = await world(t);
  assert.equal((await route(w, state(), { provider: 'claude' })).decision, 'OFFICIAL_TEAM_BLOCKED');
});


test('S6: negotiated linked launch qualifies the official model without project routing inputs', async t => {
  const w = await world(t, { negotiated: true });
  const answer = await route(w, state(), { launchProtocol: V1,
    launchFacts: { role: 'Builder', originalProvider: 'codex', model: 'gpt-official', task: { id: 'task-1' } } });
  assert.equal(answer.qualification.state, 'ok', JSON.stringify(answer));
  assert.deepEqual(answer.qualification.qualified, ['codex']);
  assert.notEqual(answer.action, 'deny', JSON.stringify(answer));
  // Builder takes operational P14, not review-credit P12. The seat's provisional
  // status belongs on both ledger rows and must not grant directive credit.
  assert.equal(answer.reasonCode, 'ROUTED_OPERATIONAL');
  assert.deepEqual(answer.credit, { selection: 'none', independence: 'none' });
  const ran = await exec(w, { handed: true });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.spawns.length, 1);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.provisional, row.launchClass, row.capabilityUsed]),
    [['launch', true, 'operational', 'unverified'], ['outcome', true, 'operational', 'unverified']]);
  assert.ok(ran.ledger.every(row => row.taskIdStatus === 'linked' && row.modelId === 'gpt-official'));
});

// L13 item 3: before T6 the official team never qualified, so this launch fell to P17. With the official seat routed, a requested model
// outside the official pool must still be refused through the hook, as team exec refuses it, never kept as continuity (P7).
test('S6 L13: a linked Builder asking through the hook for a model outside the official pool is denied with P17', async t => {
  const w = await world(t, { negotiated: true });
  const answer = await route(w, state(), { launchProtocol: V1,
    launchFacts: { role: 'Builder', originalProvider: 'codex', model: 'gpt-outside', task: { id: 'task-1' } } });
  assert.deepEqual([answer.row, answer.action, answer.reasonCode], ['P17', 'deny', 'NO_AUTHORIZED_ROUTE'], JSON.stringify(answer));
  assert.equal(answer.identity.state, 'linked');
  assert.equal(answer.target, undefined);
  assert.deepEqual(answer.credit, { selection: 'none', independence: 'none' });
  assert.deepEqual(answer.routing, { ledger: 'none', trace: 'denied' });
  assert.deepEqual(validateLaunchDirective(answer), { valid: true, errors: [] });
  // The official seat's own model still takes the operational route.
  const seated = await route(w, state(), { launchProtocol: V1,
    launchFacts: { role: 'Builder', originalProvider: 'codex', model: 'gpt-official', task: { id: 'task-1' } } });
  assert.deepEqual([seated.row, seated.action], ['P14', 'redirect'], JSON.stringify(seated));
});

test('S6 L6: negotiated official launch also refuses a projectTeam model', async t => {
  const w = await world(t, { negotiated: true });
  await writeProjectStrategy(w.home, w.root, { status: 'active', approvedAt: '2026-11-01T00:00:00Z',
    projectTeam: [{ role: 'Builder', model: { adapterId: 'codex', modelId: 'gpt-project' } }] });
  const ran = await exec(w, { options: { model: 'gpt-project' } });
  assert.equal(ran.code, 1, ran.errors);
  assert.equal(ran.spawns.length, 0);
  assert.deepEqual(ran.ledger, []);
});

test('S6: same-team project alternative remains accepted when the project team is selected', async t => {
  const w = await world(t, { active: false });
  await writeTeamSelection({ homeDir: w.home, projectRoot: w.root, scope: 'project', team: 'project' });
  await writeProjectStrategy(w.home, w.root, { status: 'active', approvedAt: '2026-11-01T00:00:00Z',
    projectTeam: [{ role: 'Builder', model: { adapterId: 'codex', modelId: 'gpt-project' } }] });
  const ran = await exec(w, { options: { model: 'gpt-project' }, deps: {
    readTeamRoute: async () => ({ decision: 'ROUTED', role: 'Builder', provider: 'codex', model: { modelId: 'gpt-routed' }, teamSelection: { team: 'project' } })
  } });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.spawns.length, 1);
  assert.ok(ran.ledger.every(row => row.modelId === 'gpt-project' && row.provisional !== true));
});


test('S6: real fingerprint-bound approval evaluation authorizes only the linked active route', async t => {
  const w = await world(t);
  const account = { claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
    codex: ['gpt-c1', 'gpt-c2', 'gpt-c3'],
    aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74),
      aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)] };
  await seedWorld(w.home, account);
  const officialTeam = { getService: async () => serviceFor(w.home, account.claude),
    evidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(account) }, userHome: w.home, env: {} };
  const previous = process.exitCode;
  try {
    const invoke = async options => {
      const output = [];
      await runTeamCli({ teamAction: 'default', defaultAction: 'approve', cwd: w.root, json: true, ...options },
        { homeDir: w.home, env: {}, userHome: w.home, now: () => NOW, getService: officialTeam.getService,
          defaultPresetEvidence: officialTeam.evidence, log: line => output.push(line) });
      return JSON.parse(output.join('\n'));
    };
    const preview = await invoke({});
    await invoke({ yes: true, fingerprint: preview.approvalFingerprint });
    const deps = { officialTeam, now: () => NOW, env: { HOME: w.home } };
    const answer = await readTeamRoute({ role: 'Builder', cwd: w.root, homeDir: w.home, taskId: 'task-1', admissionContract: 1 }, deps);
    assert.equal(answer.officialTeam.approval.state, 'valid');
    assert.equal(answer.decision, 'ROUTED');
    assert.equal(answer.officialTeam.execution.authorized, true);
    const unlinked = await readTeamRoute({ role: 'Builder', cwd: w.root, homeDir: w.home }, deps);
    assertBlocked(unlinked, 'official_team_execution_not_authorized');
  } finally { process.exitCode = previous; }
});

// L11 (verifier blocker on 9ce958d69): the hook records official launches through team record-launch, never through team exec.
const reviewerSeat = { ...seat, role: 'Reviewer', nativeAgent: { agent: 'team-reviewer-codex' } };
async function recordLaunch(w, options, officialTeamState) {
  const logs = [], previous = process.exitCode;
  try {
    const row = await runRecordLaunchCli({ taskId: 'task-1', cwd: w.root, ...options },
      { homeDir: w.home, env: { HOME: w.home }, log: line => logs.push(line), resolveRoot: async () => w.root, officialTeamState });
    return { row, logs, exitCode: process.exitCode };
  } finally { process.exitCode = previous; }
}
const negotiatedReviewer = w => readTeamRoute({ role: 'Reviewer', cwd: w.root, homeDir: w.home, taskId: 'task-1', admissionContract: 1, launchProtocol: V1,
  launchFacts: { role: 'Reviewer', agent: 'team-reviewer-codex', originalProvider: 'codex', model: 'gpt-official', task: { id: 'task-1' } } },
{ officialTeamState: state('valid', reviewerSeat), env: { HOME: w.home } });

test('S6 L11: a linked official Reviewer recorded through record-launch carries the provisional mark', async t => {
  const w = await world(t, { negotiated: true });
  const directive = await negotiatedReviewer(w);
  assert.notEqual(directive.action, 'deny', JSON.stringify(directive));
  assert.equal(directive.routing.ledger, 'linked');
  // The hook maps a linked directive to --launch-class evidence and passes no provisional flag.
  const recorded = await recordLaunch(w, { agent: 'team-reviewer-codex', adapter: 'codex', model: 'gpt-official', launchClass: 'evidence',
    executionId: 'exec-bbbbbbbb' }, state('valid', reviewerSeat));
  assert.equal(recorded.exitCode, undefined, recorded.logs.join('\n'));
  await appendOutcomeRecord(w.home, w.root, { role: 'Reviewer', agent: 'team-reviewer-codex', adapterId: 'codex', modelId: 'gpt-official',
    taskId: 'task-1', executionId: 'exec-bbbbbbbb', status: 'completed' });
  const ledger = await rows(launchLedgerPath(w.home, w.root));
  assert.deepEqual(ledger.map(row => [row.source, row.role, row.provisional, row.launchClass, row.capabilityUsed]),
    [['launch', 'Reviewer', true, 'operational', 'unverified'], ['outcome', 'Reviewer', true, 'operational', 'unverified']]);
  assert.ok(ledger.every(row => row.taskIdStatus === 'linked' && row.modelId === 'gpt-official'));
});

test('S6 L11: task governance does not count a provisional official review as the verified review', async t => {
  const w = await world(t, { negotiated: true });
  const official = { ...state('valid', reviewerSeat), preset: { seats: [seat, reviewerSeat] } };
  const writer = await recordLaunch(w, { agent: 'team-builder', adapter: 'claude', model: 'claude-x', launchClass: 'evidence',
    executionId: 'exec-wwwwwwww' }, official);
  assert.equal(writer.exitCode, undefined, writer.logs.join('\n'));
  const before = await computeTaskState(w.home, w.root, 'task-1');
  assert.deepEqual(before.reasons, ['no_review']);
  const directive = await negotiatedReviewer(w);
  assert.notEqual(directive.action, 'deny', JSON.stringify(directive));
  const reviewer = await recordLaunch(w, { agent: 'team-reviewer-codex', adapter: 'codex', model: 'gpt-official', launchClass: 'evidence',
    executionId: 'exec-cccccccc' }, official);
  assert.equal(reviewer.exitCode, undefined, reviewer.logs.join('\n'));
  // The hook's own trace row for the same execution declares evidence credit; the ledger's provisional mark must still win.
  await writeFile(routingTracePath(w.home, w.root), JSON.stringify({ source: 'hook', at: new Date().toISOString(), role: 'Reviewer',
    agent: 'team-reviewer-codex', taskId: 'task-1', taskIdStatus: 'linked', executionId: 'exec-cccccccc', routingClass: 'evidence',
    routingDecision: { kind: 'valid' }, directive: { consistent: true, credit: 'provisional' }, effectiveLaunch: { provider: 'codex' },
    admissionContract: 'active' }) + '\n');
  const after = await computeTaskState(w.home, w.root, 'task-1');
  assert.equal(after.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal(after.review, null);
  assert.deepEqual(after.reasons, ['no_review', 'provisional_review']);
  assert.deepEqual(after.provisionalReviews.map(review => [review.executionId, review.provider, review.provisional]),
    [['exec-cccccccc', 'codex', true]]);
});

test('S6 L11: a Builder recorded through record-launch on its provisional official seat is marked; another model is not', async t => {
  const w = await world(t, { negotiated: true });
  const seated = await recordLaunch(w, { agent: 'team-builder', adapter: 'codex', model: 'gpt-official', launchClass: 'operational',
    executionId: 'exec-dddddddd' }, state());
  assert.equal(seated.exitCode, undefined, seated.logs.join('\n'));
  const other = await recordLaunch(w, { agent: 'team-builder', adapter: 'claude', model: 'claude-x', launchClass: 'evidence',
    executionId: 'exec-eeeeeeee' }, state());
  assert.equal(other.exitCode, undefined, other.logs.join('\n'));
  assert.deepEqual((await rows(launchLedgerPath(w.home, w.root))).map(row => [row.executionId, row.provisional, row.launchClass, row.capabilityUsed]),
    [['exec-dddddddd', true, 'operational', 'unverified'], ['exec-eeeeeeee', undefined, 'evidence', undefined]]);
});

test('S6 L11: a record-launch with the project team selected never reads or applies an official seat', async t => {
  const w = await world(t);
  await writeTeamSelection({ homeDir: w.home, projectRoot: w.root, scope: 'project', team: 'project' });
  const recorded = await recordLaunch(w, { agent: 'team-builder', adapter: 'codex', model: 'gpt-official', launchClass: 'evidence',
    executionId: 'exec-ffffffff' }, state());
  assert.equal(recorded.exitCode, undefined, recorded.logs.join('\n'));
  assert.deepEqual((await rows(launchLedgerPath(w.home, w.root))).map(row => [row.provisional, row.launchClass, row.capabilityUsed]),
    [[undefined, 'evidence', undefined]]);
});

test('S6 L11: the official ROUTED case requires the caller admission declaration, as project routing does', async t => {
  const w = await world(t);
  assertBlocked(await route(w, state(), { admissionContract: undefined }), 'official_team_execution_not_authorized');
  assertBlocked(await route(w, state(), { admissionContract: 0 }), 'official_team_execution_not_authorized');
  assert.equal((await route(w, state(), { admissionContract: '1' })).decision, 'ROUTED');
  assert.equal((await route(w)).decision, 'ROUTED');
});

test('S6 L11: with the official seat unreadable at record time, a credit-bearing launch is marked provisional (fail closed)', async t => {
  const w = await world(t, { negotiated: true });
  const unreadable = { approval: { state: 'unverifiable' }, preset: null };
  await recordLaunch(w, { agent: 'team-reviewer-codex', adapter: 'codex', model: 'gpt-official', launchClass: 'evidence', executionId: 'exec-11111111' }, unreadable);
  await recordLaunch(w, { agent: 'team-builder', adapter: 'codex', model: 'gpt-official', launchClass: 'operational', executionId: 'exec-22222222' }, unreadable);
  assert.deepEqual((await rows(launchLedgerPath(w.home, w.root))).map(row => [row.executionId, row.provisional, row.launchClass, row.capabilityUsed]),
    [['exec-11111111', true, 'operational', 'unverified'], ['exec-22222222', undefined, 'operational', undefined]]);
});

// L12 (Codex recheck of the L11 correction): the hook writes its trace row first, then fires record-launch without waiting. When that
// call is lost (timeout), the trace row alone must carry the core-owned seat tier, so the review is never credited.
async function recordTrace(w, payload, officialTeamState) {
  const errors = [], previous = process.exitCode;
  try {
    const row = await runRecordTraceCli({ payload: JSON.stringify(payload), cwd: w.root },
      { homeDir: w.home, env: { HOME: w.home }, error: line => errors.push(line), resolveRoot: async () => w.root, officialTeamState });
    return { row, errors, exitCode: process.exitCode };
  } finally { process.exitCode = previous; }
}
const P12 = { protocolVersion: V1, row: 'P12', action: MATRIX.P12.action, reasonCode: MATRIX.P12.reasonCode, traceClass: MATRIX.P12.trace, credit: MATRIX.P12.credit };
const hookReviewTrace = (executionId, model, extra = {}) => ({ source: 'hook', role: 'Reviewer', agent: 'team-reviewer-codex', taskId: 'task-1', executionId,
  routingDecision: { kind: 'valid' }, selectedProvider: 'codex', selectedModel: model, effectiveLaunch: { agent: 'team-reviewer-codex', provider: 'codex', model },
  admissionContract: 1, ...extra });
async function bindPassingVerdict(w, executionId, model) {
  await appendOutcomeRecord(w.home, w.root, { role: 'Reviewer', agent: 'team-reviewer-codex', adapterId: 'codex', modelId: model,
    taskId: 'task-1', executionId, status: 'completed' });
  const logs = [], previous = process.exitCode;
  try {
    await runVerdictCli({ agent: 'team-reviewer-codex', result: 'pass', executionId, cwd: w.root, json: true },
      { homeDir: w.home, resolveRoot: async () => w.root, log: line => logs.push(line) });
  } finally { process.exitCode = previous; }
  return logs;
}
async function finishedWriter(w, official) {
  const writer = await recordLaunch(w, { agent: 'team-builder', adapter: 'claude', model: 'claude-x', launchClass: 'evidence', executionId: 'exec-wwwwwwww' }, official);
  assert.equal(writer.exitCode, undefined, writer.logs.join('\n'));
  await appendOutcomeRecord(w.home, w.root, { role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'claude-x', taskId: 'task-1',
    executionId: 'exec-wwwwwwww', status: 'completed' });
}

test('S6 L12: a lost record-launch never lets the hook trace row of a provisional official review count as the review', async t => {
  const w = await world(t, { negotiated: true });
  const official = { ...state('valid', reviewerSeat), preset: { seats: [seat, reviewerSeat] } };
  await finishedWriter(w, official);
  // The hook's trace row lands through the core command; its record-launch call timed out, so no launch row exists for the review.
  const traced = await recordTrace(w, hookReviewTrace('exec-77777777', 'gpt-official', { directive: P12 }), official);
  assert.equal(traced.exitCode, undefined, traced.errors.join('\n'));
  assert.equal(traced.row.provisional, true);
  assert.equal(traced.row.capabilityUsed, 'unverified');
  await bindPassingVerdict(w, 'exec-77777777', 'gpt-official');
  const ledger = await rows(launchLedgerPath(w.home, w.root));
  assert.ok(!ledger.some(row => row.source === 'launch' && row.executionId === 'exec-77777777'));
  assert.ok(ledger.some(row => row.source === 'verdict' && row.executionId === 'exec-77777777' && row.result === 'pass'));
  const result = await computeTaskState(w.home, w.root, 'task-1');
  assert.equal(result.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal(result.review, null);
  assert.deepEqual(result.reasons, ['no_review', 'provisional_review']);
  assert.deepEqual(result.provisionalReviews.map(review => [review.executionId, review.provider, review.provisional]), [['exec-77777777', 'codex', true]]);
});

test('S6 L12: with the official seat unreadable at trace time, a credit-bearing hook trace row is marked provisional (fail closed)', async t => {
  const w = await world(t, { negotiated: true });
  const traced = await recordTrace(w, hookReviewTrace('exec-88888888', 'gpt-official'), { approval: { state: 'unverifiable' }, preset: null });
  assert.equal(traced.exitCode, undefined, traced.errors.join('\n'));
  assert.equal(traced.row.provisional, true);
});

// T6 advisory P3: with no team selection at all, a trace-only review row reads no official seat and carries no provisional mark.
test('S6 L13: with no team selection, a trace-only review row is not marked provisional and still counts as before', async t => {
  const w = await world(t, { negotiated: true, select: false });
  assert.equal(await readTeamSelection({ homeDir: w.home, projectRoot: w.root }), null);
  await finishedWriter(w, state());
  const traced = await recordTrace(w, hookReviewTrace('exec-aaaaaaa1', 'gpt-official'), state('valid', reviewerSeat));
  assert.equal(traced.exitCode, undefined, traced.errors.join('\n'));
  assert.equal(traced.row.provisional, undefined);
  // The trace row's ordinary default, never the official seat's 'unverified'.
  assert.equal(traced.row.capabilityUsed, 'unknown');
  await bindPassingVerdict(w, 'exec-aaaaaaa1', 'gpt-official');
  const result = await computeTaskState(w.home, w.root, 'task-1');
  assert.equal(result.state, 'REVIEWED_PENDING_PROVENANCE', JSON.stringify(result));
  assert.equal(result.review.executionId, 'exec-aaaaaaa1');
  assert.equal(result.provisionalReviews, undefined);
});

test('S6 L12: a non-provisional project-team review recorded through trace rows only still counts as before', async t => {
  const w = await world(t, { negotiated: true });
  await writeTeamSelection({ homeDir: w.home, projectRoot: w.root, scope: 'project', team: 'project' });
  await finishedWriter(w, state());
  const traced = await recordTrace(w, hookReviewTrace('exec-99999999', 'gpt-project'), state('valid', reviewerSeat));
  assert.equal(traced.exitCode, undefined, traced.errors.join('\n'));
  assert.equal(traced.row.provisional, undefined);
  await bindPassingVerdict(w, 'exec-99999999', 'gpt-project');
  const result = await computeTaskState(w.home, w.root, 'task-1');
  assert.equal(result.state, 'REVIEWED_PENDING_PROVENANCE', JSON.stringify(result));
  assert.equal(result.review.executionId, 'exec-99999999');
  assert.equal(result.provisionalReviews, undefined);
});
