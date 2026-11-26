// MA30-A: a user with no Artificial Analysis data assigns models with verified access by hand, approves the team,
// and the product keeps saying that capability is unverified. Offline: no provider process, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { harness } from './helpers/setup-harness.js';
import { readProjectStrategy, writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { tree } from './team-route-fixture.test.js';
import { parseArgs } from '../src/cli.js';
import { applyProjectTeamOverride, resetProjectTeamAssignment, assertCompatibleProjectTeam } from '../src/global/team/project-strategy.js';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { readTeamRoute, writeRoutingInputCache } from '../src/global/team/routing-input-cache.js';
import { appendRoutingTrace } from '../src/global/team/routing-trace.js';
import { isCapabilityAcknowledged } from '../src/global/intelligence/role-aptitude-selection.js';

const unscored = (adapterId, modelId, entitlement = 'not_applicable') => ({
  adapterId, modelId, displayName: modelId, candidateKey: `${adapterId}::${modelId}`, accessMode: 'automatic',
  evidenceStatus: 'unscored', entitlement, lifecycle: 'current'
});
const ROLES = ['Technical Lead', 'Quality Lead'];
const PROFILE = {
  projectName: 'repo', stack: ['Node.js'], architecture: { pattern: 'x' }, quality: { buildCommand: null, testCommand: null, lintCommand: null, typeCheckCommand: null },
  hotspots: [], workflowCapabilities: [], risks: [], fingerprint: 'fp-1',
  roleRequirements: [...ROLES, 'Explorer', 'Documenter'].map(role => ({ role, capabilities: ['reasoning'], reason: '' }))
};
const ANALYSIS = JSON.stringify({
  architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
  recommendedRoleNeeds: ROLES.map(role => ({ role, capabilities: ['reasoning'], reason: 'needs a lead', evidence: ['src/app.js'] })),
  uncertainties: [], evidenceReferences: ['src/app.js']
});

/** No Artificial Analysis data and no probe evidence: every model is unscored, access is verified for all of them. */
export async function noAaHome(t, { models = [unscored('codex', 'cx-lead'), unscored('codex', 'cx-test'), unscored('claude', 'claude-sonnet-2-4', 'allowed')], serviceDeps = {} } = {}) {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: {
    recoverRuns: async () => {}, computeProjectProfile: async () => PROFILE,
    createBootstrapAnalyzerAdapter: () => ({ checkEligibility: async () => ({ eligible: true, isolation: 'verified' }), analyze: async () => ({ status: 'answered', answer: ANALYSIS }) }),
    ...serviceDeps } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  Object.assign(h.modelIntelligence, { scoredAll: [], manualSelectionScoredPool: [], unscoredModels: models,
    eligibility: { codex: { ok: true }, claude: { ok: true } }, registry: createCapabilityRegistry(),
    // Access policy: an absent Claude entry is no evidence, so a Claude model marked allowed carries a confirmed entry.
    claudeEntitlement: Object.fromEntries(models.filter(m => m.adapterId === 'claude' && m.entitlement === 'allowed').map(m => [m.modelId, { status: 'allowed', reason: null }])) });
  const plan = await h.ops.planSetup({ action: 'run_analysis', analyzerKey: 'codex::cx-lead' });
  assert.equal(plan.decision, 'READY');
  await h.ops.runAnalysis({ confirmationTarget: plan.confirmationTarget });
  const lines = [];
  const run = async (teamAction, extra = {}) => {
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, env: {}, getService: () => h.service, log: text => lines.push(text) });
      return { result, output: lines.at(-1), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  };
  return { ...h, run, lines, models, strategy: () => readProjectStrategy(h.home, h.root) };
}


const assign = (h, role, model, extra = {}) => h.run('assign', { role, model, ...extra });
const seat = (strategy, role) => strategy.projectTeam.find(entry => entry.role === role);
async function assignBoth(h) {
  await assign(h, 'Technical Lead', 'cx-lead', { yes: true });
  await assign(h, 'Quality Lead', 'claude-sonnet-2-4', { yes: true });
}
const ack = (role, model, extra = {}) => ({ role, model, assignmentState: 'ready', assignmentSource: 'override', fallback: null,
  overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role, adapterId: model.adapterId, modelId: model.modelId } }, ...extra });

// ---- R1 ------------------------------------------------------------------------------------------------------------

test('MA30-A R1: assign is a registered team action and its preview changes nothing', async t => {
  const { options } = parseArgs(['team', 'assign', '--role', 'Technical Lead', '--model', 'cx-lead', '--yes']);
  assert.equal(options.teamAction, 'assign');
  assert.equal(options.role, 'Technical Lead');
  assert.equal(options.model, 'cx-lead');
  const h = await noAaHome(t);
  const before = [await tree(h.home), await tree(h.root)];
  const preview = await assign(h, 'Technical Lead', 'cx-lead');
  assert.equal(preview.exitCode, 0);
  assert.equal(preview.result.applied, false);
  assert.match(preview.output, /Now: no model/);
  assert.match(preview.output, /New: cx-lead \(codex\)/);
  assert.match(preview.output, /Preview only\. Run kairo team assign --role "Technical Lead" --model cx-lead --yes to apply\./);
  assert.deepEqual([await tree(h.home), await tree(h.root)], before);
});

test('MA30-A R1: --yes applies exactly that role and that model through the existing override, by id or by candidate key', async t => {
  const h = await noAaHome(t);
  const done = await assign(h, 'Technical Lead', 'codex::cx-test', { yes: true });
  assert.equal(done.exitCode, 0);
  assert.equal(done.result.applied, true);
  const strategy = await h.strategy();
  assert.equal(seat(strategy, 'Technical Lead').model.modelId, 'cx-test');
  assert.equal(seat(strategy, 'Technical Lead').assignmentSource, 'override');
  assert.equal(seat(strategy, 'Quality Lead').model, null, 'no other role changes');
  assert.equal(strategy.status, 'suggested');
});

test('MA30-A R1: unknown role, unknown model, ambiguous model, denied access and an approved team are refused with a next step', async t => {
  const dup = [unscored('codex', 'cx-lead'), unscored('codex', 'same-id'), unscored('claude', 'same-id', 'allowed'), unscored('claude', 'cl-denied', 'denied')];
  const h = await noAaHome(t, { models: dup });
  const refused = async (role, model, code, pattern) => {
    const out = await assign(h, role, model, { yes: true });
    assert.equal(out.exitCode, 1, `${role}/${model}`);
    assert.equal(out.result.code, code);
    assert.match(out.output, pattern);
  };
  await refused('Nobody', 'cx-lead', 'role_unknown', /not part of this project's team\. Run kairo team show/);
  await refused('Technical Lead', 'nothing-like-it', 'candidate_unavailable', /Run kairo team show to see the models you can assign\./);
  await refused('Technical Lead', 'same-id', 'candidate_ambiguous', /codex::same-id, claude::same-id|claude::same-id, codex::same-id.*candidate key/);
  await refused('Technical Lead', 'claude::cl-denied', 'access_denied', /Run kairo team show/);
  const unchanged = await h.strategy();
  assert.equal(seat(unchanged, 'Technical Lead').model, null);
  const missing = await assign(h, 'Technical Lead', undefined, { yes: true });
  assert.equal(missing.result.code, 'assign_arguments');
  await assign(h, 'Technical Lead', 'cx-lead', { yes: true });
  await assign(h, 'Quality Lead', 'codex::same-id', { yes: true });
  const ap = await h.run('approve', { yes: true });
  assert.equal(ap.result.ok, true, ap.output);
  const approved = await assign(h, 'Quality Lead', 'cx-lead', { yes: true });
  assert.equal(approved.result.code, 'strategy_not_draft');
  assert.match(approved.output, /only change while the team is a draft; this one is active\. Run kairo team show\./);
});

// ---- R2 ------------------------------------------------------------------------------------------------------------

test('MA30-A R2: preview and apply say capability is unverified, and the record is written only by that assignment', async t => {
  const h = await noAaHome(t);
  const before = await h.strategy();
  assert.ok(before.projectTeam.every(entry => !entry.overrideEvidence), 'formation writes no acknowledgement');
  const words = /Capability is unverified for cx-lead in Technical Lead: no capability evaluation is available for this role\. The assignment is your decision and gives no capability credit\./;
  const preview = await assign(h, 'Technical Lead', 'cx-lead');
  assert.match(preview.output, words);
  assert.equal(preview.result.capability, 'unverified');
  assert.equal((await h.strategy()).projectTeam.find(e => e.role === 'Technical Lead').overrideEvidence, null);
  const applied = await assign(h, 'Technical Lead', 'cx-lead', { yes: true });
  assert.match(applied.output, words);
  const entry = seat(await h.strategy(), 'Technical Lead');
  assert.equal(entry.overrideEvidence.capabilityAcknowledged, true);
  assert.deepEqual(entry.overrideEvidence.acknowledgedModel, { role: 'Technical Lead', adapterId: 'codex', modelId: 'cx-lead' });
  assert.equal(isCapabilityAcknowledged(entry), true);
  assert.equal(seat(await h.strategy(), 'Quality Lead').overrideEvidence, null, 'only the assigned role');
});

test('MA30-A R2: a different model replaces the record, resetting the seat removes it, and the record never covers another model', async t => {
  const h = await noAaHome(t);
  await assign(h, 'Technical Lead', 'cx-lead', { yes: true });
  await assign(h, 'Technical Lead', 'cx-test', { yes: true });
  const entry = seat(await h.strategy(), 'Technical Lead');
  assert.deepEqual(entry.overrideEvidence.acknowledgedModel, { role: 'Technical Lead', adapterId: 'codex', modelId: 'cx-test' });
  assert.equal(isCapabilityAcknowledged({ ...entry, model: { ...entry.model, modelId: 'cx-lead' } }), false);
  const reset = resetProjectTeamAssignment(await h.strategy(), 'Technical Lead');
  assert.equal(seat(reset, 'Technical Lead').overrideEvidence, null);
  assert.equal(seat(reset, 'Technical Lead').assignmentSource, 'recommended');
  const verified = applyProjectTeamOverride(await h.strategy(), 'Quality Lead', { candidateKey: 'codex::scored', adapterId: 'codex', modelId: 'scored', evidenceStatus: 'scored' });
  assert.equal(seat(verified, 'Quality Lead').overrideEvidence.capabilityAcknowledged, undefined, 'a model with an evaluation needs no acknowledgement');
});

test('MA30-A R2: rebuild and approval keep the user record and write no acknowledgement for a seat the user did not assign', async t => {
  const h = await noAaHome(t);
  await assign(h, 'Technical Lead', 'cx-lead', { yes: true });
  await h.run('rebuild', { yes: true });
  const afterRebuild = await h.strategy();
  assert.equal(isCapabilityAcknowledged(seat(afterRebuild, 'Technical Lead')), true, 'the user record is kept');
  assert.equal(seat(afterRebuild, 'Quality Lead').overrideEvidence, null);
  await assign(h, 'Quality Lead', 'claude-sonnet-2-4', { yes: true });
  await h.run('approve', { yes: true });
  assert.deepEqual(Object.keys(seat(await h.strategy(), 'Technical Lead').overrideEvidence).sort(),
    ['accessMode', 'acknowledgedModel', 'available', 'capabilityAcknowledged', 'entitlement', 'entitlementReason', 'evidenceStatus', 'roleEvaluation']);
});

test('MA30-A R2: the setup read and plan operations seat no unscored model and write no acknowledgement', async t => {
  const h = await noAaHome(t);
  const before = [await tree(h.home), await tree(h.root)];
  const setup = await h.ops.setup();
  assert.equal(setup.strategyStatus, 'draft');
  const plan = await h.ops.planSetup({ action: 'run_analysis', analyzerKey: 'codex::cx-lead' });
  assert.equal(plan.decision, 'READY');
  const approval = await h.ops.planSetup({ action: 'approve_team' });
  assert.equal(approval.decision, 'READY');
  assert.deepEqual([await tree(h.home), await tree(h.root)], before, 'nothing is written');
  const draft = await h.strategy();
  assert.ok(draft.projectTeam.every(entry => entry.model === null && entry.overrideEvidence === null));
  // Re-running the analysis the setup recommends (a real write) forms the same blocked seats: it never acknowledges anything.
  await h.ops.runAnalysis({ confirmationTarget: plan.confirmationTarget });
  assert.ok((await h.strategy()).projectTeam.every(entry => entry.model === null && !entry.overrideEvidence));
});

// ---- R3 ------------------------------------------------------------------------------------------------------------

test('MA30-A R3: approval accepts acknowledged manual seats, and nothing else about the approval changed', async t => {
  const h = await noAaHome(t);
  const blocked = await h.run('approve', { yes: true });
  assert.equal(blocked.result.code, 'approval_blocked', 'blocked lead seats still block');
  assert.ok(blocked.result.reasons.some(reason => /Technical Lead: missing assignment/.test(reason)), blocked.output);
  await assignBoth(h);
  const approved = await h.run('approve', { yes: true });
  assert.equal(approved.exitCode, 0, approved.output);
  assert.equal((await h.strategy()).status, 'active');
});

const approvalReasons = async (h, mutate) => {
  await assignBoth(h);
  const draft = await h.strategy();
  await writeProjectStrategy(h.home, h.root, mutate(draft));
  const out = await h.service.approveProjectStrategy({ cwd: h.root });
  return out.ok === false ? out.reasons.join('\n') : 'APPROVED';
};

test('MA30-A R3: every other blocker still blocks a team that holds an acknowledged manual seat', async t => {
  const swap = (draft, role, change) => ({ ...draft, projectTeam: draft.projectTeam.map(entry => entry.role === role ? { ...entry, ...change } : entry) });
  // The acknowledgement covers the model it was given for and nothing else: a different model in the seat is unverified again.
  assert.match(await approvalReasons(await noAaHome(t), d => swap(d, 'Technical Lead', { model: { ...seat(d, 'Technical Lead').model, modelId: 'cx-test' } })), /Technical Lead: capability_unverified/);
  // Availability and access.
  const down = await noAaHome(t);
  Object.assign(down.modelIntelligence, { eligibility: { codex: { ok: false, reason: 'codex sandbox unavailable' }, claude: { ok: true } } });
  assert.match(await approvalReasons(down, d => d), /Technical Lead: .*unavailable|Technical Lead: .*codex sandbox unavailable/i);
  const lost = await noAaHome(t);
  Object.assign(lost.modelIntelligence, { claudeEntitlement: { 'claude-sonnet-2-4': { status: 'denied', reason: 'plan denies it' } } });
  assert.match(await approvalReasons(lost, d => d), /Quality Lead: .*(denied|plan denies it)/i);
  // Empty team, blocked mandatory seat, missing assignment.
  assert.match(await approvalReasons(await noAaHome(t), d => ({ ...d, projectTeam: [] })), /projectTeam is empty/);
  assert.match(await approvalReasons(await noAaHome(t), d => swap(d, 'Quality Lead', { model: null, assignmentState: 'blocked', overrideEvidence: null, assignmentSource: 'recommended' })), /Quality Lead: missing assignment/);
  assert.match(await approvalReasons(await noAaHome(t), d => swap(d, 'Quality Lead', { assignmentState: 'blocked' })), /Quality Lead: assignment blocked/);
});

test('MA30-A R3: role class, one provider for Builders and Reviewer independence still throw with an acknowledged seat in the team', () => {
  const lead = (role, adapterId) => ack(role, { adapterId, modelId: `${adapterId}-u`, evidenceStatus: 'unscored' });
  const models = ['codex', 'claude'].map(adapterId => ({ adapterId, modelId: `${adapterId}-u`, evidenceStatus: 'unscored' }));
  const builder = adapterId => ({ role: 'Builder', model: { adapterId, modelId: `${adapterId}-b` }, assignmentState: 'ready' });
  const code = team => { try { assertCompatibleProjectTeam({ projectTeam: team }, [...models, { adapterId: 'codex', modelId: 'codex-b' }, { adapterId: 'claude', modelId: 'claude-b' }], null, null, 'default', ['codex', 'claude']); return null; } catch (error) { return error.code; } };
  assert.equal(code([lead('Quality Lead', 'claude'), builder('codex')]), null, 'independent provider passes');
  assert.equal(code([lead('Quality Lead', 'codex'), builder('codex')]), 'reviewer_independence');
  assert.equal(code([lead('Quality Lead', 'claude'), builder('codex'), { ...builder('claude'), role: 'Builder' }]), 'reviewer_independence');
  assert.equal(code([ack('Frontier Authority', { adapterId: 'codex', modelId: 'codex-u', evidenceStatus: 'unscored' })]), 'role_incompatible', 'an unscored model never holds an authority seat');
});

// ---- R4 / R5 -------------------------------------------------------------------------------------------------------

test('MA30-A R4/R5: show lists blocked seats and roles without a seat with the assignable models and the command, text and JSON', async t => {
  const h = await noAaHome(t);
  const shown = await h.run('show');
  for (const role of ['Technical Lead', 'Quality Lead']) {
    assert.ok(shown.output.includes(`${role}: capability unverified (no model assigned)`), shown.output);
    assert.ok(shown.output.includes(`kairo team assign --role "${role}" --model MODEL`));
  }
  assert.ok(shown.output.includes('Explorer: capability unverified (no seat). No model with a capability evaluation for this role is available.'));
  for (const model of ['- claude-sonnet-2-4 (claude)', '- cx-lead (codex)', '- cx-test (codex)']) assert.ok(shown.output.includes(model), shown.output);
  assert.match(shown.output, /No capability evaluation is available for this role\./);
  assert.match(shown.output, /Select a model manually with kairo team assign --role Explorer --model MODEL, or leave the role unassigned\./);
  const json = (await h.run('show', { json: true })).result;
  assert.deepEqual(json.unassigned.map(row => [row.role, row.kind]), [['Technical Lead', 'no_model'], ['Quality Lead', 'no_model'], ['Explorer', 'no_seat']]);
  assert.deepEqual(json.unassigned[0].assignable.map(m => m.candidateKey), ['claude::claude-sonnet-2-4', 'codex::cx-lead', 'codex::cx-test']);
  assert.equal(json.unassigned[0].command, 'kairo team assign --role "Technical Lead" --model MODEL');
});

test('MA30-A R4: with no model of verified access the seat says so and names the verification step', async t => {
  const h = await noAaHome(t);
  Object.assign(h.modelIntelligence, { unscoredModels: [unscored('claude', 'claude-haiku-2-5', 'unverified')], analystUnscoredModels: [unscored('claude', 'claude-haiku-2-5', 'unverified')], eligibility: { codex: { ok: true }, claude: { ok: true } },
    claudeEntitlement: { 'claude-haiku-2-5': { status: 'unverified', reason: 'no plan evidence' } } });
  const shown = await h.run('show');
  assert.match(shown.output, /No model with verified access can be assigned to Technical Lead yet\./);
  assert.match(shown.output, /To check model access: kairo team verify-access --refresh\./);
  assert.match(shown.output, /model calls count against your plan or credits/);
  assert.deepEqual((await h.run('show', { json: true })).result.unassigned[0].assignable, []);
});

test('MA30-A R4/R5: a role without a seat can be assigned through the same override, joins the team and leaves the list; approval never required it', async t => {
  const h = await noAaHome(t);
  await assignBoth(h);
  assert.equal((await h.run('approve', { yes: false })).exitCode, 0, 'approval preview does not need the unseated role');
  const given = await assign(h, 'Explorer', 'cx-test', { yes: true });
  assert.equal(given.exitCode, 0, given.output);
  const strategy = await h.strategy();
  assert.equal(seat(strategy, 'Explorer').model.modelId, 'cx-test');
  assert.equal(isCapabilityAcknowledged(seat(strategy, 'Explorer')), true);
  assert.equal(strategy.unseatedRoles, undefined);
  assert.equal((await h.run('show', { json: true })).result.unassigned, undefined);
  const back = resetProjectTeamAssignment(strategy, 'Explorer');
  assert.deepEqual(back.unseatedRoles.map(row => row.role), ['Explorer']);
  assert.equal(seat(back, 'Explorer'), undefined);
  assert.equal((await h.run('approve', { yes: true })).exitCode, 0);
});

test('MA30-A R4: show marks acknowledged manual seats in a draft and in an approved team', async t => {
  const h = await noAaHome(t);
  await assignBoth(h);
  const draft = await h.run('show');
  assert.match(draft.output, /Technical Lead\s+cx-lead\s+codex\s+draft \(capability unverified, manual\)/);
  assert.ok(draft.output.includes('Technical Lead: capability unverified for cx-lead. You assigned it manually; no capability evaluation exists for this role and it gives no capability credit.'));
  const rows = (await h.run('show', { json: true })).result.team;
  assert.deepEqual(rows.filter(r => r.capability).map(r => [r.role, r.capability, r.assignmentSource]), [['Technical Lead', 'unverified', 'override'], ['Quality Lead', 'unverified', 'override']]);
  await h.run('approve', { yes: true });
  const approved = await h.run('show');
  assert.match(approved.output, /Quality Lead\s+claude-sonnet-2-4\s+claude\s+approved \(capability unverified, manual\)/);
});

test('MA30-A R4: a team with no such seat prints and returns exactly what it did before', async t => {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const lines = [];
  const run = async (teamAction, extra = {}) => runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, env: {}, getService: () => h.service, log: x => lines.push(x) });
  const plan = await h.ops.planSetup({ action: 'run_analysis', analyzerKey: (await h.ops.setup()).analyzers.find(a => a.recommended && a.available).candidateKey });
  await h.ops.runAnalysis({ confirmationTarget: plan.confirmationTarget });
  await run('show');
  const json = await run('show', { json: true });
  assert.doesNotMatch(lines[0], /capability|assign|no seat/i);
  assert.equal(json.unassigned, undefined);
  assert.ok(json.team.every(row => row.capability === undefined && row.assignmentSource === undefined && /^draft$/.test(row.status)));
});

// ---- R6 ------------------------------------------------------------------------------------------------------------

const un = (modelId, adapterId = 'codex') => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', evidenceStatus: 'unscored' });
const sc = (modelId, adapterId, index = 40) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: index, codingIndex: 90, gpqa: .8, hle: .7, priceInputPerMTok: 1, priceOutputPerMTok: 1, utility: 5 });
const ROUTE_MODELS = [un('cx-lead'), sc('codex-alt', 'codex'), sc('claude-alt', 'claude')];
const routeOf = (team, { role = 'Technical Lead', eligibility = { codex: { ok: true }, claude: { ok: true } }, providerCapacity = {}, models = ROUTE_MODELS, pool, extra = {} } = {}) =>
  resolveProjectRoute({ role, strategy: { status: 'active', approvedAt: 'a', profileFingerprint: 'fp', orchestrator: { source: 'host' }, projectTeam: team }, models, eligibility, providerCapacity, modelEntitlement: { claude: Object.fromEntries(models.filter(m => m.adapterId === 'claude').map(m => [m.modelId, { status: 'allowed', reason: null }])) }, ...(pool ? { pool } : {}), ...extra });
const LEAD = { adapterId: 'codex', modelId: 'cx-lead', displayName: 'cx-lead', accessMode: 'automatic' };

test('MA30-A R6: an acknowledged seat routes to exactly its model, with the unverified and manual statement, never replaced by a pool or tier band', () => {
  const route = routeOf([ack('Technical Lead', LEAD)], { pool: [sc('codex-alt', 'codex'), sc('claude-alt', 'claude')] });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'cx-lead');
  assert.equal(route.assignmentSource, 'override');
  assert.equal(route.capability, 'unverified');
  assert.match(route.why, /Capability is unverified for cx-lead in Technical Lead: this is your manual assignment and it gives no capability credit\./);
  const plain = routeOf([{ ...ack('Technical Lead', LEAD), overrideEvidence: { accessMode: 'automatic' } }], { pool: [sc('codex-alt', 'codex')] });
  assert.notEqual(plain.model?.modelId, 'cx-lead', 'without the acknowledgement an unverified model is still replaced or refused');
  assert.equal(plain.capability, undefined);
  const forged = routeOf([ack('Technical Lead', { ...LEAD, modelId: 'cx-other' }, { overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Technical Lead', adapterId: 'codex', modelId: 'cx-lead' } } })],
    { models: [...ROUTE_MODELS, un('cx-other')] });
  assert.notEqual(forged.model?.modelId, 'cx-other', 'the record covers only the model it names');
});

test('MA30-A R6: when the model cannot run the route waits or is refused with the reason, never another model', () => {
  const team = [ack('Technical Lead', LEAD)];
  const ineligible = routeOf(team, { eligibility: { codex: { ok: false, reason: 'codex sandbox unavailable' }, claude: { ok: true } } });
  assert.notEqual(ineligible.decision, 'ROUTED');
  assert.match(ineligible.why, /codex sandbox unavailable|not currently eligible/);
  const exhausted = routeOf(team, { providerCapacity: { codex: { quotaRemainingPercent: 0 } } });
  assert.notEqual(exhausted.decision, 'ROUTED');
  assert.equal(exhausted.model, null);
  const lost = routeOf(team, { extra: { modelEntitlement: { codex: { 'cx-lead': { status: 'denied', reason: 'access lost' } } } } });
  assert.notEqual(lost.decision, 'ROUTED');
  assert.match(lost.why, /access lost|not currently entitled/);
  const builder = { role: 'Builder', model: { adapterId: 'codex', modelId: 'codex-alt', accessMode: 'automatic' }, assignmentSource: 'recommended' };
  const reviewer = routeOf([builder, ack('Quality Lead', LEAD)], { role: 'Quality Lead' });
  assert.notEqual(reviewer.decision, 'ROUTED', 'a Reviewer seat on a Builder provider is refused, not moved');
  assert.match(reviewer.why, /different provider than every Builder/);
});

// ---- R7 ------------------------------------------------------------------------------------------------------------

test('MA30-A R7: a launch through an acknowledged seat records override and capabilityUsed unverified; other launches keep their values', async t => {
  const h = await noAaHome(t);
  await assignBoth(h);
  await h.run('approve', { yes: true });
  const trace = input => appendRoutingTrace(h.home, h.root, { source: 'hook', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: input.selectedProvider, model: input.selectedModel, evidence: 'requested' }, ...input });
  const through = await trace({ role: 'Technical Lead', selectedProvider: 'codex', selectedModel: 'cx-lead' });
  assert.equal(through.override, true);
  assert.equal(through.capabilityUsed, 'unverified');
  const other = await trace({ role: 'Technical Lead', selectedProvider: 'codex', selectedModel: 'cx-test' });
  assert.equal(other.override, false);
  assert.equal(other.capabilityUsed, 'unknown');
  const denied = await trace({ role: 'Technical Lead', selectedProvider: 'codex', selectedModel: 'cx-lead', routingDecision: { kind: 'denied', code: 'X' } });
  assert.equal(denied.override, false);
  const forged = await trace({ role: 'Explorer', selectedProvider: 'codex', selectedModel: 'cx-lead', override: false, capabilityUsed: 'verified' });
  assert.equal(forged.capabilityUsed, 'verified', 'a role without an acknowledged seat keeps what the caller declared');
  const verifiedSeat = await h.strategy();
  await writeProjectStrategy(h.home, h.root, { ...verifiedSeat, projectTeam: verifiedSeat.projectTeam.map(entry => entry.role === 'Technical Lead' ? { ...entry, overrideEvidence: { ...entry.overrideEvidence, capabilityAcknowledged: undefined } } : entry) });
  const plain = await trace({ role: 'Technical Lead', selectedProvider: 'codex', selectedModel: 'cx-lead' });
  assert.equal(plain.override, false);
  assert.equal(plain.capabilityUsed, 'unknown');
});

// ---- R9 ------------------------------------------------------------------------------------------------------------

async function routedWorld(t) {
  const h = await noAaHome(t);
  await assignBoth(h);
  await h.run('approve', { yes: true });
  const strategy = await h.strategy();
  const models = [unscored('codex', 'cx-lead'), unscored('codex', 'cx-test'), unscored('claude', 'claude-sonnet-2-4')].map(({ entitlement, lifecycle, ...m }) => m);
  await writeRoutingInputCache(h.home, h.root, { generatedAt: Date.now(), approvedAt: strategy.approvedAt, roles: { 'Technical Lead': { pool: [] }, 'Quality Lead': { pool: [] } },
    eligibility: { codex: { ok: true }, claude: { ok: true } }, modelEntitlement: { claude: { 'claude-sonnet-2-4': { status: 'allowed', reason: null } } }, providerCapacity: { codex: { quotaRemainingPercent: 60 }, claude: { quotaRemainingPercent: 60 } }, models, registry: null });
  return { h, strategy };
}

test('MA30-A R12: the route for an acknowledged seat answers that model with the unverified note', async t => {
  const { h } = await routedWorld(t);
  const route = await readTeamRoute({ role: 'Technical Lead', cwd: h.root, homeDir: h.home, admissionContract: 1 });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'cx-lead');
  assert.equal(route.capability, 'unverified');
  assert.match(route.why, /Capability is unverified for cx-lead in Technical Lead/);
});

test('MA30-A R9: a role with an acknowledged seat has an authorized route; a role with no seat is still unknown to the route', async t => {
  const { h } = await routedWorld(t);
  const seated = await readTeamRoute({ role: 'Quality Lead', cwd: h.root, homeDir: h.home, admissionContract: 1 });
  assert.equal(seated.decision, 'ROUTED');
  await assert.rejects(readTeamRoute({ role: 'Explorer', cwd: h.root, homeDir: h.home, admissionContract: 1 }), { code: 'unknown_role' });
});

// ---- R10 -----------------------------------------------------------------------------------------------------------

test('MA30-A R10: rebuild keeps still-valid manual assignments, and reports role, model and reason for one that lost access', async t => {
  const h = await noAaHome(t);
  await assignBoth(h);
  const kept = await h.run('rebuild');
  assert.match(kept.output, /Manual assignment kept: Technical Lead, cx-lead\./);
  assert.match(kept.output, /Manual assignment kept: Quality Lead, claude-sonnet-2-4\./);
  assert.match(kept.output, /Nothing changed/);
  await h.run('rebuild', { yes: true });
  const after = await h.strategy();
  assert.equal(seat(after, 'Technical Lead').model.modelId, 'cx-lead');
  assert.equal(isCapabilityAcknowledged(seat(after, 'Quality Lead')), true);
  Object.assign(h.modelIntelligence, { unscoredModels: [unscored('codex', 'cx-lead'), unscored('codex', 'cx-test'), unscored('claude', 'claude-sonnet-2-4', 'denied')],
    claudeEntitlement: { 'claude-sonnet-2-4': { status: 'denied', reason: 'plan denies it' } } });
  const lost = await h.run('rebuild', { yes: true });
  assert.match(lost.output, /Manual assignment not kept: Quality Lead, claude-sonnet-2-4: access to it is denied\. The seat goes back to what formation produces\./);
  assert.match(lost.output, /Manual assignment kept: Technical Lead, cx-lead\./);
  const rebuilt = await h.strategy();
  assert.equal(seat(rebuilt, 'Quality Lead').model, null);
  assert.equal(seat(rebuilt, 'Quality Lead').overrideEvidence, null);
  assert.deepEqual(lost.result.manualAssignments.dropped, [{ role: 'Quality Lead', model: 'claude-sonnet-2-4', reason: 'access to it is denied' }]);
});

// ---- R11 -----------------------------------------------------------------------------------------------------------

test('MA30-A R11: with no evaluation data and no probe evidence nothing gives an unscored model a seat', async t => {
  const h = await noAaHome(t);
  const formed = await h.strategy();
  assert.ok(formed.projectTeam.every(entry => entry.model === null), 'formation');
  const rebuilt = await h.service.rebuildProjectTeam({ cwd: h.root, yes: true });
  assert.ok(rebuilt.roles.every(row => row.new.model === null), 'rebuild');
  assert.ok((await h.strategy()).projectTeam.every(entry => entry.model === null && !entry.overrideEvidence));
  const approval = await h.service.approveProjectStrategy({ cwd: h.root });
  assert.equal(approval.ok, false, 'approval');
  const recovery = await h.service.recoverProjectTeam({ cwd: h.root });
  assert.ok(recovery);
  assert.ok((await h.strategy()).projectTeam.every(entry => entry.model === null), 'recovery');
});


// ---- R8 / R9: the launch matrix, run by the real core in a child process ------------------------------------------------

const { matrixWorld } = await import('./core-hook/helpers.js');
const QL_MODEL = { adapterId: 'codex', modelId: 'ql-unscored', displayName: 'ql-unscored', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };

async function matrixWithAcknowledgedSeat(label) {
  const w = await matrixWorld(label, { team: [['Quality Lead', QL_MODEL]], pools: { 'Quality Lead': [QL_MODEL] } });
  const { readProjectStrategy: read } = await import('../src/global/team/project-strategy-store.js');
  const strategy = await read(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry,
    assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Quality Lead', adapterId: 'codex', modelId: 'ql-unscored' } } })) });
  await w.writeCache({ models: [QL_MODEL], roles: { 'Quality Lead': { pool: [QL_MODEL] } } });
  return w;
}

test('MA30-A R9: under an effective contract a linked launch of a role with an acknowledged seat is not denied by P17; a role with no seat still is', async t => {
  const w = await matrixWithAcknowledgedSeat('ma30a-r9');
  await w.writer('claude', 'sonnet');
  const seated = w.directive('kairo-quality-lead', { originalProvider: 'codex', task: { id: 'task-1' } }).json;
  assert.notEqual(seated.row, 'P17', JSON.stringify(seated));
  assert.notEqual(seated.reasonCode, 'NO_AUTHORIZED_ROUTE');
  const unseated = w.directive('kairo-builder', { originalProvider: 'codex', task: { id: 'task-1' } }).json;
  assert.equal(unseated.row, 'P17', JSON.stringify(unseated));
  assert.equal(unseated.reasonCode, 'NO_AUTHORIZED_ROUTE');
});

// R8 (decided in L58): row P12u. A linked review through an acknowledged seat with capability unverified is executed and recorded, and
// earns no governance credit. A caller that does not declare the row gets the existing P9 refusal. P12 is unchanged.
test('MA30-A R8 (P12u): a linked Quality Lead launch through an acknowledged seat reaches P12u with no credit', async t => {
  const w = await matrixWithAcknowledgedSeat('ma30a-r8');
  await w.writer('claude', 'sonnet');
  const d = w.directive('kairo-quality-lead', { originalProvider: 'codex', task: { id: 'task-1' }, rows: ['P12u'] }).json;
  assert.equal(d.row, 'P12u');
  assert.equal(d.reasonCode, 'ROUTED_UNVERIFIED_OVERRIDE');
  assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
  assert.equal(d.target.model, 'ql-unscored');
  const undeclared = w.directive('kairo-quality-lead', { originalProvider: 'codex', task: { id: 'task-1' } }).json;
  assert.equal(undeclared.row, 'P9', 'a caller that cannot apply P12u is refused, never launched outside governance');
  assert.equal(undeclared.qualification.reason, 'capability_unverified');
});

// ---- Behavior that must not change for anything that is not a manual, acknowledged seat -----------------------------------

test('MA30-A regression: a scored team keeps its approve preview, rebuild preview, assignment preview and carried overrides exactly', async t => {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const lines = [];
  const run = (teamAction, extra = {}) => runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, env: {}, getService: () => h.service, log: x => lines.push(x) });
  const plan = await h.ops.planSetup({ action: 'run_analysis', analyzerKey: 'codex::codex-model' });
  await h.ops.runAnalysis({ confirmationTarget: plan.confirmationTarget });
  await run('approve');
  assert.doesNotMatch(lines.at(-1), /capability|manual/i);
  assert.match(lines.at(-1), /Preview only\. Run kairo team approve --yes\./);
  const rebuild = await run('rebuild');
  assert.doesNotMatch(lines.at(-1), /Manual assignment/);
  assert.equal(rebuild.manualAssignments, undefined);
  const preview = await h.ops.planSetup({ action: 'set_assignment', role: 'Explorer', candidateKey: 'claude::claude-opus-3-5' });
  assert.deepEqual(preview.warnings, []);
  assert.equal(preview.change.capability, undefined);
  await h.ops.setAssignment({ confirmationTarget: preview.confirmationTarget });
  const entry = (await readProjectStrategy(h.home, h.root)).projectTeam.find(row => row.role === 'Explorer');
  assert.equal(entry.assignmentSource, 'override');
  assert.equal(entry.overrideEvidence.capabilityAcknowledged, undefined, 'a scored model needs no acknowledgement');
  await run('rebuild', { yes: true });
  const kept = (await readProjectStrategy(h.home, h.root)).projectTeam.find(row => row.role === 'Explorer');
  assert.equal(kept.model.modelId, 'claude-opus-3-5', 'a valid override of a scored model is kept by rebuild too');
  assert.equal(kept.overrideEvidence.capabilityAcknowledged, undefined);
});

test('MA30-A regression: carry-over passes an acknowledgement only when the previous seat carried it for the same model', async () => {
  const { carryOverOverrides } = await import('../src/global/team/team-recovery.js');
  const rebuilt = { status: 'suggested', projectTeam: [{ role: 'Technical Lead', model: null, assignmentState: 'blocked', assignmentSource: 'recommended', recommendedAssignment: { model: null } }] };
  const model = { adapterId: 'codex', modelId: 'cx-lead', candidateKey: 'codex::cx-lead' };
  const carried = carryOverOverrides(rebuilt, { projectTeam: [ack('Technical Lead', model)] });
  assert.equal(isCapabilityAcknowledged(carried.projectTeam[0]), true);
  const forged = carryOverOverrides(rebuilt, { projectTeam: [{ ...ack('Technical Lead', model), overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Technical Lead', adapterId: 'codex', modelId: 'other' } } }] });
  assert.equal(isCapabilityAcknowledged(forged.projectTeam[0]), false);
  assert.equal(forged.projectTeam[0].overrideEvidence.capabilityAcknowledged, undefined);
  const plain = carryOverOverrides(rebuilt, { projectTeam: [{ ...ack('Technical Lead', model), overrideEvidence: { accessMode: 'automatic' } }] });
  assert.equal(plain.projectTeam[0].assignmentSource, 'override');
  assert.equal(plain.projectTeam[0].overrideEvidence.capabilityAcknowledged, undefined);
});

test('MA30-A invariant: an unscored model can never hold an authority seat, by preview or by confirmation', async t => {
  const h = await noAaHome(t);
  const draft = await h.strategy();
  await writeProjectStrategy(h.home, h.root, { ...draft, activeRoles: [...draft.activeRoles, 'Frontier Authority'],
    projectTeam: [...draft.projectTeam, { role: 'Frontier Authority', model: null, assignmentState: 'blocked', assignmentSource: 'recommended', recommendedAssignment: { model: null } }] });
  const refused = await assign(h, 'Frontier Authority', 'cx-lead', { yes: true });
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.result.code, 'candidate_unavailable');
  assert.match(refused.output, /Frontier Authority needs a frontier model and cx-lead has no capability evaluation, so it cannot hold this seat; nothing was changed\./);
  assert.equal(seat(await h.strategy(), 'Frontier Authority').model, null);
});


// ---- Review blockers F1 to F5 ----------------------------------------------------------------------------------------------

const rekey = (strategy, from, to) => ({ ...strategy, activeRoles: [...(strategy.activeRoles ?? []).filter(r => r !== from), to],
  projectTeam: strategy.projectTeam.map(entry => entry.role === from ? { ...entry, role: to } : entry) });

test('MA30-A F1: the acknowledgement belongs to the role it was given for; re-keyed to another role, all three gates refuse it', async t => {
  const h = await noAaHome(t);
  await assignBoth(h);
  await assign(h, 'Explorer', 'cx-test', { yes: true });
  const strategy = await h.strategy();
  const original = seat(strategy, 'Explorer');
  assert.equal(original.overrideEvidence.acknowledgedModel.role, 'Explorer');
  assert.equal(isCapabilityAcknowledged(original), true, 'the original seat passes');
  assert.equal(isCapabilityAcknowledged({ ...original, role: 'Documenter' }), false, 'same provider and model, other role');
  assert.equal(isCapabilityAcknowledged({ ...original, model: { ...original.model, modelId: 'cx-other' } }), false, 'same role, other model');
  const models = [{ adapterId: 'codex', modelId: 'cx-test', evidenceStatus: 'unscored' }];
  const gate = entry => { try { assertCompatibleProjectTeam({ projectTeam: [entry] }, models, null, null, 'default', ['codex']); return null; } catch (error) { return error.code; } };
  assert.equal(gate(original), null);
  assert.equal(gate({ ...original, role: 'Documenter' }), 'capability_unverified');
  const moved = rekey(strategy, 'Explorer', 'Documenter');
  await writeProjectStrategy(h.home, h.root, moved);
  const approval = await h.service.approveProjectStrategy({ cwd: h.root });
  assert.equal(approval.ok, false);
  assert.match(approval.reasons.join('\n'), /Documenter: capability_unverified/);
  const route = routeOf([seat(moved, 'Documenter')], { role: 'Documenter', models: [un('cx-test'), sc('codex-alt', 'codex')] });
  assert.notEqual(route.model?.modelId, 'cx-test');
  assert.equal(route.capability, undefined);
});

test('MA30-A F1: an acknowledgement written without a role (older draft) is not accepted, and the user is told the exact command that repairs it', async t => {
  const h = await noAaHome(t);
  await assignBoth(h);
  const draft = await h.strategy();
  const stripped = { ...draft, projectTeam: draft.projectTeam.map(entry => {
    const { role: _role, ...given } = entry.overrideEvidence.acknowledgedModel;
    return { ...entry, overrideEvidence: { ...entry.overrideEvidence, acknowledgedModel: given } };
  }) };
  assert.equal(isCapabilityAcknowledged(seat(stripped, 'Technical Lead')), false);
  await writeProjectStrategy(h.home, h.root, stripped);
  const blocked = await h.run('approve', { yes: true });
  assert.equal(blocked.exitCode, 1);
  assert.match(blocked.output, /Technical Lead: capability_unverified; its acknowledgement was recorded without its role\. Run: kairo team assign --role "Technical Lead" --model cx-lead --yes/);
  await assign(h, 'Technical Lead', 'cx-lead', { yes: true });
  await assign(h, 'Quality Lead', 'claude-sonnet-2-4', { yes: true });
  assert.equal((await h.run('approve', { yes: true })).exitCode, 0, 'running assign again repairs it');
});

test('MA30-A F2: a host pick naming another model never replaces an acknowledged seat; a seat without the acknowledgement keeps the pick behavior', () => {
  const pick = { host: 'codex', agent: 'kairo-technical-lead', adapterId: 'codex', model: 'codex-alt' };
  const locked = routeOf([ack('Technical Lead', LEAD)], { extra: { manualPick: pick }, pool: [sc('codex-alt', 'codex'), un('cx-lead')] });
  assert.equal(locked.decision, 'ROUTED');
  assert.equal(locked.model.modelId, 'cx-lead');
  assert.notEqual(locked.assignmentSource, 'manual');
  assert.match(locked.manualNote, /host pick codex\/codex-alt ignored: Technical Lead is an explicitly assigned seat locked to codex\/cx-lead/);
  assert.match(locked.why, /host pick codex\/codex-alt ignored/);
  const down = routeOf([ack('Technical Lead', LEAD)], { extra: { manualPick: pick }, eligibility: { codex: { ok: false, reason: 'codex sandbox unavailable' }, claude: { ok: true } } });
  assert.notEqual(down.decision, 'ROUTED');
  assert.notEqual(down.model?.modelId, 'codex-alt');
  const same = routeOf([ack('Technical Lead', LEAD)], { extra: { manualPick: { ...pick, model: 'cx-lead' } } });
  assert.equal(same.model.modelId, 'cx-lead');
  const plain = routeOf([{ role: 'Technical Lead', model: { adapterId: 'codex', modelId: 'codex-alt', accessMode: 'automatic' }, assignmentSource: 'recommended' }], { extra: { manualPick: { ...pick, model: 'codex-alt' } }, models: [sc('codex-alt', 'codex'), sc('claude-alt', 'claude')] });
  assert.equal(plain.assignmentSource, 'manual', 'a seat without an acknowledgement keeps today behavior');
});

test('MA30-A F2: the trace of a launch through an acknowledged seat names the host pick that was ignored', async t => {
  const { readManualPicks } = await import('../src/global/team/manual-picks.js');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const h = await noAaHome(t);
  await assignBoth(h);
  await h.run('approve', { yes: true });
  await readManualPicks({ homeDir: h.home, persist: true });
  await mkdir(join(h.home, '.codex', 'agents'), { recursive: true });
  await writeFile(join(h.home, '.codex', 'agents', 'kairo-technical-lead.toml'), 'model = "cx-test"\n');
  const row = await appendRoutingTrace(h.home, h.root, { source: 'hook', role: 'Technical Lead', selectedProvider: 'codex', selectedModel: 'cx-lead', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'codex', model: 'cx-lead', evidence: 'requested' } });
  assert.equal(row.override, true);
  assert.deepEqual(row.hostPickIgnored, { host: 'codex', provider: 'codex', model: 'cx-test' });
});

// A scored model gives the formation one usable seat (Explorer), which is what lets a reform go through.
const SCORED = { adapterId: 'codex', modelId: 'sc-labor', displayName: 'sc-labor', accessMode: 'automatic', intelligenceIndex: 40, codingIndex: 80, gpqa: .8, hle: .7, priceInputPerMTok: .1, priceOutputPerMTok: .1, utility: 3 };

test('MA30-A F3: structural reform does not restore a manual seat whose model lost access, and the reform record names it', async t => {
  const h = await noAaHome(t);
  await assign(h, 'Technical Lead', 'claude-sonnet-2-4', { yes: true });
  await assign(h, 'Quality Lead', 'cx-test', { yes: true });
  assert.equal((await h.run('approve', { yes: true })).exitCode, 0);
  Object.assign(h.modelIntelligence, { scoredAll: [SCORED], manualSelectionScoredPool: [SCORED],
    unscoredModels: [unscored('codex', 'cx-lead'), unscored('codex', 'cx-test'), unscored('claude', 'claude-sonnet-2-4', 'denied')],
    claudeEntitlement: { 'claude-sonnet-2-4': { status: 'denied', reason: 'plan denies it' } } });
  const result = await h.service.reformTeamOnStructuralChange({ projectRoot: h.root });
  assert.equal(result.outcome, 'reformed', JSON.stringify(result));
  const after = await h.strategy();
  assert.equal(after.status, 'active');
  assert.notEqual(seat(after, 'Technical Lead').model?.modelId, 'claude-sonnet-2-4', 'the denied model is not republished as active');
  assert.equal(seat(after, 'Technical Lead').assignmentSource, 'recommended', 'the seat is what formation produces');
  assert.equal(seat(after, 'Technical Lead').overrideEvidence, null);
  assert.equal(seat(after, 'Quality Lead').model.modelId, 'cx-test', 'a still-valid manual seat is kept');
  assert.deepEqual(result.entry.manualAssignments.dropped, [{ role: 'Technical Lead', model: 'claude-sonnet-2-4', reason: 'access to it is denied' }]);
  const shown = await h.run('show');
  assert.match(shown.output, /Manual assignment not kept: Technical Lead, claude-sonnet-2-4: access to it is denied\. The seat goes back to what formation produces\./);
});

// Builder is formed on claude (cheaper), Quality Lead on codex; the stored team has Builder on codex and a manual acknowledged Quality Lead on claude.
async function conflictWorld(t, { status = 'suggested', contract = null } = {}) {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const row = (adapterId, score, price) => ({ adapterId, modelId: `${adapterId}-${score}`, displayName: `${adapterId}-${score}`, intelligenceIndex: Math.min(score, 50), codingIndex: score, gpqa: score / 100, hle: score / 100, priceInputPerMTok: price, priceOutputPerMTok: price, accessMode: 'automatic' });
  const [claude80, codex80] = [row('claude', 80, .1), row('codex', 80, 2)];
  const clUn = unscored('claude', 'cl-un', 'allowed');
  const eligibility = { claude: { ok: true }, codex: { ok: true } };
  Object.assign(h.modelIntelligence, { scoredAll: [claude80, codex80], manualSelectionScoredPool: [], unscoredModels: [clUn], registry: null, eligibility, claudeEntitlement: {} });
  const caps = { required: ['reasoning', 'coding'], optional: [] };
  const ref = m => ({ adapterId: m.adapterId, modelId: m.modelId, displayName: m.modelId, candidateKey: `${m.adapterId}::${m.modelId}` });
  const oldBuilder = row('codex', 80, .1);
  const { structuralSnapshot } = await import('../src/global/team/team-recovery.js');
  await writeProjectStrategy(h.home, h.root, { status, approvedAt: status === 'active' ? '2026-11-01T10:00:00.000Z' : null, profileFingerprint: 'fp-1', bootstrapAnalyst: ref(oldBuilder), bootstrapAnalystChoice: null, bootstrapAnalystSelectionSource: 'manual', bootstrapAnalystRecommendationTags: [],
    activeRoles: ['Builder', 'Quality Lead'], roleCapabilities: { Builder: caps, 'Quality Lead': caps }, demandAssessment: null,
    ...(status === 'active' ? { structure: structuralSnapshot({ roles: ['Builder'], teamProviders: ['claude', 'codex'], eligibility, models: [claude80, codex80] }) } : {}),
    projectTeam: [{ role: 'Builder', model: ref(oldBuilder), fallback: null, assignmentState: 'ready', assignmentSource: 'recommended' }, ack('Quality Lead', ref(clUn))] });
  if (contract) {
    const { admissionContractPath } = await import('../src/global/team/admission-contract.js');
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    const path = admissionContractPath(h.home, h.root);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(contract));
  }
  return h;
}
const ACTIVE_CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0',
  activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };

test('MA30-A F4: rebuild reports a carried Quality Lead that now sits on a Builder provider, preview and apply, text and JSON', async t => {
  const h = await conflictWorld(t);
  const { runTeamRebuildCli } = await import('../src/global/team/team-cli.js');
  const lines = [];
  const run = (extra = {}) => runTeamRebuildCli({ teamAction: 'rebuild', cwd: h.root, ...extra }, { homeDir: h.home, getService: () => h.service, log: x => lines.push(x) });
  const text = /Manual assignment not kept: Quality Lead, cl-un: Quality Lead needs a different provider than every Builder \(claude\)\. The seat goes back to what formation produces\./;
  await run();
  assert.doesNotMatch(lines.at(-1), /Manual assignment kept: Quality Lead/);
  assert.match(lines.at(-1), text);
  const json = await run({ json: true });
  assert.equal(json.manualAssignments.dropped[0].role, 'Quality Lead');
  assert.match(json.manualAssignments.dropped[0].reason, /different provider than every Builder/);
  await run({ yes: true });
  assert.match(lines.at(-1), text);
  const applied = await readProjectStrategy(h.home, h.root);
  assert.notEqual(seat(applied, 'Quality Lead').model?.adapterId, 'claude');
  assert.equal(seat(applied, 'Quality Lead').overrideEvidence, null);
});

test('MA30-A G4: with an active admission contract rebuild keeps that Quality Lead, as approval and reform validation allow it', async t => {
  const h = await conflictWorld(t, { contract: ACTIVE_CONTRACT });
  const out = await h.service.rebuildProjectTeam({ cwd: h.root });
  assert.deepEqual(out.manualAssignments.dropped, []);
  assert.deepEqual(out.manualAssignments.kept, [{ role: 'Quality Lead', model: 'cl-un' }]);
});

test('MA30-A G4: reform refuses a carried override that conflicts with the Builder rule while the contract is inactive, and carries it when the contract is active', async t => {
  const off = await conflictWorld(t, { status: 'active' });
  const before = JSON.stringify(await readProjectStrategy(off.home, off.root));
  await assert.rejects(off.service.reformTeamOnStructuralChange({ projectRoot: off.root }), error => error.code === 'reviewer_independence' && /different provider than every Builder/.test(error.message));
  assert.equal(JSON.stringify(await readProjectStrategy(off.home, off.root)), before, 'the previous team keeps serving');
  const on = await conflictWorld(t, { status: 'active', contract: ACTIVE_CONTRACT });
  const result = await on.service.reformTeamOnStructuralChange({ projectRoot: on.root });
  assert.equal(result.outcome, 'reformed', JSON.stringify(result));
  assert.equal(seat(await readProjectStrategy(on.home, on.root), 'Quality Lead').model.adapterId, 'claude');
});

test('MA30-A R11: the same formation input is blocked or unseated before assign and acknowledged after it, and nothing in between assigned it', async t => {
  const h = await noAaHome(t);
  const before = await h.strategy();
  assert.equal(seat(before, 'Technical Lead').model, null);
  assert.deepEqual(before.unseatedRoles.map(r => r.role), ['Explorer']);
  await h.run('rebuild', { yes: true });
  await h.run('show');
  await h.run('approve');
  const between = await h.strategy();
  assert.equal(seat(between, 'Technical Lead').model, null);
  assert.deepEqual(between.unseatedRoles.map(r => r.role), ['Explorer']);
  await assign(h, 'Technical Lead', 'cx-lead', { yes: true });
  await assign(h, 'Explorer', 'cx-test', { yes: true });
  const after = await h.strategy();
  assert.equal(isCapabilityAcknowledged(seat(after, 'Technical Lead')), true);
  assert.equal(isCapabilityAcknowledged(seat(after, 'Explorer')), true);
  assert.equal(after.unseatedRoles, undefined);
});
