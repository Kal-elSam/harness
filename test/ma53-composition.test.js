// MA53: one normalized seat composition behind the team table, the cells, the dropped list and the forecast.
// Offline: the pilot draft fixture and the in-memory conversation harness; no provider, no network, no real analyst.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harness } from './helpers/setup-harness.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { readProjectStrategy, writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { buildProjectStrategy } from '../src/global/team/project-strategy.js';
import { buildProjectProposal, planSeatNecessity } from '../src/global/team/project-proposal.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { structuralWithheldReason } from '../src/global/team/default-team-bootstrap.js';
import {
  MODEL_ROLE_CAP, deriveGoalNeeds, applyGoalNecessity, composeSeats, seatCompositionOf, legacyNecessity
} from '../src/global/team/seat-composition.js';

const FIXTURE = new URL('./fixtures/ma53/pilot-draft-strategy.json', import.meta.url);
const pilot = async () => JSON.parse(await readFile(FIXTURE, 'utf8'));
const GOAL = 'Implement parseDuration(str) in JavaScript with node:test and zero dependencies: it converts durations such as 1h30m, 45s and 2d to milliseconds and rejects invalid input.';
const NOW = Date.parse('2026-11-24T21:00:00.000Z');
const STATES = ['assigned', 'provisional', 'unavailable', 'dropped'];
const CATALOG_ROLES = Object.entries(ROLE_REGISTRY).filter(([, entry]) => entry.catalog === 'default' && entry.escalationOnly !== true).map(([role]) => role);

const scratch = [];
test.after(async () => { for (const dir of scratch) await rm(dir, { recursive: true, force: true }); });
async function tmp(prefix) { const dir = await realpath(await mkdtemp(join(tmpdir(), prefix))); scratch.push(dir); return dir; }

/** A real git repo (files are staged, so `git ls-files` sees them). */
async function repo(files = {}) {
  const root = await tmp('ma53-repo-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  if (Object.keys(files).length) execFileSync('git', ['add', '-A'], { cwd: root });
  return root;
}

async function pilotProfile() {
  const fixture = await pilot();
  return { projectName: 'repo', stack: ['Unknown'], architecture: { pattern: 'x' },
    quality: { buildCommand: null, testCommand: null, lintCommand: null, typeCheckCommand: null },
    hotspots: [], workflowCapabilities: [], risks: [], signals: {}, fingerprint: 'fp', roleRequirements: fixture.analysisInputs.roleRequirements };
}

/** The real conversation service over the in-memory harness: analyze --yes with a goal, then `team show`. */
async function analyzed(t, { goal = GOAL } = {}) {
  const profile = await pilotProfile();
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { computeProjectProfile: async () => profile, recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const outputs = [];
  const deps = { homeDir: h.home, env: {}, getService: () => h.service, now: () => NOW, log: text => outputs.push(text) };
  const run = async (teamAction, extra = {}) => {
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, deps);
      return { result, output: outputs.at(-1), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  };
  const analyst = (await h.ops.setup()).analyzers.find(a => a.recommended && a.available);
  const created = await run('analyze', { yes: true, analyst: analyst.modelId, ...(goal ? { goal } : {}) });
  assert.equal(created.exitCode, 0, JSON.stringify(created.result));
  return { h, run, strategy: await readProjectStrategy(h.home, h.root) };
}

/** Writes a stored strategy to a scratch home and runs `team show` over it (the stored-draft path). */
async function showStored(strategy, { json = false, service = null, teamAction = 'show' } = {}) {
  const home = await tmp('ma53-home-');
  const root = await repo();
  await writeProjectStrategy(home, root, strategy);
  const outputs = [];
  const before = process.exitCode;
  try {
    process.exitCode = 0;
    const getService = service ?? (async () => ({ snapshot: async () => ({ modelIntelligence: { scoredAll: [], eligibility: {}, registry: null } }) }));
    const result = await runTeamCli({ teamAction, cwd: root, json }, { homeDir: home, env: {}, resolveRoot: async () => root, getService, now: () => NOW, log: text => outputs.push(text) });
    return { result, output: outputs.at(-1), exitCode: process.exitCode };
  } finally { process.exitCode = before; }
}

const rolesOf = rows => rows.map(row => row.role);
const stateOf = (composition, role) => composition.seats.find(seat => seat.role === role)?.state;

// --- 14: goal rules in English and Spanish -------------------------------------------------------------------------
for (const [goal, implementation, testing] of [
  ['Implement parseDuration(str) with node:test', true, true],
  ['Add a login endpoint', true, false],
  ['Fix the retry bug', true, false],
  ['Write code to parse durations and run pytest', true, true],
  ['Implementar parseDuration con pruebas', true, true],
  ['Corregir el error de redondeo', true, false],
  ['Crear un módulo de fechas', true, false],
  ['Escribir pruebas unitarias para el parser', true, true],
  ['Explain how the router decides', false, false],
  ['Review the architecture and report findings', false, false],
  ['Add jest specs for the cart', true, true],
  [null, false, false],
  ['   ', false, false]
]) {
  test(`14 goal rules detect "${goal}" (implementation ${implementation}, testing ${testing})`, () => {
    const needs = deriveGoalNeeds(goal);
    assert.equal(needs.implementation, implementation);
    assert.equal(needs.testing, testing);
  });
}

// --- 13: goal absent keeps today's repo-signal behavior -----------------------------------------------------------
test('13 goal absent: no goal rule fires, requirements stay untouched and the proposal keeps its repo-signal seats', async () => {
  const floor = (await pilotProfile()).roleRequirements;
  const applied = applyGoalNecessity(floor, { goal: null, quality: {} });
  assert.deepEqual(applied.requirements, floor);
  assert.deepEqual(applied.additions, []);
  const root = await repo({ 'README.md': '# x\n' });
  const legacy = await buildProjectProposal({ root, skills: [] });
  assert.deepEqual(legacy.seats.map(seat => seat.role), ['Builder', 'Reviewer', 'Documenter', 'Technical Lead', 'Quality Lead']);
  assert.deepEqual(legacy.dropped.map(entry => entry.role), ['Explorer', 'Security Reviewer', 'Deliverer', 'Execution Coordinator', 'Test Repro Runner', 'Delivery Coordinator']);
  assert.equal(legacy.necessity, undefined, 'a plain proposal call (no requirements, no goal) keeps its original shape');
  const planned = await planSeatNecessity({ root, goal: null, roleRequirements: floor });
  assert.ok(planned.necessity.every(entry => entry.source !== 'goal'), 'no necessity comes from a goal');
});

// --- 1: empty repository with an implementation goal ---------------------------------------------------------------
test('1 empty repo + implementation goal: Builder, Test Repro Runner, Reviewer, Technical Lead, Quality Lead are required and none is dropped', async () => {
  const root = await repo();
  const floor = (await pilotProfile()).roleRequirements.filter(entry => ['Explorer', 'Technical Lead'].includes(entry.role));
  const planned = await planSeatNecessity({ root, goal: GOAL, roleRequirements: floor });
  const required = planned.necessity.filter(entry => entry.required).map(entry => entry.role);
  for (const role of ['Builder', 'Test Repro Runner', 'Reviewer', 'Technical Lead', 'Quality Lead']) assert.ok(required.includes(role), `${role} is required`);
  const proposal = await buildProjectProposal({ root, goal: GOAL, roleRequirements: planned.requirements, skills: [] });
  for (const role of ['Builder', 'Test Repro Runner', 'Reviewer', 'Technical Lead', 'Quality Lead']) {
    assert.ok(proposal.seats.some(seat => seat.role === role), `${role} has a seat`);
    assert.ok(!proposal.dropped.some(entry => entry.role === role), `${role} is not dropped`);
  }
  const cellRoles = proposal.cells.flatMap(cell => cell.seats);
  assert.deepEqual([...cellRoles].sort(), proposal.seats.map(seat => seat.role).sort(), 'cells and seats list the same roles');
});

test('1 end to end: the pilot defect is gone, table, cells and dropped list agree after analyze with the goal', async t => {
  const { strategy, run } = await analyzed(t);
  assert.ok(Array.isArray(strategy.proposal.necessity), 'the necessity is stored on the proposal (additive field)');
  assert.ok(strategy.analysisInputs.roleRequirements.some(entry => entry.role === 'Builder' && entry.source === 'goal'), 'the goal-added Builder is part of the stored requirements');
  for (const key of ['projectTeam', 'phasePlan', 'activeRoles', 'roleCapabilities', 'qualityTeam', 'efficientTeam']) assert.ok(key in strategy, `existing field ${key} is kept`);
  const shown = await run('show', { json: true });
  const tableRoles = rolesOf(shown.result.team).filter(role => role !== 'Project Analyst');
  assert.ok(tableRoles.includes('Builder'), 'Builder is visible in the table');
  const cellRoles = strategy.proposal.cells.flatMap(cell => cell.seats);
  assert.deepEqual([...tableRoles].sort(), [...cellRoles].sort(), 'table and cells list the same roles');
  const droppedRoles = rolesOf(strategy.proposal.dropped);
  assert.deepEqual(droppedRoles.filter(role => tableRoles.includes(role)), [], 'no role is both listed and dropped');
  const text = (await run('show')).output;
  assert.doesNotMatch(text, /Reviewer: no files to review/);
  assert.doesNotMatch(text, /Test Repro Runner: no tests or test command found/);
});

// --- 2: Builder required without coding evidence ------------------------------------------------------------------
const row = (adapterId, score, price, extra = {}) => ({ adapterId, modelId: `${adapterId}-${score}`, intelligenceIndex: score / 2, codingIndex: score, gpqa: score / 100, hle: score / 100,
  priceInputPerMTok: price, priceOutputPerMTok: price, evidenceStatus: 'scored', accessMode: 'automatic', ...extra });
const noCoding = { codingIndex: null };
async function strategyFor(requirements, scoredAll) {
  return buildProjectStrategy({ fingerprint: 'fp', roleRequirements: requirements },
    { scoredAll, eligibility: { claude: { ok: true }, codex: { ok: true } }, registry: createCapabilityRegistry(), providerCapacity: null, teamShape: true },
    { model: { adapterId: 'codex', modelId: 'codex-80' } });
}
const BUILDER = { role: 'Builder', capabilities: ['coding', 'softwareExecution', 'terminalExecution', 'instructionFollowing'], reason: 'goal', source: 'goal' };

test('2 Builder required with zero coding evidence stays visible, with the selector reason, and is never launchable', async () => {
  const floor = (await pilotProfile()).roleRequirements;
  const strategy = await strategyFor([...floor, BUILDER], [row('codex', 80, .1, noCoding), row('codex', 75, .2, noCoding), row('claude', 79, 2, noCoding)]);
  const necessity = legacyNecessity({ ...strategy, projectGoal: GOAL });
  const composition = composeSeats({ necessity, strategy });
  const builder = composition.seats.find(seat => seat.role === 'Builder');
  assert.ok(builder, 'Builder is not absent');
  assert.ok(['provisional', 'unavailable'].includes(builder.state), `Builder is ${builder.state}`);
  assert.notEqual(builder.launchable, true);
  if (builder.state === 'unavailable') assert.match(builder.reasons.join(' '), /No model with a capability evaluation for this role is available/, 'the selector reason is shown');
  else for (const key of ['model', 'provider', 'source', 'confidence']) assert.ok(builder[key] !== undefined, `provisional carries ${key}`);
  // The seats the selector kept with an evidence gap are provisional, with model, source, confidence and reasons.
  const gap = composition.seats.filter(seat => seat.state === 'provisional');
  assert.ok(gap.length > 0, 'the selector kept evidence-gap seats');
  for (const seat of gap) {
    assert.ok(seat.model && seat.provider, `${seat.role} shows model and provider`);
    assert.ok(seat.source, `${seat.role} shows its source`);
    assert.ok('confidence' in seat, `${seat.role} shows its confidence`);
    assert.ok(seat.reasons.length > 0, `${seat.role} shows reasons`);
    assert.equal(seat.launchable, false);
  }
});

// --- 3 / 4: Test Repro Runner and Reviewer as conditional needs ---------------------------------------------------
test('3 Test Repro Runner is required without pre-existing tests, by the goal, with a conditional-need reason', async () => {
  const root = await repo();
  const base = (await pilotProfile()).roleRequirements.filter(entry => ['Explorer', 'Technical Lead'].includes(entry.role));
  const planned = await planSeatNecessity({ root, goal: GOAL, roleRequirements: base });
  const runner = planned.necessity.find(entry => entry.role === 'Test Repro Runner');
  assert.equal(runner.required, true);
  assert.equal(runner.source, 'goal');
  assert.match(runner.reasons.join(' '), /no tests exist yet/i);
  assert.ok(planned.requirements.some(entry => entry.role === 'Test Repro Runner' && entry.source === 'goal'));
});

test('4 Reviewer is required for future review of code, as a conditional need, and independent review is still enforced', async () => {
  const root = await repo();
  const base = (await pilotProfile()).roleRequirements.filter(entry => ['Explorer', 'Technical Lead'].includes(entry.role));
  const planned = await planSeatNecessity({ root, goal: GOAL, roleRequirements: base });
  const reviewer = planned.necessity.find(entry => entry.role === 'Reviewer');
  assert.equal(reviewer.required, true);
  assert.equal(reviewer.conditional, true);
  assert.match(reviewer.reasons.join(' '), /once code exists/i);
  const floor = (await pilotProfile()).roleRequirements;
  const strategy = await strategyFor([...floor, BUILDER], [row('codex', 80, .1), row('codex', 75, .2), row('claude', 79, 2), row('claude', 60, 1)]);
  const providerOf = role => strategy.projectTeam.find(entry => entry.role === role).model.adapterId;
  assert.notEqual(providerOf('Reviewer'), providerOf('Builder'), 'Reviewer is on another provider than Builder');
  await assert.rejects(() => strategyFor([...floor, BUILDER], [row('codex', 80, .1), row('codex', 75, .2)]), { code: 'reviewer_independence' });
});

// --- 5: exclusivity over many goals and repository signal sets -----------------------------------------------------
test('5 every catalog role is in exactly one state, over several goals and repository signal sets', async () => {
  const repos = [{}, { 'README.md': '# x\n', 'docs/guide.md': 'g\n', '.github/workflows/ci.yml': 'on: push\n' },
    { 'src/auth/login.js': '1\n', 'src/index.js': '1\n', 'test/a.test.js': '1\n', 'package.json': '{}\n' }];
  const goals = [null, GOAL, 'Corregir el error de login', 'Explain the design', 'Write pytest specs for the cart', 'Add a Dockerfile and a deploy pipeline'];
  const floor = (await pilotProfile()).roleRequirements;
  for (const files of repos) {
    const root = await repo(files);
    for (const goal of goals) {
      const planned = await planSeatNecessity({ root, goal, roleRequirements: floor });
      const seated = planned.requirements.map(entry => entry.role).filter(role => CATALOG_ROLES.includes(role));
      const strategy = {
        status: 'suggested', projectGoal: goal ?? undefined,
        projectTeam: seated.filter((_, index) => index % 3 !== 2).map((role, index) => ({ role, model: { adapterId: index % 2 ? 'claude' : 'codex', modelId: `m${index}` }, assignmentState: 'ready', decisionEvidence: { confidence: 'medium' },
          ...(index % 4 === 3 ? { evidenceGap: { capability: 'coding', kind: 'unmeasured', reason: 'x' } } : {}) })),
        unseatedRoles: seated.filter((_, index) => index % 3 === 2).map(role => ({ role, reason: 'No model with a capability evaluation for this role is available.' }))
      };
      const composition = composeSeats({ necessity: planned.necessity, strategy });
      const seen = composition.seats.map(seat => seat.role);
      assert.equal(new Set(seen).size, seen.length, `${JSON.stringify(goal)}: a role appears twice`);
      for (const seat of composition.seats) assert.ok(STATES.includes(seat.state), `${seat.role}: unknown state ${seat.state}`);
      for (const role of CATALOG_ROLES) assert.ok(seen.includes(role), `${role} is missing from the composition`);
      const necessityRequired = new Set(planned.necessity.filter(entry => entry.required).map(entry => entry.role));
      for (const seat of composition.seats) assert.equal(seat.state === 'dropped', !necessityRequired.has(seat.role), `${seat.role}: dropped must mean not required`);
    }
  }
  // A role the team seats is never dropped, whatever a stale necessity said.
  const stale = [{ role: 'Reviewer', cell: 'quality', required: false, source: 'signal', reasons: ['no files to review'] }];
  const composition = composeSeats({ necessity: stale, strategy: { projectTeam: [{ role: 'Reviewer', model: { adapterId: 'codex', modelId: 'm' }, assignmentState: 'ready' }] } });
  assert.deepEqual(composition.seats.map(seat => [seat.role, seat.state]), [['Reviewer', 'assigned']]);
});

// --- 6: provisional seats are visible, never launchable, never promoted --------------------------------------------
test('6 a provisional candidate is visible with model, source, confidence and reasons, and no launch is granted anywhere', async () => {
  const strategy = {
    status: 'suggested',
    projectTeam: [
      { role: 'Builder', model: { adapterId: 'codex', modelId: 'codex-80', displayName: 'Codex 80' }, assignmentState: 'ready', assignmentSource: 'recommended',
        standard: { version: '2026.11.14', generatedAt: '2026-11-14' }, decisionEvidence: { confidence: 'high', decisionType: 'efficient' }, reason: 'Standard list seat.' },
      { role: 'Reviewer', model: { adapterId: 'claude', modelId: 'claude-79' }, assignmentState: 'ready', evidenceGap: { capability: 'coding', kind: 'unmeasured', reason: 'No source measures coding.' },
        decisionEvidence: { confidence: 'high', decisionType: 'efficient' } },
      { role: 'Technical Lead', model: { adapterId: 'claude', modelId: 'claude-60' }, assignmentState: 'ready', decisionEvidence: { confidence: 'medium', decisionType: 'fallback' }, reason: 'leader unavailable' },
      { role: 'Explorer', model: { adapterId: 'codex', modelId: 'codex-75' }, assignmentState: 'ready', decisionEvidence: { confidence: 'medium', decisionType: 'efficient' } }
    ]
  };
  const before = structuredClone(strategy);
  const composition = seatCompositionOf(strategy);
  assert.deepEqual(strategy, before, 'composition never mutates the strategy');
  for (const role of ['Builder', 'Reviewer']) {
    const seat = composition.seats.find(entry => entry.role === role);
    assert.equal(seat.state, 'provisional', `${role} lacks qualifying evidence, even with high confidence`);
    assert.equal(seat.launchable, false);
    assert.ok(seat.model && seat.provider && seat.source && seat.reasons.length > 0);
  }
  assert.equal(stateOf(composition, 'Explorer'), 'assigned');
  assert.equal(stateOf(composition, 'Technical Lead'), 'assigned', 'a fallback decision of the unavailable leader does not withhold the usable fallback model');
  assert.doesNotMatch(JSON.stringify(composition), /launchPermitted/);
  const shown = await showStored({ ...strategy, bootstrapAnalyst: { adapterId: 'codex', modelId: 'codex-80' }, projectGoal: GOAL }, { json: true });
  assert.doesNotMatch(JSON.stringify(shown.result), /launchPermitted/);
  const builder = shown.result.team.find(entry => entry.role === 'Builder');
  assert.equal(builder.state, 'provisional');
  assert.equal(builder.launchable, false);
  const text = (await showStored({ ...strategy, bootstrapAnalyst: { adapterId: 'codex', modelId: 'codex-80' } })).output;
  assert.match(text, /Builder.*provisional/);
  assert.match(text, /not launchable/);
});

// --- 7: the cap of two persistent seats per model; Project Analyst is transitory and counted apart ----------------
test('7 at most two persistent seats per real model; Project Analyst is reported apart as transitory', async t => {
  const { strategy } = await analyzed(t);
  const composition = seatCompositionOf(strategy);
  assert.equal(MODEL_ROLE_CAP, 2);
  assert.deepEqual(composition.violations, []);
  for (const [key, roles] of Object.entries(composition.modelLoad)) {
    assert.ok(roles.length <= 2, `${key} holds ${roles.length} persistent seats`);
    assert.ok(!roles.includes('Project Analyst'), 'Project Analyst is not a persistent seat');
  }
  assert.ok(composition.transitory?.role === 'Project Analyst' && composition.transitory.model, 'Project Analyst is reported apart');
  assert.ok(!composition.seats.some(seat => seat.role === 'Project Analyst'));
  // The invariant check itself: three seats on one model are a violation, the transitory analyst on the same model is not.
  const three = ['Explorer', 'Technical Lead', 'Reviewer'].map(role => ({ role, model: { adapterId: 'codex', modelId: 'm' }, assignmentState: 'ready' }));
  const over = seatCompositionOf({ bootstrapAnalyst: { adapterId: 'codex', modelId: 'm' }, projectTeam: three });
  assert.equal(over.violations.length, 1);
  assert.equal(seatCompositionOf({ bootstrapAnalyst: { adapterId: 'codex', modelId: 'm' }, projectTeam: three.slice(0, 2) }).violations.length, 0);
});

// --- 8: the forecast follows the composition and labels conditional forecasts ------------------------------------
test('8 team show forecasts a needed seat recovering after reset but omits dropped seats', async () => {
  const blocked = await pilot();
  const runner = blocked.projectTeam.find(entry => entry.role === 'Test Repro Runner');
  const reset = new Date(NOW + 60_000).toISOString();
  const recovered = { role: runner.role, model: runner.model };
  const droppedRole = seatCompositionOf(blocked).seats.find(seat => seat.state === 'dropped').role;
  const dropped = { role: droppedRole, model: { adapterId: 'codex', modelId: 'stale-model' } };
  blocked.projectTeam = blocked.projectTeam.map(entry => entry === runner ? { ...entry, model: null, assignmentState: 'blocked', reason: 'Quota exhausted.' } : entry);
  blocked.phasePlan = { idealTeam: [recovered, dropped], phases: [
    { startsAt: new Date(NOW - 60_000).toISOString(), endsAt: reset, team: [{ role: runner.role, model: null, waitUntil: reset }] },
    { startsAt: reset, endsAt: null, team: [recovered, dropped] }
  ] };
  const shown = await showStored(blocked);
  assert.equal(shown.exitCode, 0);
  assert.equal(shown.result.team.find(entry => entry.role === runner.role).state, 'unavailable');
  assert.equal(stateOf(shown.result.composition, droppedRole), 'dropped');
  const forecast = shown.output.split('\n').find(line => line.includes('Current phase'));
  assert.match(forecast, /Current phase: 1\. Next change: .*Test Repro Runner: .*\(conditional forecast/);
  assert.ok(forecast.includes(`${runner.model.adapterId}/${runner.model.modelId}`));
  assert.doesNotMatch(forecast, /stale-model|none in this forecast/);
});

test('team show redacts a provider address before composing an evidence-gap reason', async () => {
  const address = 'provider-contact@example.test';
  const strategy = { status: 'suggested', projectTeam: [
    { role: 'Reviewer', model: { adapterId: 'claude', modelId: 'claude-79' }, assignmentState: 'ready',
      evidenceGap: { capability: 'coding', kind: 'relative', reason: `No coding result from ${address}` } }
  ] };
  const json = await showStored(strategy, { json: true });
  assert.equal(json.exitCode, 0);
  const seat = json.result.composition.seats.find(entry => entry.role === 'Reviewer');
  assert.equal(seat.state, 'provisional');
  assert.deepEqual(seat.reasons, ['evidence gap in coding: No coding result from [address]']);
  assert.ok(!json.output.includes(address));
  const shown = await showStored(strategy);
  assert.equal(shown.exitCode, 0);
  assert.match(shown.output, /Reviewer: provisional candidate .*evidence gap in coding: No coding result from \[address\]/);
  assert.ok(!shown.output.includes(address));
});

// --- 9: determinism ----------------------------------------------------------------------------------------------
test('9 the same snapshot and goal produce the same composition', async () => {
  const fixture = await pilot();
  assert.deepEqual(seatCompositionOf(fixture), seatCompositionOf(structuredClone(fixture)));
  const root = await repo({ 'README.md': '# x\n' });
  const floor = (await pilotProfile()).roleRequirements;
  const first = await planSeatNecessity({ root, goal: GOAL, roleRequirements: floor });
  const second = await planSeatNecessity({ root, goal: GOAL, roleRequirements: structuredClone(floor) });
  assert.deepEqual(first.necessity, second.necessity);
  assert.deepEqual(first.requirements, second.requirements);
  assert.deepEqual(composeSeats({ necessity: first.necessity, strategy: fixture }), composeSeats({ necessity: second.necessity, strategy: structuredClone(fixture) }));
});

// --- 10: not recovered ------------------------------------------------------------------------------------------
// The source test asserted that the Master Orchestrator line prints the selector's own blocked reason. The source hunk edited the inline
// `suggestedMasterOrchestrator` construction of team-cli.js, which no longer exists at this base: `team show` now builds that section with
// masterOrchestratorSection (default-preset.js, outside the DC5 surfaces). The hunk and its test are therefore not recovered here.

// --- 11: compatibility with team route and team default -------------------------------------------------------
test('11 team route over a seeded approved strategy reads the seated model and never routes a seat the team lacks', async t => {
  const { run, h, strategy } = await analyzed(t);
  // The two-model pool cannot hold every required seat under the cap; the seats left without a model are dropped from the team so it is approvable.
  await writeProjectStrategy(h.home, h.root, { ...strategy, projectTeam: strategy.projectTeam.filter(entry => entry.model), unseatedRoles: undefined });
  const approved = await run('approve', { yes: true, json: true });
  assert.equal(approved.exitCode, 0, JSON.stringify(approved.result));
  const { readTeamRoute } = await import('../src/global/team/routing-input-cache.js');
  const stored = await readProjectStrategy(h.home, h.root);
  const seat = stored.projectTeam.find(entry => entry.role === 'Builder');
  assert.ok(seat, 'the approved team keeps the Builder seat');
  const route = await readTeamRoute({ cwd: h.root, homeDir: h.home, role: 'Builder' });
  // The decision itself (ROUTED or STALE) depends on the routing-input cache of this offline world, not on this change; the seat identity is what the router reads.
  assert.ok(!('state' in route) && !('composition' in route), 'the router output carries no composition field');
  assert.equal(route.provider, seat.model.adapterId);
  assert.equal(route.model.modelId, seat.model.modelId);
  // A seat the team lacks is still refused by the unchanged router: the composition grants nothing.
  await assert.rejects(() => readTeamRoute({ cwd: h.root, homeDir: h.home, role: 'Explorer' }), { code: 'unknown_role' });
});

// --- 12: an old-format strategy (the pilot draft) still renders, now consistent --------------------------------
test('12 the pilot draft in its original shape renders team show in text and JSON with no role in two states', async () => {
  const fixture = await pilot();
  assert.equal(fixture.proposal.necessity, undefined, 'the fixture is the old shape: no necessity field');
  const text = await showStored(fixture);
  assert.equal(text.exitCode, 0);
  const json = await showStored(fixture, { json: true });
  assert.equal(json.exitCode, 0);
  for (const field of ['ok', 'action', 'strategyStatus', 'team', 'suggestedMasterOrchestrator', 'reform']) assert.ok(field in json.result, `existing field ${field} is kept`);
  const roles = rolesOf(json.result.team).filter(role => role !== 'Project Analyst');
  const droppedBlock = text.output.split('Dropped seats')[1] ?? '';
  for (const role of roles) assert.doesNotMatch(droppedBlock, new RegExp(`^- ${role}:`, 'm'), `${role} is in the table and in the dropped list`);
  const builder = json.result.team.find(entry => entry.role === 'Builder');
  assert.ok(builder, 'Builder, required by the stored goal, is visible');
  assert.equal(builder.state, 'unavailable');
  assert.match(text.output, /Builder .*unavailable/);
  assert.equal(JSON.stringify(json.result).includes('launchPermitted'), false);
  assert.ok(Array.isArray(json.result.composition.seats));
  assert.ok(json.result.composition.seats.every(seat => STATES.includes(seat.state)));
});

// --- previous behavior still holds ---------------------------------------------------------------------------------
// The commands below share the code this change touches (team-cli table and forecast, the proposal, the structural withheld reason).
async function seatedStrategy() {
  const floor = (await pilotProfile()).roleRequirements;
  return strategyFor(floor, [row('codex', 80, .1), row('codex', 75, .2), row('claude', 79, 2), row('claude', 60, 1)]);
}

test('previous behavior: team show and team approve over a fully seated draft print the same table, with no state marker', async () => {
  const strategy = await seatedStrategy();
  const shown = await showStored({ ...strategy, status: 'suggested' });
  const json = await showStored({ ...strategy, status: 'suggested' }, { json: true });
  assert.equal(shown.exitCode, 0);
  assert.doesNotMatch(shown.output, /\(provisional|\(unavailable|not launchable/);
  const tableLines = shown.output.split('\n').filter(line => /^(Explorer|Technical Lead|Reviewer|Quality Lead|Test Repro Runner)\s/.test(line));
  assert.equal(tableLines.length, strategy.projectTeam.length);
  for (const line of tableLines) assert.match(line, /\sdraft$/, 'the status column is the original one');
  for (const entry of json.result.team.filter(item => item.role !== 'Project Analyst')) {
    for (const key of ['role', 'model', 'provider', 'status']) assert.ok(key in entry, `row field ${key} is kept`);
    assert.equal(entry.status, 'draft');
    assert.equal(entry.state, 'assigned');
    assert.equal(entry.launchable, undefined);
  }
  const approve = await showStored({ ...strategy, status: 'suggested' }, { teamAction: 'approve' });
  assert.equal(approve.exitCode, 0);
  for (const line of tableLines) assert.ok(approve.output.includes(line), `the approve preview prints ${line.split(/\s+/)[0]} as before`);
});

test('previous behavior: team plan keeps its forecast sentence without the conditional label', async () => {
  const fixture = await pilot();
  const home = await tmp('ma53-home-');
  const root = await repo();
  await writeProjectStrategy(home, root, fixture);
  const outputs = [];
  const getService = async () => ({ rebuildProjectTeam: async () => ({ phasePlan: fixture.phasePlan }) });
  await runTeamCli({ teamAction: 'plan', cwd: root }, { homeDir: home, env: {}, resolveRoot: async () => root, getService, now: () => NOW, log: text => outputs.push(text) });
  assert.match(outputs.at(-1), /^Current phase: 1\. Next change: /);
  assert.doesNotMatch(outputs.at(-1), /conditional forecast/);
});

test('previous behavior: the structural withheld reason of a default team seat is unchanged and also reads a stored seat', () => {
  assert.equal(structuralWithheldReason({ standard: { version: 'v' }, primary: {} }), 'standard_list_without_aptitude');
  assert.equal(structuralWithheldReason({ primary: { evidenceStatus: 'unscored' } }), 'capability_unscored');
  assert.equal(structuralWithheldReason({ model: { evidenceStatus: 'unscored' } }), 'capability_unscored');
  assert.equal(structuralWithheldReason({ primary: { evidenceStatus: 'scored' }, decisionEvidence: { decisionType: 'fallback' } }), 'below_role_floor');
  assert.equal(structuralWithheldReason({ primary: { evidenceStatus: 'scored' }, decisionEvidence: { decisionType: 'efficient' } }), null);
  assert.equal(structuralWithheldReason(undefined), null);
});

test('previous behavior: a proposal built without requirements and without a goal keeps its original seats and stores no necessity', async () => {
  const root = await repo({ 'README.md': '# x\n', 'src/a.js': '1\n' });
  const proposal = await buildProjectProposal({ root, skills: [] });
  assert.equal(proposal.necessity, undefined);
  assert.deepEqual(proposal.seats.map(seat => seat.role).sort(), proposal.cells.flatMap(cell => cell.seats).sort());
  assert.ok(proposal.seats.every(seat => seat.source === 'signal'));
});
