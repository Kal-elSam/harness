// 03A launch 3, unit 6: when the authorship of a change is unknown, lost or incomplete, a role that carries an implicit cross-provider risk
// gets a closed answer: the launch decision denies (P5, ADMISSION_UNAVAILABLE) and the admission gate waits. A role without that risk keeps
// the answer it always had. Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (the fail-open branches of the hook
// are still open and untouched by this launch).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { LAUNCH_DIRECTIVE_SCHEMA, collectLaunchEvidence, parseLaunchFacts, decideLaunch, buildDirective, validateLaunchDirective } from '../src/global/team/launch-decision.js';
import { evaluateReviewAdmission, ADMISSION_DECISIONS } from '../src/global/team/task-governance.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { appendLaunchRecord } from '../src/global/team/launch-ledger.js';

const ACTIVE = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture',
  activation: { protocolVersions: [LAUNCH_DIRECTIVE_SCHEMA], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };
const readContract = async () => ({ contract: { state: 'active' }, activation: { protocolVersions: [LAUNCH_DIRECTIVE_SCHEMA], consumers: ['hook'] } });
const complete = { taskIdStatus: 'linked', writers: [{ provider: 'codex', requestedModelId: 'm', executionId: 'e1' }], unknownProviderWriters: 0, excludedProviders: ['codex'], coverage: 'window', relatedAnomalies: [], unattributedWrites: [] };

async function world(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-l3-closed-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  const dir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const path = admissionContractPath(home, root);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(ACTIVE));
  const decide = async (role, authorship) => {
    const parsed = parseLaunchFacts({ role, originalProvider: 'claude', task: { id: 'task-1' } });
    assert.equal(parsed.ok, true);
    const readAuthorship = typeof authorship === 'function' ? authorship : async () => authorship;
    const evidence = await collectLaunchEvidence({ facts: parsed.facts, cwd: root, projectRoot: root, homeDir: home,
      scorer: async () => ({ decision: 'WAIT' }), snapshotReader: async () => ({}),
      readers: { readContract, readMarkers: async () => ({}), readAuthorship } });
    return { evidence, decision: decideLaunch(parsed.facts, evidence), facts: parsed.facts };
  };
  return { root, home, decide,
    write: (extra = {}) => appendLaunchRecord(home, root, { role: 'Builder', agent: 'Builder', modelId: 'm', taskId: 'task-1', ...extra }),
    gate: (role, provider) => evaluateReviewAdmission({ homeDir: home, projectRoot: root, taskId: 'task-1', role, provider, declared: true }) };
}

const INCOMPLETE = {
  'an unknown writer': { ...complete, unknownProviderWriters: 1 },
  'no recorded writer': { ...complete, writers: [], excludedProviders: [] },
  'a lost trace window': { ...complete, coverage: 'persistence_loss' },
  'a truncated window': { ...complete, coverage: 'truncated' },
  'a related anomaly': { ...complete, relatedAnomalies: [{ writing: true, providers: ['codex'], executionId: 'r1' }] },
};

for (const [name, authorship] of Object.entries(INCOMPLETE)) {
  test(`the launch decision denies a Security Reviewer launch on ${name}`, async t => {
    const w = await world(t);
    const { evidence, decision } = await w.decide('Security Reviewer', authorship);
    assert.equal(evidence.roleFacts.independentReview, true);
    assert.deepEqual(evidence.roleFacts.implicitRisks, ['security']);
    assert.equal(evidence.identity.state, 'task_unreadable');
    assert.equal(evidence.identity.taskId, null);
    assert.deepEqual([decision.row, decision.action, decision.reasonCode], ['P5', 'deny', 'ADMISSION_UNAVAILABLE']);
  });
}

test('a Security Reviewer launch on a complete authorship stays linked and is not closed by this guard', async t => {
  const w = await world(t);
  const { evidence, decision } = await w.decide('Security Reviewer', complete);
  assert.equal(evidence.identity.state, 'linked');
  assert.equal(evidence.identity.taskId, 'task-1');
  assert.notEqual(decision.row, 'P5');
});

test('a lost authorship read still closes the launch for every review role (previous behavior)', async t => {
  const w = await world(t);
  for (const role of ['Security Reviewer', 'Reviewer']) {
    const { evidence, decision } = await w.decide(role, async () => { throw new Error('unreadable'); });
    assert.equal(evidence.identity.state, 'task_unreadable', role);
    assert.equal(decision.row, 'P5', role);
  }
});

test('previous behavior holds: a role without an implicit risk stays linked on an incomplete authorship', async t => {
  const w = await world(t);
  for (const authorship of Object.values(INCOMPLETE)) {
    const { evidence, decision } = await w.decide('Reviewer', authorship);
    assert.deepEqual(evidence.roleFacts.implicitRisks, []);
    assert.equal(evidence.identity.state, 'linked');
    assert.notEqual(decision.row, 'P5');
  }
});

test('previous behavior holds: a Builder launch is not affected by the authorship of the task', async t => {
  const w = await world(t);
  const { evidence } = await w.decide('Builder', INCOMPLETE['an unknown writer']);
  assert.equal(evidence.identity.state, 'linked');
  assert.deepEqual(evidence.roleFacts.implicitRisks, []);
});

test('the admission gate waits for a Security Reviewer when a writer of the task has no identified provider', async t => {
  const w = await world(t);
  await w.write({ adapterId: 'codex', executionId: 'exec-0000-0001' });
  await w.write({ executionId: 'exec-0000-0002' });
  const gate = await w.gate('Security Reviewer', 'claude');
  assert.equal(gate.decision, ADMISSION_DECISIONS.WAIT);
  assert.deepEqual(gate.authorshipGaps, ['unknown_provider_writer']);
  assert.equal(gate.unknownProviderWriters, 1);
  const open = await w.gate('Reviewer', 'claude');
  assert.equal(open.decision, ADMISSION_DECISIONS.ADMITTED, 'a role without the implicit risk keeps its answer');
});

test('the closed directive is a valid kairo.launch-directive/v1 and carries no task id', async t => {
  const w = await world(t);
  const { evidence, decision, facts } = await w.decide('Security Reviewer', INCOMPLETE['an unknown writer']);
  const directive = buildDirective(facts, evidence, decision);
  assert.deepEqual([directive.row, directive.action, directive.identity.state, directive.identity.taskId, directive.identity.admissionBound], ['P5', 'deny', 'task_unreadable', null, true]);
  assert.deepEqual(validateLaunchDirective(directive), { valid: true, errors: [] });
});

test('a linked task whose authorship window is unreadable is closed for every review role and its directive is valid', async t => {
  const w = await world(t);
  for (const role of ['Security Reviewer', 'Reviewer']) {
    const { evidence, decision, facts } = await w.decide(role, { ...complete, coverage: 'unreadable' });
    assert.equal(decision.row, 'P5', role);
    assert.equal(evidence.identity.taskId, null, role);
    assert.equal(validateLaunchDirective(buildDirective(facts, evidence, decision)).valid, true, role);
  }
});
