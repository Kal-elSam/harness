// 03A launch 3, unit 2: the implicit risk of a role is declared in the role registry. The caller cannot lower it, and with that risk
// no_recorded_author is not accepted. Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (still open).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROLE_REGISTRY, implicitRoleRisks } from '../src/global/intelligence/role-registry.js';
import { reviewIndependenceDecision, effectiveReviewRisks, CROSS_PROVIDER_REVIEW_RISKS } from '../src/global/team/route-substitution.js';
import { evaluateReviewAdmission, ADMISSION_DECISIONS } from '../src/global/team/task-governance.js';
import { appendLaunchRecord } from '../src/global/team/launch-ledger.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';

const codex = { provider: 'codex', modelId: 'codex-s' };
const claude = { provider: 'claude', modelId: 'claude-sonnet-5-5' };

test('the role registry declares the implicit risk of the Security Reviewer and no other role', () => {
  assert.deepEqual([...implicitRoleRisks('Security Reviewer')], ['security']);
  assert.deepEqual(Object.keys(ROLE_REGISTRY).filter(role => ROLE_REGISTRY[role].implicitRisks?.length), ['Security Reviewer']);
  for (const role of ['Reviewer', 'Builder', 'Quality Lead', 'not-a-role', undefined]) assert.deepEqual([...implicitRoleRisks(role)], [], String(role));
  for (const risk of implicitRoleRisks('Security Reviewer')) assert.ok(CROSS_PROVIDER_REVIEW_RISKS.includes(risk));
});

test('a custom registry is read instead of the built-in one', () => {
  assert.deepEqual([...implicitRoleRisks('Custom', { Custom: { implicitRisks: ['concurrency'] } })], ['concurrency']);
  assert.deepEqual([...implicitRoleRisks('Security Reviewer', { 'Security Reviewer': {} })], []);
});

test('the caller cannot lower the implicit risk: effective risks are the union', () => {
  assert.deepEqual(effectiveReviewRisks({ role: 'Security Reviewer', risks: [] }), ['security']);
  assert.deepEqual(effectiveReviewRisks({ role: 'Security Reviewer', risks: ['concurrency', 'security'] }).sort(), ['concurrency', 'security']);
  assert.deepEqual(effectiveReviewRisks({ role: 'Security Reviewer', risks: 'none' }), ['security']);
  assert.deepEqual(effectiveReviewRisks({ role: 'Reviewer', risks: ['authorization'] }), ['authorization']);
  assert.deepEqual(effectiveReviewRisks({}), []);
});

test('with the implicit risk, no_recorded_author is not accepted', () => {
  for (const authors of [undefined, [], [{ provider: null }], [{}]]) {
    const decision = reviewIndependenceDecision({ role: 'Security Reviewer', reviewer: claude, authors, risks: [], alternativeAllowed: true });
    assert.equal(decision.accepted, false);
    assert.equal(decision.reasonCode, 'author_required');
    assert.equal(decision.level, null);
    assert.match(decision.reason, /security/);
  }
});

test('an explicit cross-provider risk also fails closed without a recorded author', () => {
  const decision = reviewIndependenceDecision({ role: 'Reviewer', reviewer: claude, authors: [], risks: ['authorization'], alternativeAllowed: true });
  assert.deepEqual([decision.accepted, decision.reasonCode], [false, 'author_required']);
});

test('the alternative level stays refused for the implicit risk even when the caller passes no risks and allows it', () => {
  const decision = reviewIndependenceDecision({ role: 'Security Reviewer', reviewer: { provider: 'codex', modelId: 'codex-s2' }, authors: [codex], risks: [], alternativeAllowed: true });
  assert.deepEqual([decision.accepted, decision.reasonCode, decision.level], [false, 'independence_required', 'alternative']);
  const preferred = reviewIndependenceDecision({ role: 'Security Reviewer', reviewer: claude, authors: [codex], risks: [], alternativeAllowed: true, authorsComplete: true });
  assert.deepEqual([preferred.accepted, preferred.reasonCode], [true, 'preferred_level']);
  const self = reviewIndependenceDecision({ role: 'Security Reviewer', reviewer: codex, authors: [codex], risks: [], alternativeAllowed: true });
  assert.deepEqual([self.accepted, self.reasonCode], [false, 'self_review']);
});

test('previous behavior holds: without an implicit or explicit risk, no_recorded_author is accepted and the levels are unchanged', () => {
  const none = reviewIndependenceDecision({ reviewer: claude, authors: [] });
  assert.deepEqual([none.accepted, none.reasonCode, none.level], [true, 'no_recorded_author', null]);
  const reviewer = reviewIndependenceDecision({ role: 'Reviewer', reviewer: claude, authors: [], risks: [] });
  assert.deepEqual([reviewer.accepted, reviewer.reasonCode], [true, 'no_recorded_author']);
  const alternative = reviewIndependenceDecision({ role: 'Reviewer', reviewer: { provider: 'codex', modelId: 'codex-s2' }, authors: [codex], risks: [], alternativeAllowed: true });
  assert.deepEqual([alternative.accepted, alternative.reasonCode], [true, 'alternative_level']);
});

// ---- admission (task-governance) ----------------------------------------------------------------------------------------------

const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0',
  activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };

async function world(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-l3-role-risk-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  const dir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const path = admissionContractPath(home, root);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(CONTRACT));
  return {
    write: (adapterId, executionId) => appendLaunchRecord(home, root, { role: 'Builder', agent: 'Builder', adapterId, modelId: 'm', taskId: 'task-1', executionId }),
    gate: (role, provider) => evaluateReviewAdmission({ homeDir: home, projectRoot: root, taskId: 'task-1', role, provider, declared: true }),
  };
}

test('admission waits for the implicit risk role when no author of the task is recorded', async t => {
  const w = await world(t);
  const gate = await w.gate('Security Reviewer', 'claude');
  assert.equal(gate.applicable, true);
  assert.equal(gate.decision, ADMISSION_DECISIONS.WAIT);
  assert.deepEqual(gate.implicitRisks, ['security']);
  assert.deepEqual(gate.authorshipGaps, ['no_writers']);
  assert.deepEqual(gate.excludedProviders, []);
  assert.match(gate.reason, /no recorded author|authorship/i);
});

test('admission admits the implicit risk role from outside the author provider and refuses the author provider', async t => {
  const w = await world(t);
  await w.write('codex', 'exec-0000-0001');
  assert.equal((await w.gate('Security Reviewer', 'claude')).decision, ADMISSION_DECISIONS.ADMITTED);
  const same = await w.gate('Security Reviewer', 'codex');
  assert.equal(same.decision, ADMISSION_DECISIONS.WAIT);
  assert.match(same.reason, /wrote for this task/);
});

test('previous behavior holds: a role without an implicit risk is admitted when no author is recorded', async t => {
  const w = await world(t);
  const gate = await w.gate('Reviewer', 'claude');
  assert.equal(gate.decision, ADMISSION_DECISIONS.ADMITTED);
  assert.equal(gate.reason, 'admitted');
  assert.deepEqual(gate.implicitRisks, []);
});
