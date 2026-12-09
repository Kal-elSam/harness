import test from 'node:test';
import assert from 'node:assert/strict';
import { operationFailCode } from '../src/global/team/operations.js';

test('R2: later transcript lines cannot classify an analyst failure', () => {
  assert.equal(operationFailCode(new Error('Bootstrap Analyst did not answer: something\nPlan X not found.'), 'setup_failed'), 'setup_failed');
});

for (const [message, code] of [
  ['Project analysis is already running.', 'analysis_in_progress'],
  ['Bootstrap Analyst is not eligible to run: unavailable', 'analyzer_unavailable'],
  ['Task belongs to a different session.', 'session_mismatch'],
  ['Task has no active execution.', 'execution_not_found'],
  ['Plan X not found.', 'task_not_found'],
  ['Task state changed since this was confirmed.', 'confirmation_stale']
]) {
  test(`R2 regression: ${code}`, () => {
    assert.equal(operationFailCode(new Error(message), 'setup_failed'), code);
  });
}
