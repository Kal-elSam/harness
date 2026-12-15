import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { appendLaunchRecord, appendOutcomeRecord } from '../src/global/team/launch-ledger.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { collectLaunchEvidence } from '../src/global/team/launch-decision.js';
import { readTeamSelection, writeTeamSelection } from '../src/global/team/team-selection.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';

// G5 on the hook launch path: the launch directive scores the role through the shared route, so it must see the roles the task already
// holds per model. A directive never names a model that already holds two other roles of the task.
const V1 = 'kairo.launch-directive/v1';
const ACTIVE = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture',
  activation: { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };
// The rows carry the benchmark values the real scorer needs to qualify them for every role of this world (03B: an approved seat is not a qualified model).
const model = (adapterId, modelId) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic', utility: 1,
  ...EVIDENCE.qualified, intelligenceIndex: 50, gpqa: 1, hle: 1, priceInputPerMTok: 3, priceOutputPerMTok: 3 });
const a1 = model('alpha', 'a1'), a2 = model('alpha', 'a2');
const ID = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROLES = ['Builder', 'Test Repro Runner', 'Documenter'];

async function world(t, models = [a1, a2]) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-ld-cap-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home); execFileSync('git', ['init', '-q', root]);
  const dir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const contract = admissionContractPath(home, root);
  await mkdir(dirname(contract), { recursive: true });
  await writeFile(contract, JSON.stringify(ACTIVE));
  const approvedAt = '2026-10-22T10:00:00Z';
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: ROLES.map(role => ({ role, model: a1, assignmentSource: 'recommended' })) });
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: Date.now(), approvedAt, models,
    roles: Object.fromEntries(ROLES.map(role => [role, { pool: models }])), eligibility: { alpha: { ok: true } }, modelEntitlement: {}, providerCapacity: {} }));
  const deps = { teamProviders: ['alpha'] };
  const hold = (role, modelId, n) => appendLaunchRecord(home, root, { role, agent: `team-${role.toLowerCase().replace(/\W+/g, '-')}`, adapterId: 'alpha', modelId, taskId: 'task-1', executionId: ID(n) });
  const decide = (role, task = { id: 'task-1' }) => readTeamRoute({ role, cwd: root, homeDir: home, launchProtocol: V1,
    launchFacts: JSON.stringify({ originalProvider: 'alpha', ...(task ? { task } : {}) }) }, deps);
  return { root, home, deps, hold, decide };
}

test('the launch directive never names a model that already holds two other roles of the task', async t => {
  const w = await world(t);
  const named = directive => directive.qualification.candidates.map(candidate => candidate.model);
  const before = await w.decide('Documenter');
  assert.deepEqual(named(before), ['a1']);
  await w.hold('Builder', 'a1', 1);
  await w.hold('Test Repro Runner', 'a1', 2);
  const full = await w.decide('Documenter');
  assert.deepEqual(named(full), ['a2'], `the directive names the full model: ${JSON.stringify(named(full))}`);
  // A task that holds nothing, and a launch without a task, keep naming a1.
  assert.deepEqual(named(await w.decide('Documenter', { id: 'task-9' })), ['a1']);
  assert.deepEqual(named(await w.decide('Documenter', null)), ['a1']);
});

test('the scoring target carries the task id only when the launch has a task', async () => {
  const seen = [];
  const scorer = async target => { seen.push(target); return { decision: 'ROUTED', role: 'Builder', provider: 'alpha', model: a1 }; };
  const base = { cwd: '/nowhere', homeDir: '/nowhere', projectRoot: '/nowhere', now: Date.now, scorer, snapshotReader: async () => ({ cache: {} }),
    readers: { readContract: async () => ({ contract: { state: 'active', reason: 'fixture' }, activation: { protocolVersions: [V1], consumers: ['hook'] } }), readMarkers: async () => ({}), readAuthorship: async () => ({ taskIdStatus: 'linked', excludedProviders: [] }) } };
  const facts = extra => ({ role: 'Builder', originalProvider: 'alpha', attemptKind: 'initial', rows: [], cachedRestrictions: [], task: null, sessionId: null, attemptId: null, handover: null, agent: null, model: null, ...extra });
  await collectLaunchEvidence({ ...base, facts: facts({}) }).catch(() => {});
  await collectLaunchEvidence({ ...base, facts: facts({ task: { id: 'task-1', kind: null } }) }).catch(() => {});
  assert.ok(seen.length >= 2, 'the scorer ran for both launches');
  assert.deepEqual(seen[0], { role: 'Builder', cwd: '/nowhere', homeDir: '/nowhere', activeHost: undefined });
  assert.equal(seen.find(target => target.occupancyTaskId === 'task-1') !== undefined, true);
  assert.equal(seen.filter(target => 'occupancyTaskId' in target).every(target => target.occupancyTaskId === 'task-1'), true);
});

// L13 item 3: only the selected official team turns an unrepresentable linked model into P17. With the project team selected, or with no
// selection at all, a linked Builder asking for a model outside the pool keeps P7 exactly as before.
for (const selected of ['project', null]) {
  test(`with ${selected ? 'the project team selected' : 'no team selection'}, a linked Builder asking for a model outside the pool keeps P7`, async t => {
    const w = await world(t);
    if (selected) await writeTeamSelection({ homeDir: w.home, projectRoot: w.root, scope: 'project', team: selected });
    assert.equal((await readTeamSelection({ homeDir: w.home, projectRoot: w.root }))?.team ?? null, selected);
    const answer = await readTeamRoute({ role: 'Builder', cwd: w.root, homeDir: w.home, launchProtocol: V1,
      launchFacts: JSON.stringify({ originalProvider: 'alpha', model: 'zz-outside', task: { id: 'task-1' } }) }, w.deps);
    assert.deepEqual([answer.row, answer.action, answer.reasonCode], ['P7', 'keep', 'MODEL_UNREPRESENTABLE'], JSON.stringify(answer));
    assert.equal(answer.identity.state, 'linked');
    assert.equal(answer.qualification.state, 'ok');
    assert.deepEqual(answer.routing, { ledger: 'continuity', trace: 'continuity' });
  });
}

test('with no model that has room the directive names no model at all', async t => {
  const w = await world(t, [a1]);
  await w.hold('Builder', 'a1', 1);
  await w.hold('Test Repro Runner', 'a1', 2);
  const full = await w.decide('Documenter');
  assert.equal(full.qualification.state, 'scorer_failed');
  assert.deepEqual(full.qualification.candidates, []);
  assert.notEqual(full.action, 'allow');
});

// M2 T4 (S5, cold read): an agent that no role of the catalog claims can never be routed, so the launch decision answers it without reading the routing snapshot and the
// official composition (the heavy part of a cold first route read, the one the hook gives two seconds). The answer is the one the scorer gave for it: failed, unknown_agent.
const coldBase = (seen, scorer) => ({ cwd: '/nowhere', homeDir: '/nowhere', projectRoot: '/nowhere', now: Date.now, scorer,
  snapshotReader: async () => { seen.snapshot += 1; return { cache: {} }; },
  readers: { readContract: async () => ({ contract: { state: 'active', reason: 'fixture' }, activation: { protocolVersions: [V1], consumers: ['hook'] } }), readMarkers: async () => ({}), readAuthorship: async () => ({ taskIdStatus: 'linked', excludedProviders: [] }) } });
const coldFacts = extra => ({ role: null, agent: null, originalProvider: 'claude', attemptKind: 'initial', rows: [], cachedRestrictions: [], task: null, sessionId: null, attemptId: null, handover: null, model: null, ...extra });

for (const agent of ['codex:codex-rescue', 'team-no-such-agent', 'kairo-codex', 'some-user-agent']) {
  test(`a launch of ${agent}, which no role claims, is answered unknown_agent without reading the routing snapshot or scoring`, async () => {
    const seen = { snapshot: 0, scorer: 0 };
    const scorer = async () => { seen.scorer += 1; return { decision: 'ROUTED', role: 'Builder', provider: 'alpha', model: a1 }; };
    for (const task of [null, { id: 'task-1', kind: null }]) {
      const evidence = await collectLaunchEvidence({ ...coldBase(seen, scorer), facts: coldFacts({ agent, task }) });
      assert.deepEqual({ state: evidence.qualification.state, reason: evidence.qualification.reason }, { state: 'failed', reason: 'unknown_agent' }, agent);
    }
    assert.deepEqual(seen, { snapshot: 0, scorer: 0 });
  });
}

test('a launch of an agent a role claims still reads the routing snapshot and scores it (previous behavior)', async () => {
  for (const agent of ['team-explorer', 'team-researcher', 'kairo-builder', 'team-verifier']) {
    const seen = { snapshot: 0, scorer: 0 };
    const scorer = async () => { seen.scorer += 1; return { decision: 'ROUTED', role: 'Builder', provider: 'alpha', model: a1 }; };
    await collectLaunchEvidence({ ...coldBase(seen, scorer), facts: coldFacts({ agent }) });
    assert.equal(seen.snapshot, 1, agent);
    assert.ok(seen.scorer >= 1, agent);
  }
});

test('a gentle-ai actor and a transport claiming a role are still scored (previous behavior)', async () => {
  const seen = { snapshot: 0, scorer: 0 };
  const scorer = async () => { seen.scorer += 1; return { decision: 'ROUTED', role: 'Reviewer', provider: 'alpha', model: a1 }; };
  await collectLaunchEvidence({ ...coldBase(seen, scorer), facts: coldFacts({ agent: 'review-risk', task: { id: 'task-1', kind: null } }) });
  assert.equal(seen.snapshot, 1);
  const claimed = { snapshot: 0, scorer: 0 };
  await collectLaunchEvidence({ ...coldBase(claimed, scorer), facts: coldFacts({ agent: 'kairo-codex', role: 'Explorer', task: { id: 'task-1', kind: null } }) });
  assert.equal(claimed.snapshot, 1);
});
