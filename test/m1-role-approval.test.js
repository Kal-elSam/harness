import test from 'node:test';
import assert from 'node:assert/strict';
import { officialTeamRoute } from '../src/global/team/project-router.js';

const route = (role, approval) => officialTeamRoute({
  role, selection: { team: 'default' }, approval, linked: true, admissionActive: true,
  seat: { role, available: true, provider: 'claude', modelId: 'claude-sonnet-5-5', tier: 'recommended', nativeAgent: { agent: 'kairo-builder' } }
});

test('role-scoped approval events block only their own role', () => {
  for (const event of ['model_outside_authorized_set', 'effort_outside_authorized_limits']) {
    const approval = { state: 'stale', staleEvents: [{ event, role: 'Reviewer' }] };
    assert.equal(route('Builder', approval).decision, 'ROUTED');
    assert.equal(route('Reviewer', approval).reasonCode, 'official_team_approval_stale');
  }
});

test('global, malformed and invalid approval still block every role', () => {
  for (const approval of [
    { state: 'stale', staleEvents: [{ event: 'safety_constraint_changed', role: 'Reviewer' }] },
    { state: 'stale', staleEvents: [{ event: 'model_outside_authorized_set' }] },
    { state: 'stale', staleEvents: [] },
    { state: 'invalid' }
  ]) assert.equal(route('Builder', approval).decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(route('Builder', { state: 'valid' }).decision, 'ROUTED');
});
