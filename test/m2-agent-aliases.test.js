// M2 recovery (T4, S5): a legitimate hand-built team-* agent is governed exactly like the kairo-<role> agent of the role it plays, never refused as an
// unknown agent (P17). A linked launch is seat-governed (the redirect T2 defined); an unlinked launch gets the answer kairo-<role> gets unlinked today.
// A mapped agent never gains more than its role: containment, read-only permission and the independence rows stay. An unknown agent keeps P17 and a
// gentle-ai actor is untouched. Also pins the cold-read fix: an agent no role claims is answered without composing the official team.
// Offline: scratch home and project, the official composition injected the way test/m2-linked-launch.test.js injects it.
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
import { validateLaunchDirective } from '../src/global/team/launch-decision.js';
import { loadProjectRoleCatalog, agentNameToRole } from '../src/global/intelligence/role-catalog.js';
import { officialSeatRoleFor } from '../src/global/intelligence/role-registry.js';

const V1 = 'kairo.launch-directive/v1';
const hook = await import(pathToFileURL(new URL('../integrations/claude-code/kairo-router/hooks/launch-protocol.ts', import.meta.url).pathname).href);

const seat = (role, provider, modelId, agent) => ({ role, available: true, tier: 'recommended', provider, modelId, physicalKey: `${provider}::${modelId}`,
  configurationKey: `${provider}::${modelId}::medium`, configuration: { effort: 'medium' }, nativeAgent: { agent } });
const stateOf = seats => ({ approval: { state: 'valid', approvalFingerprint: 'approved-fixture' }, preset: { seats } });
// Explorer and Reviewer on Codex (bridge), Builder and Test Repro Runner and Technical Lead on Claude.
const CODEX_SEATS = [seat('Explorer', 'codex', 'gpt-6.1-terra', 'kairo-codex'), seat('Reviewer', 'codex', 'gpt-6.1-terra', 'kairo-codex'),
  seat('Builder', 'claude', 'claude-sonnet-5-5', 'kairo-builder'), seat('Test Repro Runner', 'claude', 'claude-haiku-5-5', 'kairo-test-repro-runner'),
  seat('Technical Lead', 'claude', 'claude-sonnet-5-5', 'kairo-technical-lead'), seat('Deliverer', 'claude', 'claude-sonnet-5-5', null)];
// The same team with a Claude Explorer and a Claude Reviewer seat: the contained (read-only) Claude path.
const CLAUDE_SEATS = CODEX_SEATS.map(row => row.role === 'Explorer' ? seat('Explorer', 'claude', 'claude-haiku-5-5', 'kairo-explorer')
  : row.role === 'Reviewer' ? seat('Reviewer', 'claude', 'claude-sonnet-5-5', 'kairo-reviewer') : row);

async function world(t, seats = CODEX_SEATS) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-m2-alias-')));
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
  await writeTeamSelection({ homeDir: home, projectRoot: root, scope: 'project', team: 'default' });
  const officialTeamState = stateOf(seats);
  const launch = (agent, { model = 'sonnet', linked = true } = {}) => readTeamRoute({ agent, cwd: root, homeDir: home, launchProtocol: V1,
    launchFacts: JSON.stringify({ originalProvider: 'claude', ...(model ? { model } : {}), rows: ['P12u'], sessionId: 's1', attemptId: 'a1', ...(linked ? { task: { id: 'task-1' } } : {}) }) },
  { officialTeamState, env: { HOME: home } });
  return { home, root, launch };
}
const shape = d => [d.row, d.action, d.reasonCode];
// The answer that decides a launch, without the stamps and the id (they differ per launch).
const verdict = d => ({ shape: shape(d), target: d.target ?? null, identity: d.identity, credit: d.credit, qualification: d.qualification, routing: d.routing });
const bothValidate = d => {
  assert.deepEqual(validateLaunchDirective(d), { valid: true, errors: [] });
  assert.equal(hook.validateDirective(d).valid, true, JSON.stringify(hook.validateDirective(d).errors));
};

// ---------- the mapping: who plays which role ----------

test('S5: the registry maps every legitimate team-* agent to the Kairo role it plays', () => {
  const catalog = loadProjectRoleCatalog({ projectRoot: '/nowhere' });
  const { byAgent } = agentNameToRole(catalog);
  assert.deepEqual(Object.fromEntries(['team-explorer', 'team-builder', 'team-builder-codex', 'team-researcher', 'team-test-runner', 'team-verifier', 'team-plan-critic-codex', 'team-researcher-codex']
    .map(name => [name, byAgent.get(name) ?? null])), {
    'team-explorer': 'Explorer', 'team-builder': 'Builder', 'team-builder-codex': 'Builder', 'team-researcher': 'Researcher',
    'team-test-runner': 'Test Repro Runner', 'team-verifier': 'Change Verifier', 'team-plan-critic-codex': 'Technical Lead', 'team-researcher-codex': 'Researcher' });
});

test('S5: an available responsibility is seated by the official seat of the role it specialises, only when it asks for no more than that role', () => {
  const registry = loadProjectRoleCatalog({ projectRoot: '/nowhere' }).registry;
  assert.equal(officialSeatRoleFor('Researcher', registry), 'Explorer');
  assert.equal(officialSeatRoleFor('Change Verifier', registry), 'Reviewer');
  for (const role of ['Explorer', 'Builder', 'Deliverer', 'Reviewer', 'review-risk', 'jd-fix-agent', 'no-such-role', undefined, null]) assert.equal(officialSeatRoleFor(role, registry), null, String(role));
  // Never more than the role: a registry where the base seat is writable, or the responsibility is not independent where the seat is, gives nothing.
  assert.equal(officialSeatRoleFor('Researcher', { ...registry, Explorer: { ...registry.Explorer, permission: 'scoped-write' } }), null);
  assert.equal(officialSeatRoleFor('Change Verifier', { ...registry, Reviewer: { ...registry.Reviewer, independentReview: false } }), null);
  assert.equal(officialSeatRoleFor('Researcher', { ...registry, Explorer: { ...registry.Explorer, independentReview: true } }), null);
  assert.equal(officialSeatRoleFor('Researcher', { ...registry, Researcher: undefined }), null);
});

// ---------- linked: seat-governed exactly like the kairo-<role> agent ----------

for (const [agent, same] of [['team-researcher', 'kairo-explorer'], ['kairo-researcher', 'kairo-explorer']]) {
  test(`S5: a linked ${agent} launch on a Codex Explorer seat is redirected to the bridge, like ${same}`, async t => {
    const w = await world(t);
    for (const model of ['haiku', 'sonnet']) {
      const d = await w.launch(agent, { model });
      assert.deepEqual(shape(d), ['P14', 'redirect', 'ROUTED_OPERATIONAL'], `${model}: ${JSON.stringify(d)}`);
      assert.deepEqual({ ...d.target }, { provider: 'codex', model: 'gpt-6.1-terra', agent: 'kairo-codex', effort: 'medium', role: 'Explorer' });
      assert.equal(d.identity.state, 'linked');
      assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
      assert.deepEqual(verdict(d), verdict(await w.launch(same, { model })));
      bothValidate(d);
    }
  });
}

test('S5: a linked team-verifier launch is governed like kairo-reviewer: the Reviewer seat and the same independence ladder', async t => {
  const w = await world(t);
  const d = await w.launch('team-verifier');
  assert.deepEqual(shape(d), ['P12', 'redirect', 'ROUTED_LINKED'], JSON.stringify(d));
  assert.deepEqual([d.target.provider, d.target.model, d.target.agent, d.target.role], ['codex', 'gpt-6.1-terra', 'kairo-codex', 'Reviewer']);
  assert.deepEqual(d.credit, { selection: 'provisional', independence: 'provisional' });
  assert.deepEqual(verdict(d), verdict(await w.launch('kairo-reviewer')));
  assert.deepEqual(verdict(await w.launch('kairo-change-verifier')), verdict(d));
  bothValidate(d);
});

test('S5: a linked team-test-runner, team-builder, team-explorer and team-plan-critic-codex launch keep the answer of their kairo-<role> agent', async t => {
  const w = await world(t);
  for (const [agent, same] of [['team-test-runner', 'kairo-test-repro-runner'], ['team-builder', 'kairo-builder'], ['team-builder-codex', 'kairo-builder'],
    ['team-explorer', 'kairo-explorer'], ['team-plan-critic-codex', 'kairo-technical-lead']]) {
    const d = await w.launch(agent, { model: 'haiku' });
    assert.notEqual(d.row, 'P17', `${agent}: ${JSON.stringify(d)}`);
    assert.deepEqual(verdict(d), verdict(await w.launch(same, { model: 'haiku' })), agent);
  }
});

// ---------- unlinked: the answer the kairo-<role> agent gets unlinked today ----------

test('S5: an unlinked launch of a mapped team-* agent gets exactly the answer its kairo-<role> agent gets unlinked', async t => {
  const w = await world(t);
  for (const [agent, same] of [['team-explorer', 'kairo-explorer'], ['team-researcher', 'kairo-explorer'], ['team-test-runner', 'kairo-test-repro-runner'],
    ['team-verifier', 'kairo-change-verifier'], ['team-plan-critic-codex', 'kairo-technical-lead'], ['team-builder', 'kairo-builder'], ['team-builder-codex', 'kairo-builder']]) {
    const d = await w.launch(agent, { model: 'haiku', linked: false });
    const e = await w.launch(same, { model: 'haiku', linked: false });
    assert.deepEqual([shape(d), d.qualification.reason ?? null, d.action], [shape(e), e.qualification.reason ?? null, e.action], agent);
  }
});

// ---------- a mapped agent never gains more than its role ----------

for (const agent of ['team-researcher', 'kairo-researcher']) {
  test(`S5: ${agent} on a Claude Explorer seat keeps the read-only containment of the role (the contained transport, like kairo-explorer)`, async t => {
    const w = await world(t, CLAUDE_SEATS);
    const d = await w.launch(agent);
    assert.deepEqual(shape(d), ['P12u', 'redirect', 'ROUTED_UNVERIFIED_OVERRIDE'], JSON.stringify(d));
    assert.equal(d.target.containment, 'read-only');
    assert.deepEqual([d.target.provider, d.target.model], ['claude', 'claude-haiku-5-5']);
    assert.deepEqual(verdict(d), verdict(await w.launch('kairo-explorer')));
    bothValidate(d);
  });
}

// T6 (B3): team-researcher-codex is the Codex flavour of team-researcher (like team-builder-codex of team-builder): the same role, the same seat.
test('S6: a linked team-researcher-codex launch is governed by the Explorer seat, exactly like team-researcher', async t => {
  const w = await world(t);
  for (const model of ['haiku', 'sonnet']) {
    const d = await w.launch('team-researcher-codex', { model });
    assert.deepEqual(shape(d), ['P14', 'redirect', 'ROUTED_OPERATIONAL'], `${model}: ${JSON.stringify(d)}`);
    assert.deepEqual({ ...d.target }, { provider: 'codex', model: 'gpt-6.1-terra', agent: 'kairo-codex', effort: 'medium', role: 'Explorer' });
    assert.equal(d.identity.state, 'linked');
    assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
    assert.deepEqual(verdict(d), verdict(await w.launch('team-researcher', { model })));
    assert.deepEqual(verdict(d), verdict(await w.launch('kairo-explorer', { model })));
    bothValidate(d);
  }
});

test('S6: team-researcher-codex keeps the read-only containment of the Explorer seat and its unlinked answer, like team-researcher', async t => {
  const claude = await world(t, CLAUDE_SEATS);
  const d = await claude.launch('team-researcher-codex');
  assert.deepEqual(shape(d), ['P12u', 'redirect', 'ROUTED_UNVERIFIED_OVERRIDE'], JSON.stringify(d));
  assert.equal(d.target.containment, 'read-only');
  assert.deepEqual(verdict(d), verdict(await claude.launch('team-researcher')));
  const w = await world(t);
  const unlinked = await w.launch('team-researcher-codex', { model: 'haiku', linked: false });
  const same = await w.launch('team-researcher', { model: 'haiku', linked: false });
  assert.deepEqual([shape(unlinked), unlinked.qualification.reason ?? null, unlinked.action], [shape(same), same.qualification.reason ?? null, same.action]);
});

test('S5: team-verifier on a Claude Reviewer seat keeps the read-only containment and is governed like kairo-reviewer', async t => {
  const w = await world(t, CLAUDE_SEATS);
  const d = await w.launch('team-verifier');
  assert.deepEqual(verdict(d), verdict(await w.launch('kairo-reviewer')));
  assert.deepEqual(shape(d), ['P12', 'redirect', 'ROUTED_LINKED'], JSON.stringify(d));
  assert.deepEqual([d.target.provider, d.target.agent, d.target.role, d.target.containment], ['claude', 'kairo-reviewer', 'Reviewer', 'read-only']);
  bothValidate(d);
});

test('S5: the Reviewer seat that does not exist keeps team-verifier refused, never admitted on another role seat', async t => {
  const w = await world(t, CODEX_SEATS.filter(row => row.role !== 'Reviewer'));
  const d = await w.launch('team-verifier');
  assert.deepEqual(shape(d), ['P9', 'deny', 'ELIGIBILITY_FAILURE'], JSON.stringify(d));
  assert.equal(d.target, undefined);
  assert.deepEqual(verdict(d), verdict(await w.launch('kairo-change-verifier')), 'the same refusal as before the fallback: team-verifier and its kairo agent are one role');
});

// ---------- what must not change ----------

test('S5: an agent no role claims keeps P17 when linked, a plugin agent keeps its unlinked answer, and a gentle-ai actor is untouched', async t => {
  const w = await world(t);
  for (const agent of ['team-no-such-agent', 'kairo-no-such-agent', 'codex:codex-rescue', 'some-user-agent']) {
    const d = await w.launch(agent, { model: 'haiku' });
    assert.deepEqual(shape(d), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE'], `${agent}: ${JSON.stringify(d)}`);
    assert.equal(d.target, undefined);
  }
  assert.deepEqual(shape(await w.launch('codex:codex-rescue', { model: 'haiku', linked: false })), ['P15', 'keep', 'CONTINUITY_KEEP']);
  assert.deepEqual(shape(await w.launch('team-no-such-agent', { model: 'haiku', linked: false })), ['P15', 'keep', 'CONTINUITY_KEEP']);
  for (const actor of ['review-risk', 'review-refuter', 'jd-judge-a', 'jd-fix-agent']) {
    assert.deepEqual(shape(await w.launch(actor, { linked: false })), ['P4', 'keep', 'GENTLE_NAME_CLAIM'], actor);
  }
});

test('S5: a delivering role and a transport wrapper keep their refusal', async t => {
  const w = await world(t);
  assert.deepEqual(shape(await w.launch('kairo-deliverer', { model: 'sonnet' })), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE']);
  assert.deepEqual(shape(await w.launch('kairo-codex', { model: null })), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE']);
});

test('S5: the project team selected keeps the previous answer of a team-researcher launch (the seat fallback is the official team only)', async t => {
  const w = await world(t);
  await writeTeamSelection({ homeDir: w.home, projectRoot: w.root, scope: 'project', team: 'project' });
  const d = await w.launch('team-researcher');
  assert.notEqual(d.target?.agent, 'kairo-codex', JSON.stringify(d));
  assert.notEqual(d.row, 'P14', JSON.stringify(d));
});
