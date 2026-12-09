// Stage 03A launch 2 (odd/tasks/runtime-stage-03.md S26): the official approval registers a policy and keeps the composition fingerprint as
// history. Owner text (S26): "La aprobación oficial registra una política; la huella de composición queda como historia." Through the public
// `kairo team default` CLI entry on scratch homes. Offline: no provider CLI, no network, no inference; never approves a real team.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { approved, approvalPath, team } from './helpers/official-approval-fixture.js';
import { officialTeamRoute } from '../src/global/team/project-router.js';
import { eligibilityPolicyOf, SUBSTITUTION_RULES } from '../src/global/team/approval-authority.js';

test('S26: the approval record names the eligibility policy it approves and keeps the composition fingerprint as history', async (t) => {
  const { home, shown } = await approved(t);
  const record = JSON.parse(await readFile(approvalPath(home), 'utf8'));
  assert.equal(record.policy.schema, 'kairo.eligibility-policy/v1');
  assert.deepEqual(record.policy, eligibilityPolicyOf({ providers: record.scope.providers, roles: record.scope.roles.map(row => row.role),
    compositionPolicyVersion: record.scope.policy.version, constraints: record.scope.constraints }));
  assert.deepEqual(record.policy.providers, ['claude', 'codex']);
  assert.equal(record.policy.roles.length, 9);
  assert.deepEqual(record.policy.substitution, [...SUBSTITUTION_RULES]);
  assert.equal(record.policy.grantsExecution, false);
  assert.deepEqual(record.compositionHistory, [{ version: 1, approvedAt: record.approvedAt, compositionFingerprint: shown.compositionFingerprint }]);
  const read = (await team(home, { teamAction: 'default' })).out.approval;
  assert.equal(read.state, 'valid');
  assert.equal(read.policySource, 'recorded');
  assert.deepEqual(read.policy, record.policy);
  assert.deepEqual(read.compositionHistory, record.compositionHistory);
  // A second approval appends the composition of that version; the earlier one stays as history.
  const again = await team(home, { teamAction: 'default', defaultAction: 'approve', yes: true, fingerprint: shown.approvalFingerprint });
  assert.equal(again.exitCode, 0);
  const second = JSON.parse(await readFile(approvalPath(home), 'utf8'));
  assert.equal(second.version, 2);
  assert.deepEqual(second.compositionHistory.map(row => row.version), [1, 2]);
  assert.equal(second.compositionHistory[0].compositionFingerprint, shown.compositionFingerprint);
});

test('S26: an approval file written before the policy record loads, derives its policy from its scope and gives the same route as before', async (t) => {
  const { home } = await approved(t);
  const current = JSON.parse(await readFile(approvalPath(home), 'utf8'));
  const withRecord = (await team(home, { teamAction: 'default' })).out;
  // The exact shape the previous release wrote (src/global/team/official-team-approval.js at 9656c3683): no policy, no history.
  const { policy, compositionHistory, ...older } = current;
  assert.ok(policy && compositionHistory);
  await writeFile(approvalPath(home), JSON.stringify(older));
  const legacy = (await team(home, { teamAction: 'default' })).out;
  assert.equal(legacy.approval.state, 'valid');
  assert.equal(legacy.approval.policySource, 'derived_from_scope');
  assert.deepEqual(legacy.approval.policy, policy);
  assert.deepEqual(legacy.approval.compositionHistory, [{ version: 1, approvedAt: older.approvedAt, compositionFingerprint: older.compositionFingerprint }]);
  for (const key of ['state', 'version', 'approvalFingerprint', 'compositionFingerprint', 'compositionChanged', 'staleEvents', 'grants']) {
    assert.deepEqual(legacy.approval[key], withRecord.approval[key], key);
  }
  assert.deepEqual(legacy.seats, withRecord.seats, 'the composition is unchanged');
  // The official route for every seat is the same under both files (selection default, valid approval, linked task, active admission).
  const selection = { team: 'default', scope: 'global' };
  for (const seat of legacy.seats) {
    const a = officialTeamRoute({ role: seat.role, selection, approval: legacy.approval, seat, linked: true, admissionActive: true });
    const b = officialTeamRoute({ role: seat.role, selection, approval: withRecord.approval, seat, linked: true, admissionActive: true });
    assert.deepEqual([a.decision, a.reasonCode, a.provider, a.model], [b.decision, b.reasonCode, b.provider, b.model], seat.role);
  }
  // A recorded policy that disagrees with its own scope is never trusted.
  await writeFile(approvalPath(home), JSON.stringify({ ...current, policy: { ...policy, providers: ['claude'] } }));
  const edited = (await team(home, { teamAction: 'default' })).out.approval;
  assert.deepEqual([edited.state, edited.reason], ['invalid', 'policy_mismatch']);
});

