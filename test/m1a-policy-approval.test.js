import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalFingerprintOf, approvalScopeOf, evaluateOfficialApproval } from '../src/global/team/official-team-approval.js';
import { officialTeamRoute } from '../src/global/team/project-router.js';

const candidate = (modelId, efforts = ['low', 'medium', 'high'], context = 100) => ({ provider: 'codex', modelId, efforts: { listed: efforts }, contextWindow: { value: context } });
const preset = () => ({ teamProviders: ['codex'], seats: [{ role: 'Builder', available: true, provider: 'codex', modelId: 'old', tier: 'recommended', configuration: { effort: 'medium' } }], candidates: [candidate('old')] });
const approval = (p) => { const scope = approvalScopeOf(p); return { state: 'present', record: { version: 1, scope, approvalFingerprint: approvalFingerprintOf(scope) } }; };
const check = (p, record) => evaluateOfficialApproval(record, p);
const route = (role, events) => officialTeamRoute({ role, selection: { team: 'default' }, approval: { state: 'stale', staleEvents: events }, seat: { available: true, provider: 'codex', modelId: 'old', tier: 'recommended', nativeAgent: { agent: 'worker' } }, teamProviders: ['codex'], linked: true, admissionActive: true });

test('S1: eligible substitution within existing policy', () => {
  const p = preset(); const record = approval(p); p.candidates.push(candidate('new')); p.seats[0].modelId = 'new';
  const result = check(p, record); assert.equal(result.state, 'valid'); assert.equal(result.policySubstitutions[0].physicalKey, 'codex::new');
});
test('S4: effort recomposition within approved levels', () => {
  const p = preset(); const record = approval(p); p.seats[0].configuration.effort = 'high'; assert.equal(check(p, record).state, 'valid');
});
test('S3: declared drift names all affected approved roles in sorted order and stays stale', () => {
  const p = preset(); p.seats.push({ ...structuredClone(p.seats[0]), role: 'Architect' }); const record = approval(p);
  p.candidates[0].contextWindow.value = 200;
  const result = check(p, record); assert.equal(result.state, 'stale');
  assert.deepEqual(result.staleEvents.find(e => e.event === 'declared_limits_changed').roles, ['Architect', 'Builder']);
});
test('S3: unrelated role routes with scoped declaration drift', () => {
  const result = route('Reviewer', [{ event: 'declared_limits_changed', roles: ['Builder'] }]);
  assert.equal(result.decision, 'ROUTED'); assert.equal(result.reasonCode, null);
});
test('S3: affected role remains blocked by declaration drift', () => {
  const result = route('Builder', [{ event: 'declared_limits_changed', roles: ['Builder'] }]);
  assert.equal(result.reasonCode, 'official_team_approval_stale');
});
test('S3: unscoped declaration drift blocks the whole team', () => {
  assert.equal(route('Reviewer', [{ event: 'declared_limits_changed' }]).reasonCode, 'official_team_approval_stale');
});
test('S2: provisional substitution remains outside authorized policy', () => {
  const p = preset(); const record = approval(p); p.candidates.push(candidate('new')); p.seats[0].modelId = 'new'; p.seats[0].tier = 'provisional';
  const result = check(p, record); assert.equal(result.state, 'stale'); assert.ok(result.staleEvents.some(e => e.event === 'model_outside_authorized_set'));
});
test('S5: old approval without declared limits remains valid', () => {
  const p = preset(); const record = approval(p); delete record.record.scope.declared; record.record.approvalFingerprint = approvalFingerprintOf(record.record.scope);
  p.candidates[0].contextWindow.value = 200; assert.equal(check(p, record).state, 'valid');
});
test('S3: declared drift blocks a policy substitution seated on another role’s approved model', () => {
  const p = preset();
  p.candidates.push(candidate('other'));
  p.seats.push({ ...structuredClone(p.seats[0]), role: 'Architect', modelId: 'other' });
  const record = approval(p);
  p.seats[1].modelId = 'old';
  p.candidates[0].contextWindow.value = 200;
  const result = check(p, record);
  const event = result.staleEvents.find(e => e.event === 'declared_limits_changed');
  assert.equal(result.state, 'stale');
  assert.ok(result.policySubstitutions.some(row => row.role === 'Architect' && row.physicalKey === 'codex::old'));
  assert.deepEqual({ roles: event.roles, reason: route('Architect', result.staleEvents).reasonCode },
    { roles: ['Architect', 'Builder'], reason: 'official_team_approval_stale' });
});
