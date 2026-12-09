// MA30-A (L58, R6): a review launched through P12u is recorded and earns no credit, so it never satisfies a task's review requirement and
// the task's verification stays pending. The consumer under test is computeTaskState; the rows are written by the real hook and the real core.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { matrixWorld as baseMatrixWorld } from './core-hook/helpers.js';
import { guardActiveCheckouts } from './core-hook-t0/guard.js';
import { drive, agentEvent, directivesOf } from './core-hook/live/support.js';
import { readProjectStrategy, writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { computeTaskState } from '../src/global/team/task-governance.js';

guardActiveCheckouts();

// Billing (L8, L11): check-agent resolves the model a native agent runs; a model-less agent runs the inherited parent model, read from
// the exact parent message of the Agent call in the session transcript. drive() writes that transcript with an included parent model
// (DEFAULT_PARENT_MODEL), so these launches keep their prior verdicts.
const matrixWorld = baseMatrixWorld;

const QL = { adapterId: 'codex', modelId: 'ql-unscored', displayName: 'ql-unscored', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
const prompt = 'Review it.\nKairo-Task-Id: task-1\n';
const state = w => computeTaskState(w.dirs.harness, w.dirs.project, 'task-1');

async function seatWorld(label) {
  const w = await matrixWorld(label, { team: [['Quality Lead', QL]], pools: { 'Quality Lead': [QL] } });
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, assignmentSource: 'override',
    overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Quality Lead', adapterId: 'codex', modelId: 'ql-unscored' } } })) });
  await w.writeCache({ models: [QL], roles: { 'Quality Lead': { pool: [QL] } } });
  return w;
}

test('R6 control: a linked review through a verified seat (P12) is counted by the task state as a review', async () => {
  const w = await matrixWorld('tg-control');
  await w.writer('codex', 'sol');
  const out = drive(w, { events: [agentEvent('team-reviewer-codex', { prompt })] });
  assert.equal(directivesOf(out)[0].row, 'P12');
  const task = await state(w);
  assert.ok(!task.reasons.includes('no_review'), `a P12 launch is a review: ${JSON.stringify(task)}`);
  assert.notEqual(task.review, null);
});

test('R6: a review launched through P12u is not a review for the task: no review is found and verification stays pending', async () => {
  const w = await seatWorld('tg-p12u');
  await w.registerAgents('kairo-quality-lead'); // the launch is expected, so its native agent is registered through the host's discovery
  await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [agentEvent('kairo-quality-lead', { prompt })] });
  assert.equal(directivesOf(out)[0].row, 'P12u');
  assert.equal(out.outcomes.filter(o => !o.op)[0].launchedOnHost, 1, 'the review ran');
  const task = await state(w);
  assert.equal(task.state, 'WAIT_FOR_INDEPENDENT_REVIEW', JSON.stringify(task));
  assert.deepEqual(task.reasons, ['no_review']);
  assert.equal(task.review, null);
});

test('R6: a P12u review never replaces the credited review the task already has', async () => {
  const w = await matrixWorld('tg-both');
  await w.writer('claude', 'sonnet');
  const first = drive(w, { events: [agentEvent('team-reviewer-codex', { prompt })] });
  assert.equal(directivesOf(first)[0].row, 'P12');
  const before = await state(w);
  assert.notEqual(before.review, null);
  // Seat the same project's Quality Lead by hand and run a review through it: the credited review stays the task's latest review.
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: [...strategy.projectTeam, { role: 'Quality Lead', model: QL, assignmentSource: 'override',
    overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Quality Lead', adapterId: 'codex', modelId: 'ql-unscored' } } }] });
  await w.writeCache({ models: [QL], roles: { Reviewer: { pool: [QL] }, 'Quality Lead': { pool: [QL] } } });
  await w.registerAgents('kairo-quality-lead'); // the launch is expected, so its native agent is registered through the host's discovery
  const second = drive(w, { events: [agentEvent('kairo-quality-lead', { prompt })] });
  const row = directivesOf(second)[0]?.row;
  assert.equal(row, 'P12u', 'the second review is the unverified one');
  const after = await state(w);
  assert.equal(after.review?.executionId, before.review.executionId, `row ${row}: the credited review is still the latest`);
});
