// M2 recovery (S2): a linked launch of an official seat is admitted on its governed path, never refused with P17 because of the Claude model
// parameter the Agent tool carries. A Codex seat is redirected to the kairo-codex bridge with the route's own provider, model, effort and role;
// a Claude seat keeps a matching model family and is redirected to the seat's model otherwise. Offline: scratch home and project, the official
// composition is injected the way test/official-team-routed.test.js injects it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { writeTeamSelection } from '../src/global/team/team-selection.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { buildDirective, decideLaunch, validateLaunchDirective } from '../src/global/team/launch-decision.js';

const V1 = 'kairo.launch-directive/v1';
const hook = await import(pathToFileURL(new URL('../integrations/claude-code/kairo-router/hooks/launch-protocol.ts', import.meta.url).pathname).href);

const SEATS = [
  { role: 'Explorer', available: true, tier: 'recommended', provider: 'codex', modelId: 'gpt-6.1-terra', physicalKey: 'codex::gpt-6.1-terra',
    configurationKey: 'codex::gpt-6.1-terra::medium', configuration: { effort: 'medium' }, nativeAgent: { agent: 'kairo-codex' } },
  { role: 'Builder', available: true, tier: 'recommended', provider: 'claude', modelId: 'claude-sonnet-5-5', physicalKey: 'claude::claude-sonnet-5-5',
    configurationKey: 'claude::claude-sonnet-5-5::medium', configuration: { effort: 'medium' }, nativeAgent: { agent: 'kairo-builder' } },
  { role: 'Deliverer', available: true, tier: 'recommended', provider: 'claude', modelId: 'claude-sonnet-5-5', physicalKey: 'claude::claude-sonnet-5-5',
    configurationKey: 'claude::claude-sonnet-5-5::medium', configuration: { effort: 'medium' }, nativeAgent: { agent: null } },
];
const officialState = { approval: { state: 'valid', approvalFingerprint: 'approved-fixture' }, preset: { seats: SEATS } };

async function world(t, { select = 'default' } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-m2-linked-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), root = join(base, 'project');
  await mkdir(home); await mkdir(root);
  execFileSync('git', ['init', '-q', root], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
  const taskDir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nFixture.\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date().toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const path = admissionContractPath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true,
    activation: { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } }));
  if (select) await writeTeamSelection({ homeDir: home, projectRoot: root, scope: 'project', team: select });
  return { home, root };
}
// The hook's own launch: agent name, the Claude model parameter of the Agent tool, the linked task.
const launch = (w, agent, model, extra = {}) => readTeamRoute({ agent, cwd: w.root, homeDir: w.home, launchProtocol: V1,
  launchFacts: JSON.stringify({ originalProvider: 'claude', ...(model ? { model } : {}), rows: ['P12u'], sessionId: 's1', attemptId: 'a1', task: { id: 'task-1' }, ...extra }) },
  { officialTeamState: officialState, env: { HOME: w.home } });
const shape = d => [d.row, d.action, d.reasonCode];
const bothValidate = d => {
  assert.deepEqual(validateLaunchDirective(d), { valid: true, errors: [] });
  assert.equal(hook.validateDirective(d).valid, true, JSON.stringify(hook.validateDirective(d).errors));
};

// ---------- Codex seat: the bridge receives the hand-over, whatever Claude model the launch names ----------

for (const model of ['haiku', 'sonnet', 'opus', 'claude-haiku-5-5']) {
  test(`S2: a linked kairo-explorer launch with model ${model} on a Codex Explorer seat is redirected to the kairo-codex bridge with the route's model`, async t => {
    const w = await world(t);
    const d = await launch(w, 'kairo-explorer', model);
    assert.deepEqual(shape(d), ['P14', 'redirect', 'ROUTED_OPERATIONAL'], JSON.stringify(d));
    assert.deepEqual({ ...d.target }, { provider: 'codex', model: 'gpt-6.1-terra', agent: 'kairo-codex', effort: 'medium', role: 'Explorer' });
    assert.equal(d.identity.state, 'linked');
    assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
    bothValidate(d);
  });
}

test('S2: the same Codex seat launched with no model parameter keeps the same redirect (previous behavior)', async t => {
  const w = await world(t);
  const d = await launch(w, 'kairo-explorer');
  assert.deepEqual(shape(d), ['P14', 'redirect', 'ROUTED_OPERATIONAL']);
  assert.deepEqual([d.target.provider, d.target.model, d.target.agent], ['codex', 'gpt-6.1-terra', 'kairo-codex']);
});

// ---------- Claude seat: a matching family proceeds, a mismatched one is redirected to the seat's model ----------

test('S2: a linked kairo-builder launch on a Claude Sonnet seat is admitted with a matching family and redirected to the seat model otherwise', async t => {
  const w = await world(t);
  for (const model of ['sonnet', 'claude-sonnet-5-5', 'opus', 'haiku']) {
    const d = await launch(w, 'kairo-builder', model);
    assert.deepEqual(shape(d), ['P14', 'redirect', 'ROUTED_OPERATIONAL'], `${model}: ${JSON.stringify(d)}`);
    assert.deepEqual([d.target.provider, d.target.model, d.target.agent], ['claude', 'claude-sonnet-5-5', 'kairo-builder'], model);
    bothValidate(d);
  }
});

// ---------- what must not change ----------

test('S2: a model that is not a Claude Agent-tool model is still refused with P17 in the official team (L13 item 3)', async t => {
  const w = await world(t);
  const d = await launch(w, 'kairo-builder', 'gpt-outside');
  assert.deepEqual(shape(d), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE'], JSON.stringify(d));
  assert.equal(d.target, undefined);
});

test('S2: an agent that is not in the team keeps P17, and a delivering role keeps its refusal', async t => {
  const w = await world(t);
  const unknown = await launch(w, 'kairo-no-such-agent', 'haiku');
  assert.deepEqual(shape(unknown), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE'], JSON.stringify(unknown));
  const deliverer = await launch(w, 'kairo-deliverer', 'sonnet');
  assert.deepEqual(shape(deliverer), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE'], JSON.stringify(deliverer));
  assert.equal(deliverer.target, undefined);
});

test('S2: with the project team selected, a linked Builder asking for a model outside the pool keeps its previous answer (not redirected to a seat)', async t => {
  const w = await world(t, { select: 'project' });
  const d = await launch(w, 'kairo-builder', 'opus');
  assert.notEqual(d.row, 'P14', JSON.stringify(d));
  assert.notEqual(d.target?.agent, 'kairo-codex');
});

// ---------- the pure decision: Reviewer keeps every independence check ----------

const CODEX_SEAT = { provider: 'codex', modelId: 'gpt-6.1-terra', agent: 'kairo-codex', targetModel: 'gpt-6.1-terra', effort: 'medium', unverifiedSeat: false, seatLabel: false };
const CLAUDE_SEAT = { provider: 'claude', modelId: 'claude-sonnet-5-5', agent: 'kairo-reviewer', targetModel: 'claude-sonnet-5-5', effort: 'medium', unverifiedSeat: false, seatLabel: false };
const factsOf = (extra = {}) => ({ role: null, agent: 'kairo-reviewer', originalProvider: 'claude', model: 'sonnet', sessionId: 's', attemptId: 'a',
  task: { id: 'task-1', kind: null }, attemptKind: 'initial', handover: null, rows: ['P12u'], cachedRestrictions: [], ...extra });
const evidenceOf = ({ seat, excluded = ['claude'], officialTeam = true, qualified = [seat] } = {}) => ({ at: Date.now(), projectKey: 'k'.repeat(16),
  contract: { state: 'active', activation: { protocolVersions: [V1], consumers: ['hook'] } },
  exhaustion: { state: 'ok', markers: {} }, identity: { state: 'linked', taskId: 'task-1', excludedProviders: excluded, authors: [] }, catalog: null,
  roleFacts: { role: 'Reviewer', independentReview: true, reviewerRole: 'Reviewer', implicitRisks: [], containment: 'read-only', containmentUnknown: false },
  qualification: { state: 'ok', role: 'Reviewer', qualified, poolModels: [seat.modelId], reviewRole: true, officialTeam, catalog: [], rerank: async () => seat.provider },
  restrictions: [], ignoredRestrictions: [], top: seat, sets: null });
const decide = (facts, evidence) => { const decision = decideLaunch(facts, evidence); return buildDirective(facts, evidence, decision); };

test('S2: a linked kairo-reviewer launch with a Claude model on a Codex Reviewer seat is redirected to the bridge (P12), not refused (P6)', () => {
  const d = decide(factsOf(), evidenceOf({ seat: CODEX_SEAT }));
  assert.deepEqual(shape(d), ['P12', 'redirect', 'ROUTED_LINKED'], JSON.stringify(d));
  assert.deepEqual([d.target.provider, d.target.model, d.target.agent, d.target.role], ['codex', 'gpt-6.1-terra', 'kairo-codex', 'Reviewer']);
  assert.deepEqual(d.credit, { selection: 'provisional', independence: 'provisional' });
  bothValidate(d);
});

test('S2: the Reviewer independence checks still apply with a Claude model parameter (the author provider is excluded, P10)', () => {
  const d = decide(factsOf(), evidenceOf({ seat: CLAUDE_SEAT, excluded: ['claude'] }));
  assert.deepEqual(shape(d), ['P10', 'deny', 'WAIT_FOR_INDEPENDENT_REVIEW'], JSON.stringify(d));
});

test('S2: a Claude model parameter outside the pool is still refused for a Reviewer when the project team is selected (P6, previous behavior)', () => {
  const d = decide(factsOf(), evidenceOf({ seat: CODEX_SEAT, officialTeam: false }));
  assert.deepEqual(shape(d), ['P6', 'deny', 'MODEL_UNREPRESENTABLE'], JSON.stringify(d));
});

// ---------- verifier blockers B1 and B2: a seat-governed launch is never kept as asked, and only a Claude launch is seat-governed ----------

const BUILDER_SEAT = { provider: 'claude', modelId: 'claude-sonnet-5-5', agent: 'kairo-builder', targetModel: 'claude-sonnet-5-5', effort: 'medium', unverifiedSeat: false, seatLabel: false };
const builderFacts = (extra = {}) => factsOf({ agent: 'kairo-builder', ...extra });
const builderEvidence = ({ seat = BUILDER_SEAT, exhaustion = { state: 'ok', markers: {} }, restrictions = [], officialTeam = true } = {}) => ({
  ...evidenceOf({ seat, excluded: [], officialTeam }), exhaustion, restrictions,
  roleFacts: { role: 'Builder', independentReview: false, reviewerRole: null, implicitRisks: [], containment: null, containmentUnknown: false },
  qualification: { ...evidenceOf({ seat, officialTeam }).qualification, role: 'Builder', reviewRole: false } });
const exhaustedCodex = [{ provider: 'codex', source: 'marker', verified: true, expiresAt: '2099-01-01T00:00:00.000Z' }];

test('B1: an unreadable exhaustion read never keeps a mismatched model on a seat-governed launch (redirect to the route pair or P17, never P13)', () => {
  const d = decide(builderFacts({ model: 'opus' }), builderEvidence({ exhaustion: { state: 'unreadable', markers: {} } }));
  assert.notEqual(d.action, 'keep', JSON.stringify(d));
  assert.deepEqual(shape(d), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE']);
  assert.equal(d.target, undefined);
  bothValidate(d);
});

test('B1: with no eligible target (the seat provider is confirmed exhausted) a mismatched model is denied with P17, never kept (P15)', () => {
  const d = decide(builderFacts({ model: 'haiku' }), builderEvidence({ seat: CODEX_SEAT, restrictions: exhaustedCodex }));
  assert.notEqual(d.action, 'keep', JSON.stringify(d));
  assert.deepEqual(shape(d), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE']);
  bothValidate(d);
});

test('B1: a readable exhaustion read still redirects a mismatched model to the seat pair, and a matching model keeps its previous row', () => {
  const redirected = decide(builderFacts({ model: 'opus' }), builderEvidence());
  assert.deepEqual(shape(redirected), ['P14', 'redirect', 'ROUTED_OPERATIONAL']);
  assert.deepEqual([redirected.target.provider, redirected.target.model], ['claude', 'claude-sonnet-5-5']);
  const matching = decide(builderFacts({ model: 'sonnet' }), builderEvidence({ exhaustion: { state: 'unreadable', markers: {} } }));
  assert.deepEqual(shape(matching), ['P13', 'keep', 'EXHAUSTION_UNKNOWN'], 'a representable model is not seat-governed: previous behavior');
});

for (const model of ['claude-outside', 'fable', 'opus']) {
  test(`B2: a launch whose original provider is not Claude is never seat-governed by a Claude-looking model (${model}): P17 as before`, () => {
    const d = decide(builderFacts({ model, originalProvider: 'codex' }), builderEvidence());
    assert.deepEqual(shape(d), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE'], JSON.stringify(d));
    assert.equal(d.target, undefined);
  });
}
